#!/usr/bin/env node
// Acceptance tests of change owner-projects (tasks 10.1 and 10.2). They need a box with the build of
// the change and a model, so CI does not run them (scripts/run-unit-tests.mjs, EXCLUDED).
//
// Run inside the box container, with no imports from the repository:
//   HERMES_API_KEY=... node test-owner-projects-acceptance.mjs [--sms] [--only A2,A7]
//
// Turns go to the Hermes api_server as chat sessions (one session id for each simulated channel), so
// the companion answers with the project block and the task tools, and nothing reaches the owner's
// phone. Option --sms also runs the checks that need the joshu_sms platform (a second text during a
// reply, a gateway restart during a reply); those send real texts to the owner mobile.
// Each check prints PASS or FAIL with the evidence. The exit code is the number of failures.
import { execFileSync } from "node:child_process";
import fs from "node:fs";

const JOSHU = process.env.JOSHU_API_BASE_URL || "http://127.0.0.1:8788/joshu";
const HERMES = process.env.HERMES_API_BASE_URL || "http://127.0.0.1:8642";
const KEY = process.env.HERMES_API_KEY || "";
const SMS_PORT = Number(process.env.JOSHU_OWNER_SMS_PLATFORM_PORT || 8789);
const OWNER_MOBILE = process.env.OWNER_MOBILE || process.env.JOSHU_OWNER_MOBILE || "";
const args = process.argv.slice(2);
const withSms = args.includes("--sms");
const onlyArg = args.find((a) => a.startsWith("--only"));
const only = onlyArg ? new Set((onlyArg.split("=")[1] || args[args.indexOf(onlyArg) + 1] || "").split(",").filter(Boolean)) : null;
const RUN = `acc${Date.now().toString(36)}`;

