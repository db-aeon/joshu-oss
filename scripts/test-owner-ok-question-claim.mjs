#!/usr/bin/env npx tsx
/**
 * One owner-OK question for one matter (spec mail-agent-authorization, change
 * one-owner-question-per-matter).
 *
 * Part 1 tests the claim with a fake Kanban bridge. Part 2 runs the send route against a fake
 * control plane relay.
 *
 * Usage: npx tsx scripts/test-owner-ok-question-claim.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import express from "express";

const COMPANION = "ava@joshu.me";
const OWNER = "sam@acme.example";
const OUTSIDER = "ext@example.com";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "joshu-owner-ok-claim-"));
const userRoot = path.join(root, "files", "users", OWNER);
fs.mkdirSync(path.join(userRoot, ".joshu", "nylas"), { recursive: true });
fs.writeFileSync(
  path.join(userRoot, ".joshu", "nylas", "agent.json"),
  JSON.stringify({ grantId: "test-grant", email: COMPANION, createdAt: new Date(0).toISOString() }),
);
fs.writeFileSync(
  path.join(userRoot, ".joshu", "nylas", "profile.json"),
  JSON.stringify({ assistantEmail: COMPANION, primaryWorkEmail: OWNER, timezone: "America/Los_Angeles" }),
);
for (const key of ["JOSHU_DESKTOP_ROOT", "JOSHU_OWNER_EMAIL"]) delete process.env[key];
const filesRoot = path.join(userRoot, "Desktop", "joshu's files");
fs.mkdirSync(filesRoot, { recursive: true });
process.env.AROZ_DATA = root;
process.env.JOSHU_AROZ_USER = OWNER;
process.env.JOSHU_FILES_ROOT = filesRoot;
process.env.HERMES_HOME = path.join(root, "hermes"); // no Kanban boards
process.env.JOSHU_ACTION_GUARD_ENABLED = "false";

const { claimOwnerOkQuestion, OWNER_OK_MATTER_WINDOW_MS } = await import("../src/ea/ownerOkQuestionClaim.js");
const { appendOwnerOkQuestion, outsiderSendRecordPath, readOutsiderSendRecord } = await import(
  "../src/ea/outsiderSendRecord.js"
);

const mirrorPath = (threadId) => `connectors/mail/nylas/threads/${threadId}.md`;

/** A mail mirror in which an outsider wrote to the owner and the companion. */
function writeMirror(threadId, ownerReplied = false) {
  const messages = [{ id: `m-${threadId}`, from: OUTSIDER, date: "2026-12-16T20:37:10.000Z" }];
  if (ownerReplied) messages.push({ id: `m-yes-${threadId}`, from: OWNER, date: "2026-12-16T21:00:00.000Z" });
  const full = path.join(filesRoot, mirrorPath(threadId));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(
    full,
    [
      "---",
      "source: nylas",
      `external_id: m-${threadId}`,
      `thread_id: ${threadId}`,
      `from: ${OUTSIDER}`,
      "to:",
      `  - ${OWNER}`,
      `  - ${COMPANION}`,
      "subject: Monday meeting",
      "date: 2026-12-16T20:37:10.000Z",
      "thread_messages:",
      ...messages.flatMap((m) => [`  - id: ${m.id}`, `    from: ${m.from}`, `    date: ${m.date}`]),
      "---",
      "",
      "Could we meet on Monday?",
      "",
    ].join("\n"),
  );
}

const track = (id, ...threadIds) => ({
  task_id: id,
  board: "project-other",
  status: "blocked",
  body: [
    "kind: mail_track",
    `thread_id: ${threadIds[0]}`,
    "source_paths:",
    ...threadIds.slice(1).map((t) => `  - ${mirrorPath(t)}`),
  ].join("\n"),
});

const deps = (tasks, extra = {}) => ({
  boards: ["project-other"],
  bridge: async (payload) => ({
    success: true,
    tasks: tasks.filter((t) => t.body.includes(payload.text)),
  }),
  ...extra,
});
const ask = (threadId, d) => claimOwnerOkQuestion({ filesRoot, projectRoot: root, threadId }, d);
const REFUSED = { claimed: false, reason: "owner_ok_question_already_sent" };

/** What the send route does after the email left. */
function sent(threadId, claim, now) {
  appendOwnerOkQuestion(
    filesRoot,
    { threadId, sourcePath: mirrorPath(threadId), matterThreadIds: claim.matterThreadIds },
    now,
  );
  claim.release();
}
const reset = () => fs.rmSync(outsiderSendRecordPath(filesRoot), { force: true });

// ---- Part 1: the claim ----

// Scenario "Three workers ask about one matter at the same time".
{
  const d = deps([track("t_1", "copy-gmail", "t-second", "t-first")]);
  for (const t of ["t-first", "t-second"]) writeMirror(t);
  const claims = await Promise.all([ask("t-first", d), ask("t-second", d), ask("t-second", d)]);
  assert.deepEqual(claims.map((c) => c.claimed), [true, false, false]);
  assert.deepEqual(claims[1], REFUSED);

  // The email left: the record holds the matter, and a later worker is refused too.
  sent("t-first", claims[0]);
  const [question] = readOutsiderSendRecord(filesRoot).ownerOkQuestions;
  assert.equal(question.thread_id, "t-first");
  assert.deepEqual([...question.matter_thread_ids].sort(), ["copy-gmail", "t-first", "t-second"]);
  assert.deepEqual(await ask("t-second", d), REFUSED);

  // The question holds the threads of its track at that time, so a lookup that fails still refuses.
  const broken = deps([], { bridge: async () => { throw new Error("no bridge"); } });
  assert.deepEqual(await ask("t-second", broken), REFUSED);

  // Scenario "Another matter of the same project".
  const other = await ask("t-elsewhere", deps([track("t_1", "t-first", "t-second"), track("t_2", "t-elsewhere")]));
  assert.equal(other.claimed, true);
  other.release();
}