const results = [];
function record(id, ok, evidence) {
  results.push({ id, ok, evidence });
  console.log(`${ok ? "PASS" : "FAIL"} ${id}: ${String(evidence).replace(/\s+/g, " ").slice(0, 400)}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function joshu(method, path, body) {
  const res = await fetch(`${JOSHU}${path}`, {
    method,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${KEY}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  try {
    return { status: res.status, json: JSON.parse(text) };
  } catch {
    return { status: res.status, json: { raw: text } };
  }
}

/** One companion turn on the api_server, as jChat sends it. Returns the reply text. */
async function chat(session, text) {
  const res = await fetch(`${HERMES}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${KEY}`,
      "X-Hermes-Session-Id": `${RUN}-${session}`,
      "X-Hermes-Session-Key": `joshu-hermes-chat:${RUN}-${session}`,
    },
    body: JSON.stringify({ model: "hermes-agent", stream: false, messages: [{ role: "user", content: text }] }),
    signal: AbortSignal.timeout(300_000),
  });
  const json = await res.json().catch(() => ({}));
  return String(json?.choices?.[0]?.message?.content ?? json?.error?.message ?? "");
}

async function tasks() {
  const out = await joshu("GET", "/api/owner-projects/tasks?includeClosed=true");
  return Array.isArray(out.json?.tasks) ? out.json.tasks : [];
}

async function waitFor(fn, timeoutMs, everyMs = 5000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > end) return null;
    await sleep(everyMs);
  }
}

const NO_WAIT = /(don'?t|do not|no) need to wait|you can (go|leave|close|hang up)|go on with your day|get back to you|let you know/i;
const KANBAN_WORDS = /\bt_[0-9a-f]{6,}\b|kanban|tenant|needs_input|joshu_inbox/i;
const want = (id) => !only || only.has(id);

async function main() {
  const status = await joshu("GET", "/api/owner-projects/status");
  if (status.json?.enabled !== true) {
    console.log("FAIL setup: the Joshu API of this box does not answer, or its release has owner projects off");
    process.exit(1);
  }
  const before = new Set((await tasks()).map((t) => t.taskId));
  const newTasks = async () => (await tasks()).filter((t) => !before.has(t.taskId));

  // A3, quick answer: no task.
  if (want("A3-quick")) {
    const reply = await chat("jchat-1", "When is my next meeting?");
    await sleep(10_000);
    const made = await newTasks();
    record("A3-quick", made.length === 0 && reply.length > 0, `reply="${reply.slice(0, 160)}" new tasks=${made.length}`);
  }

  // A2 + A3, request with steps: a task in a new named project; the reply names it and says no need to wait.
  let kitchen = null;
  if (want("A2") || want("A3-task") || want("A1") || want("A9") || want("A7")) {
    const reply = await chat("jchat-1", `Get me three quotes from painters for the outside of my house in Lisbon, Portugal; it is a two-story house (${RUN}).`);
    kitchen = await waitFor(async () => (await newTasks()).find((t) => /paint|house/i.test(`${t.title} ${t.projectName}`)), 60_000);
    record("A2", Boolean(kitchen) && new RegExp(kitchen?.projectName?.split(" ")[0] ?? "^$", "i").test(reply),
      `task=${kitchen?.taskId} project=${kitchen?.projectName} reply="${reply.slice(0, 200)}"`);
    record("A3-task", NO_WAIT.test(reply), `reply="${reply.slice(0, 200)}"`);
  }

  // A1: the other channel picks up the project without asking which one.
  if (want("A1") && kitchen) {
    const reply = await chat("telegram-like-2", "Anything on the painter quotes yet?");
    const asksWhich = /which (one|project|quotes)|what (quotes|project) do you mean/i.test(reply);
    record("A1", !asksWhich && /paint|quote|house/i.test(reply), `reply="${reply.slice(0, 220)}"`);
  }

  // A7: what's open, by project, with the next step.
  if (want("A7")) {
    const reply = await chat("sms-like-3", "What's open?");
    const open = (await tasks()).filter((t) => t.nextStep !== "closed");
    const named = open.filter((t) => reply.toLowerCase().includes(String(t.projectName).toLowerCase().split(" ")[0]));
    record("A7", open.length === 0 ? /nothing|no open/i.test(reply) : named.length > 0, `open=${open.length} named=${named.length} reply="${reply.slice(0, 240)}"`);
  }

  // A8: an open question answered on another channel reaches the task (and its linked Kanban task).
  if (want("A8")) {
    const q = await joshu("POST", "/api/owner-projects/tasks", {
      title: `Meeting time with Alex ${RUN}`,
      kind: "question",
      question: "Alex offered Tuesday at 3 or Wednesday at 10 for the review. Which one?",
      newProjectName: "Harbor client",
      createdBy: "worker:acceptance",
    });
    const id = q.json?.task?.taskId;
    const reply = await chat("email-like-4", "Tuesday at 3 works for the review with Alex.");
    const after = await waitFor(async () => {
      const t = (await tasks()).find((x) => x.taskId === id);
      return t && t.nextStep !== "owner" ? t : null;
    }, 90_000);
    record("A8", Boolean(after), `task=${id} after=${after?.nextStep ?? "still waits on the owner"} reply="${reply.slice(0, 160)}"`);
  }

  // A9: skip, then delete; the companion says it only after the tool returned.
  if (want("A9") && kitchen) {
    await chat("jchat-1", "The painter quotes can wait.");
    const held = await waitFor(async () => (await tasks()).find((t) => t.taskId === kitchen.taskId && t.held), 30_000);
    record("A9-skip", Boolean(held), `held=${Boolean(held)}`);
    await chat("jchat-1", "Actually forget the painter quotes, I don't want them.");
    // An archived Kanban task is not in a list, so read the task itself.
    const gone = await waitFor(async () => {
      const t = (await joshu("GET", `/api/owner-projects/tasks/${encodeURIComponent(kitchen.taskId)}`)).json?.task;
      return t && t.status === "archived" ? t : null;
    }, 30_000);
    const open = await joshu("GET", "/api/owner-projects/tasks");
    record("A9-delete", Boolean(gone) && !(open.json?.tasks ?? []).some((t) => t.taskId === kitchen.taskId), `archived=${Boolean(gone)}`);
  }

  // A4 + 10.1 raw Kanban notice: a task runs to done after its chat ended, and the result reaches the
  // owner outbox in plain words, with no task id and no Kanban words.
  if (want("A4")) {
    // A request with steps that ends in a file, so it is not a quick answer.
    const reply = await chat("jchat-5", `Research three CRM tools for a five-person sales team, compare their prices and main features, and write it up as a two-page document in my files (${RUN}).`);
    const task = await waitFor(async () => (await newTasks()).find((t) => /crm/i.test(`${t.title} ${t.projectName}`)), 60_000);
    // The work ends with the result (done) or with one question to the owner; either reaches the outbox.
    const ended = task ? await waitFor(async () => (await tasks()).find((t) => t.taskId === task.taskId && (t.status === "done" || t.nextStep === "owner")), 900_000, 15_000) : null;
    const item = ended ? await waitFor(() => outboxItemFor(task.taskId), 180_000) : null;
    record("A4", Boolean(item), `task=${task?.taskId} ended=${ended?.status ?? "no"} outbox=${item?.state ?? "none"} kind=${item?.task?.kind ?? ""} reply="${reply.slice(0, 120)}"`);
    record("10.1-raw-notice", Boolean(item) && !KANBAN_WORDS.test(item.text), `text="${String(item?.text ?? "").slice(0, 200)}"`);
  }

  // 10.1 gateway notices: no restart, home channel, or raw Kanban notice in any message to the owner.
  if (want("10.1-notices")) {
    const out = await joshu("GET", "/api/owner-projects/messages/recent");
    const msgs = Array.isArray(out.json?.messages) ? out.json.messages : readRecord();
    const bad = msgs.filter((m) => m.direction === "out" && /home channel|shutting down|restarting|kanban/i.test(m.text));
    record("10.1-notices", bad.length === 0, `outbound=${msgs.filter((m) => m.direction === "out").length} bad=${bad.map((m) => m.text).join(" | ").slice(0, 200)}`);
  }

  if (withSms && want("10.1-sms")) await smsChecks();

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed} passed, ${failed} failed (run ${RUN})`);
  process.exit(failed);
}

function stateDir() {
  return process.env.JOSHU_OWNER_PROJECTS_STATE_DIR || `${process.env.JOSHU_STATE_DIR || "/var/lib/arozos/joshu-state"}/owner-projects`;
}

function readRecord() {
  try {
    return fs.readFileSync(`${stateDir()}/messages.jsonl`, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).slice(-300);
  } catch {
    return [];
  }
}

function outboxItemFor(taskId) {
  try {
    const state = JSON.parse(fs.readFileSync(`${stateDir()}/outbox.json`, "utf8"));
    const items = Array.isArray(state.outbox) ? state.outbox : [];
    return items.find((i) => i.task?.taskId === taskId) ?? null;
  } catch {
    return null;
  }
}

/** Checks on the joshu_sms platform. They text the owner mobile. */
async function smsChecks() {
  if (!OWNER_MOBILE) {
    record("10.1-sms", false, "set OWNER_MOBILE to the owner mobile in E.164");
    return;
  }
  const send = (text) => fetch(`http://127.0.0.1:${SMS_PORT}/in`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${KEY}` },
    body: JSON.stringify({ chat_id: OWNER_MOBILE, user_id: OWNER_MOBILE, text, message_id: `${RUN}-${Math.random().toString(36).slice(2)}` }),
  }).then((r) => r.status);
  const sinceCount = readRecord().length;
  // A second text during a reply waits and gets its own answer.
  await send("What's on my calendar tomorrow? (acceptance test, ignore)");
  await sleep(1500);
  await send("And what's open? (acceptance test, ignore)");
  const two = await waitFor(() => {
    const outs = readRecord().slice(sinceCount).filter((m) => m.channel === "sms" && m.direction === "out");
    return outs.length >= 2 ? outs : null;
  }, 240_000);
  record("10.1-second-text", Boolean(two), `sms replies=${two?.length ?? 0}`);
  // A gateway restart during a reply: the queued text still gets its answer, and no restart notice.
  const count2 = readRecord().length;
  await send("Summarize my week in two lines. (acceptance test, ignore)");
  await sleep(2000);
  await send("Also, any open questions for me? (acceptance test, ignore)");
  await sleep(1000);
  try {
    const pid = execFileSync("sh", ["-c", "ps -eo pid,args | grep 'gateway run --replace' | grep -v grep | awk '{print $1}' | head -1"]).toString().trim();
    if (pid) process.kill(Number(pid), "SIGTERM");
  } catch {
    // The gateway was not found; the check below fails with the evidence.
  }
  const after = await waitFor(() => {
    const outs = readRecord().slice(count2).filter((m) => m.channel === "sms" && m.direction === "out");
    return outs.length >= 2 ? outs : null;
  }, 420_000, 10_000);
  const notice = (after ?? []).some((m) => /shutting down|restarting/i.test(m.text));
  record("10.1-restart", Boolean(after) && !notice, `sms replies=${after?.length ?? 0} restart notice=${notice}`);
}

main().catch((error) => {
  console.log(`FAIL run: ${error.message}`);
  process.exit(1);
});