// Scenario "The send fails": the claim is released, and the next worker can ask.
{
  reset();
  const d = deps([track("t_1", "t-first", "t-second")]);
  const first = await ask("t-first", d);
  first.release();
  const second = await ask("t-second", d);
  assert.equal(second.claimed, true);
  second.release();
}

// Scenario "A new request after the owner answered".
{
  reset();
  const d = deps([track("t_1", "t-first", "t-second")]);
  sent("t-first", await ask("t-first", d));
  assert.deepEqual(await ask("t-second", d), REFUSED);
  writeMirror("t-first", true);
  const next = await ask("t-second", d);
  assert.equal(next.claimed, true);
  next.release();
  writeMirror("t-first");
}

// Scenario "The owner never answered, and a new thread comes later".
{
  reset();
  const d = deps([track("t_1", "t-first", "t-second")]);
  const now = Date.now();
  sent("t-first", await ask("t-first", d), new Date(now - OWNER_OK_MATTER_WINDOW_MS - 1000));
  const next = await ask("t-second", d);
  assert.equal(next.claimed, true);
  next.release();
  // The same thread still gets one question only.
  assert.deepEqual(await ask("t-first", d), REFUSED);
}

// A question from before this change has no matter: it stops its own thread only.
{
  reset();
  appendOwnerOkQuestion(filesRoot, { threadId: "t-first" });
  const d = deps([track("t_1", "t-first", "t-second")]);
  assert.deepEqual(await ask("t-first", d), REFUSED);
  const next = await ask("t-second", d);
  assert.equal(next.claimed, true);
  next.release();
}

// ---- Part 2: the send route ----

reset();
const sends = [];
let failNext = false;
const relay = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    const { op, args } = JSON.parse(raw);
    res.setHeader("Content-Type", "application/json");
    if (op === "getMessage") {
      res.end(
        JSON.stringify({
          result: { id: args.messageId, subject: "Monday meeting", from: OUTSIDER, to: [OWNER, COMPANION], cc: [], date: 1797453430, body: "Hi" },
        }),
      );
    } else if (op === "sendMessage") {
      // A slow send: the second request arrives while the first one is still on its way.
      setTimeout(() => {
        if (failNext) {
          failNext = false;
          res.statusCode = 500;
          res.end(JSON.stringify({ error: "relay down" }));
          return;
        }
        sends.push(args);
        res.end(JSON.stringify({ result: `sent-${sends.length}` }));
      }, 150);
    } else {
      res.statusCode = 404;
      res.end("{}");
    }
  });
});
await new Promise((resolve) => relay.listen(0, "127.0.0.1", resolve));
Object.assign(process.env, {
  JOSHU_NYLAS_MODE: "relay",
  CONTROL_PLANE_URL: `http://127.0.0.1:${relay.address().port}`,
  JOSHU_INSTANCE_ID: "inst-1",
  INSTANCE_AGENT_TOKEN: "inst-1.token",
});

const { registerNylasRoutes } = await import("../src/nylas/routes.js");
const app = express();
app.use(express.json());
const router = express.Router();
registerNylasRoutes(router, { projectRoot: root });
app.use(router);
const server = await new Promise((resolve) => {
  const s = app.listen(0, "127.0.0.1", () => resolve(s));
});

async function sendQuestion(threadId) {
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/nylas/messages/send`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      to: [OWNER],
      subject: "Re: Monday meeting",
      body: "Sam Outside asks for a meeting on Monday.",
      replyToMessageId: `m-${threadId}`,
      sourcePath: mirrorPath(threadId),
      ownerOkQuestion: true,
    }),
  });
  return { status: res.status, json: await res.json() };
}

try {
  // Scenario "The send fails": the failed send leaves no question, so the worker can send again.
  failNext = true;
  assert.equal((await sendQuestion("t-first")).status, 502);
  assert.equal(readOutsiderSendRecord(filesRoot).ownerOkQuestions.length, 0);

  // Scenario "Two workers ask about the same thread" while the first email is still on its way.
  const both = await Promise.all([sendQuestion("t-first"), sendQuestion("t-first")]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409], JSON.stringify(both));
  const refused = both.find((r) => r.status === 409).json;
  assert.deepEqual(refused, { error: "owner_ok_not_needed", reason: "owner_ok_question_already_sent" });
  assert.equal(sends.length, 1, "the owner gets one email");
  const questions = readOutsiderSendRecord(filesRoot).ownerOkQuestions;
  assert.equal(questions.length, 1);
  assert.equal(questions[0].source_path, mirrorPath("t-first"));
  assert.deepEqual(questions[0].matter_thread_ids, ["t-first"]);
} finally {
  server.close();
  relay.close();
}

console.log("owner-OK question claim: ok");
