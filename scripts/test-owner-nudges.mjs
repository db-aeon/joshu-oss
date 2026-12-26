#!/usr/bin/env npx tsx
/**
 * Unit tests: nudges (change owner-projects, capability
 * owner-nudge, tasks 8.1, 8.2, the nudge part of 6.4, and the morning cleanup of task 2.6).
 * Fake task service, fake owner outbox, fake Hermes compose. No network.
 *
 * Usage: npx tsx scripts/test-owner-nudges.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import express from "express";
import { Temporal } from "@js-temporal/polyfill";

import { cancelHandoff, createHandoff, handoffUrlForRecord } from "../src/browserHandoff/store.js";
import { buildComposeUserPrompt, setProactiveHermesRunner, stripRefLines } from "../src/proactive/composeMessage.js";
import { setOwnerOutboxForTests } from "../src/proactive/ownerOutbox.js";
import { registerProactiveRoutes } from "../src/proactive/routes.js";
import { applyNudgeSettingsChange, parseNudgeSettingsChange } from "../src/proactive/settings.js";
import { canSendNudge, factoryProactiveState, readProactiveState } from "../src/proactive/state.js";
import { isNudgeableOwnerTask } from "../src/proactive/sweep.js";
import { runMorningTaskFileCleanup, runProactiveTick } from "../src/proactive/tick.js";

const REPLY_WORDS = /\b(MORE|LESS|USEFUL|DONE|CLOSE|KEEP)\b/;

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

/** A box folder with a files root, a profile, and nudges allowed at every hour of every day. */
function makeBox(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `owner-nudges-${prefix}-`));
  const userDir = path.join(root, ".local", "arozos-data", "files", "users", "owner@example.com");
  const filesRoot = path.join(userDir, "Desktop", "joshu's files");
  fs.mkdirSync(filesRoot, { recursive: true });
  fs.mkdirSync(path.join(userDir, ".joshu", "nylas"), { recursive: true });
  fs.writeFileSync(
    path.join(userDir, ".joshu", "nylas", "profile.json"),
    JSON.stringify({ timezone: "America/Los_Angeles", workingHoursStart: "00:00", workingHoursEnd: "23:59", ownerName: "Pat" }),
  );
  const stateFile = path.join(root, ".joshu", "proactive", "state.json");
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const state = factoryProactiveState("2026-01-01");
  state.preferences.allowEvenings = true;
  state.preferences.allowWeekends = true;
  fs.writeFileSync(stateFile, JSON.stringify(state));
  return { root, filesRoot, stateFile };
}

function task(overrides) {
  return {
    taskId: "t_aa000001",
    board: "project-chicago-trip",
    project: "chicago-trip",
    projectName: "Chicago trip",
    title: "Hotel for the Chicago trip",
    kind: "work",
    status: "blocked",
    nextStep: "owner",
    waitsOn: "",
    held: false,
    callbackYes: false,
    question: "The Hilton or the Hyatt?",
    result: null,
    createdBy: "owner",
    origin: { channel: "sms" },
    linked: null,
    createdAt: "2026-11-28T10:00:00.000Z",
    ...overrides,
  };
}

function fakeTasks(list) {
  const out = { cleanups: 0 };
  out.listTasks = async () => ({ ok: true, status: 200, value: list });
  out.cleanupTaskFiles = async () => {
    out.cleanups += 1;
    return { removed: [] };
  };
  out.writeFinishedTaskEntries = async () => ({ written: [], failed: [], through: null, boards: [] });
  out.saveFinishedTaskEntries = async () => ({ saved: [], error: null, through: null });
  out.archiveQuietProjectBoards = async () => ({ archived: [], failed: [] });
  return out;
}

const emptyRecord = { recent: async () => [] };

/** Environment for a tick: no calendar check, no AROZ_DATA override, and an empty Hermes home. */
async function withTickEnv(box, fn) {
  const keys = ["AROZ_DATA", "JOSHU_AROZ_USER", "JOSHU_STATE_DIR", "HERMES_HOME", "COMPOSIO_API_KEY"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  process.env.HERMES_HOME = path.join(box.root, "hermes-empty");
  const outbox = [];
  const composes = [];
  setOwnerOutboxForTests(
    async (_root, input) => {
      outbox.push(input);
      return { ok: true, itemId: `o_${outbox.length}` };
    },
    async () => box.routeChannel ?? "sms",
  );
  setProactiveHermesRunner({
    ensureGatewayReady: async () => {},
    streamHermesChat: async (req) => {
      composes.push(req.messages.at(-1).content);
      return { finalText: box.composeReply ?? "Hi Pat, for the Chicago trip: the Hilton or the Hyatt?\nRef: pj/t_aa000001" };
    },
  });
  try {
    return await fn({ outbox, composes });
  } finally {
    setOwnerOutboxForTests(null);
    setProactiveHermesRunner(null);
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(box.root, { recursive: true, force: true });
  }
}

// Noon of the current date in Los Angeles: the date matches the date that the state reader uses.
const todayLA = Temporal.Now.zonedDateTimeISO("America/Los_Angeles").toPlainDate();
const noonLA = todayLA.toZonedDateTime({ timeZone: "America/Los_Angeles", plainTime: "12:00" }).toInstant();
const tickOpts = (box, tasks, extra = {}) => ({
  projectRoot: box.root,
  ownerTasks: tasks,
  messageRecord: emptyRecord,
  now: noonLA,
  kanbanBridge: async () => ({ success: true }),
  ...extra,
});

test("a task can get a nudge only when it waits on the owner, is not held, and waits on nobody else", () => {
  assert.equal(isNudgeableOwnerTask(task({})), true);
  assert.equal(isNudgeableOwnerTask(task({ held: true })), false);
  assert.equal(isNudgeableOwnerTask(task({ nextStep: "other_person", waitsOn: "Alex" })), false);
  assert.equal(isNudgeableOwnerTask(task({ waitsOn: "Alex" })), false);
  assert.equal(isNudgeableOwnerTask(task({ nextStep: "companion", status: "running" })), false);
  assert.equal(isNudgeableOwnerTask(task({ nextStep: "closed", status: "done" })), false);
});

test("Task that waits on another person: the proactive tick composes no nudge", async () => {
  const box = makeBox("other-person");
  await withTickEnv(box, async ({ outbox, composes }) => {
    const tasks = fakeTasks([task({ nextStep: "other_person", waitsOn: "Alex", question: "Waiting on Alex" })]);
    const result = await runProactiveTick(tickOpts(box, tasks));
    assert.equal(result.action, "skipped", JSON.stringify(result));
    assert.equal(result.reason, "no_candidates");
    assert.equal(outbox.length, 0);
    assert.equal(composes.length, 0);
  });
});

test("Held task: the proactive tick composes no nudge about it", async () => {
  const box = makeBox("held");
  await withTickEnv(box, async ({ outbox, composes }) => {
    const tasks = fakeTasks([task({ held: true })]);
    const result = await runProactiveTick(tickOpts(box, tasks));
    assert.equal(result.reason, "no_candidates", JSON.stringify(result));
    assert.equal(outbox.length, 0);
    assert.equal(composes.length, 0);
  });
});

test("a nudge about the open question of a task goes through the owner outbox without a reference line", async () => {
  const box = makeBox("sent");
  await withTickEnv(box, async ({ outbox, composes }) => {
    const tasks = fakeTasks([task({ held: true, taskId: "t_held0001" }), task({})]);
    const result = await runProactiveTick(tickOpts(box, tasks));
    assert.equal(result.action, "sent", JSON.stringify(result));
    assert.equal(outbox.length, 1);
    const item = outbox[0];
    assert.equal(item.kind, "nudge");
    assert.equal(item.taskId, "t_aa000001");
    assert.equal(item.project, "chicago-trip");
    assert.equal(item.title, "Hotel for the Chicago trip");
    assert.doesNotMatch(item.text, /Ref:/, "the reference line that the model wrote is removed");
    assert.doesNotMatch(item.text, REPLY_WORDS);
    assert.equal(composes.length, 1);
    assert.match(composes[0], /^Compose an outbound SMS to the box owner/);
    assert.match(composes[0], /Open question: The Hilton or the Hyatt\?/);
    assert.doesNotMatch(composes[0], /Append final line exactly/);
    const state = JSON.parse(fs.readFileSync(box.stateFile, "utf8"));
    assert.equal(state.sentCount, 1);
    assert.equal("feedbackPending" in state, false, "no reply words: an owner text is never read as nudge feedback");
    assert.equal(state.lastNudge.channel, "sms");
    assert.equal(state.nudgedOn.t_aa000001, todayLA.toString());
    // The limit of the day holds: the next tick sends nothing.
    const again = await runProactiveTick(tickOpts(box, tasks));
    assert.equal(again.reason, "daily_cap_reached", JSON.stringify(again));
    assert.equal(outbox.length, 1);
  });
});

test("Nudge by email: the compose prompt asks for an outbound email and for the email body text", async () => {
  const box = makeBox("email");
  box.routeChannel = "email";
  box.composeReply = "Hi Pat,\n\nFor the Chicago trip, would you like the Hilton or the Hyatt?\n\nRef: pj/t_aa000001";
  await withTickEnv(box, async ({ outbox, composes }) => {
    const result = await runProactiveTick(tickOpts(box, fakeTasks([task({})])));
    assert.equal(result.action, "sent", JSON.stringify(result));
    assert.match(composes[0], /^Compose an outbound email to the box owner/);
    assert.match(composes[0], /write the email body text only/);
    assert.match(composes[0], /Output ONLY the email body text\.$/);
    assert.doesNotMatch(outbox[0].text, /Ref:/);
    assert.doesNotMatch(outbox[0].text, REPLY_WORDS);
    assert.equal(result.channel, "email");
  });
});

test("Nudge by SMS and by chat: the compose names the channel, no reference line and no reply word", () => {
  const candidate = { taskId: "t_aa000001", board: "project-x", title: "Hotel", status: "blocked", blockReason: "Hilton or Hyatt?", rankScore: 1, rankSignals: {} };
  const sms = buildComposeUserPrompt({ candidate, channel: "sms" });
  assert.match(sms, /^Compose an outbound SMS to the box owner/);
  assert.doesNotMatch(sms, /Ref: pj/);
  assert.doesNotMatch(sms, /Weave feedback/);
  assert.match(sms, /Do not add a reference line\. Do not ask the owner to reply with a fixed word/);
  const chat = buildComposeUserPrompt({ candidate, channel: "chat" });
  assert.match(chat, /^Compose an outbound chat message to the box owner/);
  assert.equal(stripRefLines("Hi.\nRef: pj/t_1\n"), "Hi.");
});

test("the compose fallback (no Hermes) has no reference line and no reply word", async () => {
  const box = makeBox("fallback");
  await withTickEnv(box, async ({ outbox }) => {
    setProactiveHermesRunner(null);
    const result = await runProactiveTick(tickOpts(box, fakeTasks([task({})])));
    assert.equal(result.action, "sent", JSON.stringify(result));
    assert.equal(outbox[0].text, 'Hi Pat, a quick one about "Hotel for the Chicago trip": The Hilton or the Hyatt?');
  });
});

test("a task whose question went to the owner in the past 12 hours gets no nudge yet", async () => {
  const box = makeBox("recent");
  await withTickEnv(box, async ({ outbox }) => {
    const record = { recent: async () => [{ at: new Date(noonLA.epochMilliseconds - 3_600_000).toISOString(), channel: "sms", direction: "out", taskId: "t_aa000001", text: "q" }] };
    const result = await runProactiveTick(tickOpts(box, fakeTasks([task({})]), { messageRecord: record }));
    assert.equal(result.reason, "no_candidates", JSON.stringify(result));
    assert.equal(outbox.length, 0);
  });
});

/** A tick `days` after today at noon. */
const tickOn = (box, tasks, days) =>
  runProactiveTick(tickOpts(box, tasks, { now: todayLA.add({ days }).toZonedDateTime({ timeZone: "America/Los_Angeles", plainTime: "12:00" }).toInstant() }));

test("Nudge wait: another task gets the next nudge, and one task alone comes back after 4 days", async () => {
  const box = makeBox("wait");
  await withTickEnv(box, async ({ outbox }) => {
    const tasks = fakeTasks([
      task({ taskId: "t_a", createdAt: new Date().toISOString() }),
      task({ taskId: "t_b", createdAt: new Date(Date.now() - 90 * 3_600_000).toISOString() }),
    ]);
    const ids = [];
    for (const day of [0, 1, 2, 3, 4]) {
      const result = await tickOn(box, tasks, day);
      ids.push(result.action === "sent" ? result.candidate.taskId : result.reason);
    }
    assert.deepEqual(ids, ["t_a", "t_b", "no_candidates", "no_candidates", "t_a"]);
    assert.equal(outbox.length, 3);
  });
});

test("Several nudges each day: one task gets one nudge", async () => {
  const box = makeBox("cap3");
  fs.writeFileSync(box.stateFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(box.stateFile, "utf8")), dailyCap: 3 }));
  await withTickEnv(box, async ({ outbox }) => {
    const tasks = fakeTasks([task({})]);
    assert.equal((await tickOn(box, tasks, 0)).action, "sent");
    assert.equal((await tickOn(box, tasks, 0)).reason, "no_candidates");
    assert.equal(outbox.length, 1);
  });
});

test("Declined nudges: at most 3 composes in one run, nothing goes out, and the next run takes the next task", async () => {
  const box = makeBox("declined");
  box.composeReply = "**NO_NUDGE: the party was on Tuesday**";
  await withTickEnv(box, async ({ outbox, composes }) => {
    const tasks = fakeTasks(["t_1", "t_2", "t_3", "t_4"].map((taskId, i) => task({ taskId, createdAt: new Date(Date.now() - i * 3_600_000).toISOString() })));
    const result = await tickOn(box, tasks, 0);
    assert.equal(result.action, "skipped", JSON.stringify(result));
    assert.equal(result.reason, "nothing_to_ask");
    assert.deepEqual(result.declined.map((d) => d.taskId), ["t_1", "t_2", "t_3"]);
    assert.match(result.declined[0].reason, /^the party was on Tuesday/);
    assert.equal(composes.length, 3);
    assert.equal(outbox.length, 0);
    assert.equal(JSON.parse(fs.readFileSync(box.stateFile, "utf8")).sentCount, 0);
    box.composeReply = "Hi Pat, the Hilton or the Hyatt?";
    const next = await tickOn(box, tasks, 0);
    assert.equal(next.action, "sent");
    assert.equal(next.candidate.taskId, "t_4");
  });
});

test("Expired sign-in link: no link in the prompt, in the nudge, or in the fixed text", async () => {
  const box = makeBox("link");
  await withTickEnv(box, async ({ outbox, composes }) => {
    const record = createHandoff(box.root, { pageUrl: "https://x.test", pageTitle: "X", instructions: "Sign in" });
    const url = handoffUrlForRecord(record);
    const tasks = fakeTasks([task({ question: `Sign in here: ${url} (good until 10:16 pm)` }), task({ taskId: "t_b", question: `Sign in: ${url}`, createdAt: "2026-01-01T00:00:00Z" })]);
    assert.equal((await tickOn(box, tasks, 0)).action, "sent");
    assert.ok(composes[0].includes(url), "the link of a pending browser handoff stays");
    cancelHandoff(box.root, record.id);
    assert.equal((await tickOn(box, tasks, 1)).candidate.taskId, "t_b");
    assert.doesNotMatch(composes[1], /\/handoff\//);
    assert.match(composes[1], /Open question: Sign in: \[link expired\]/);
    assert.match(composes[1], /ask the owner to write back when they are ready/);
    setProactiveHermesRunner(null);
    assert.equal((await tickOn(box, tasks, 4)).action, "sent");
    assert.equal(
      outbox.at(-1).text,
      'Hi Pat, "Hotel for the Chicago trip" waits on you, and the link that I sent for it has expired. Write me when you are ready, and I\'ll send a new one.',
    );
  });
});

test("A failed send after a declined nudge keeps the nudge wait of the declined task only", async () => {
  const box = makeBox("declined-fail");
  await withTickEnv(box, async () => {
    setProactiveHermesRunner({
      ensureGatewayReady: async () => {},
      streamHermesChat: async (req) => ({ finalText: req.messages.at(-1).content.includes("Task one") ? "NO_NUDGE: over" : "Hi Pat." }),
    });
    setOwnerOutboxForTests(async () => ({ ok: false, error: "disk full" }), async () => "sms");
    const tasks = fakeTasks([
      task({ taskId: "t_a", title: "Task one", createdAt: new Date().toISOString() }),
      task({ taskId: "t_b", title: "Task two", createdAt: new Date(Date.now() - 50 * 3_600_000).toISOString() }),
    ]);
    const result = await tickOn(box, tasks, 0);
    assert.equal(result.action, "error", JSON.stringify(result));
    assert.deepEqual(result.declined, [{ taskId: "t_a", reason: "over" }]);
    const state = JSON.parse(fs.readFileSync(box.stateFile, "utf8"));
    assert.deepEqual(Object.keys(state.nudgedOn), ["t_a"]);
    assert.equal(state.sentCount, 0);
  });
});

test("the owner outbox failing is an error, and the nudge does not count", async () => {
  const box = makeBox("fail");
  await withTickEnv(box, async () => {
    setOwnerOutboxForTests(async () => ({ ok: false, error: "no route" }), async () => "sms");
    const result = await runProactiveTick(tickOpts(box, fakeTasks([task({})])));
    assert.equal(result.action, "error");
    assert.equal(result.reason, "no route");
    assert.equal(JSON.parse(fs.readFileSync(box.stateFile, "utf8")).sentCount, 0);
  });
});

test("morning cleanup of task files: once each owner-local day, at or after 06:00", async () => {
  const tasks = fakeTasks([]);
  let state = factoryProactiveState("2026-11-30");
  // 05:00 in Los Angeles: too early.
  state = await runMorningTaskFileCleanup(state, tasks, "America/Los_Angeles", "2026-11-30", Temporal.Instant.from("2026-11-30T13:00:00Z"));
  assert.equal(tasks.cleanups, 0);
  state = await runMorningTaskFileCleanup(state, tasks, "America/Los_Angeles", "2026-11-30", Temporal.Instant.from("2026-11-30T15:00:00Z"));
  assert.equal(tasks.cleanups, 1);
  assert.equal(state.taskFileCleanupDate, "2026-11-30");
  state = await runMorningTaskFileCleanup(state, tasks, "America/Los_Angeles", "2026-11-30", Temporal.Instant.from("2026-11-30T20:00:00Z"));
  assert.equal(tasks.cleanups, 1, "not twice on one day");
  const failing = { cleanupTaskFiles: async () => { throw new Error("bridge down"); } };
  const next = await runMorningTaskFileCleanup(factoryProactiveState("2026-12-01"), failing, "America/Los_Angeles", "2026-12-01", Temporal.Instant.from("2026-12-01T16:00:00Z"));
  assert.equal(next.taskFileCleanupDate, undefined, "a failed cleanup runs again at the next tick");
});

test("the tick runs the morning cleanup once a day and keeps the date", async () => {
  const box = makeBox("cleanup");
  await withTickEnv(box, async () => {
    const tasks = fakeTasks([]);
    await runProactiveTick(tickOpts(box, tasks));
    await runProactiveTick(tickOpts(box, tasks));
    assert.equal(tasks.cleanups, 1);
    assert.equal(JSON.parse(fs.readFileSync(box.stateFile, "utf8")).taskFileCleanupDate, todayLA.toString());
  });
});

test("the plain-word nudge settings: more, fewer, evenings, weekends", () => {
  assert.deepEqual(parseNudgeSettingsChange({ nudges: "fewer" }), { nudges: "fewer" });
  assert.deepEqual(parseNudgeSettingsChange({ evenings: true, weekends: "off" }), { evenings: true, weekends: false });
  assert.equal(parseNudgeSettingsChange({}), null);
  let state = factoryProactiveState("2026-11-30");
  state = applyNudgeSettingsChange(state, { nudges: "more" });
  assert.equal(state.dailyCap, 3);
  state = applyNudgeSettingsChange(state, { nudges: "more" });
  state = applyNudgeSettingsChange(state, { nudges: "more" });
  state = applyNudgeSettingsChange(state, { nudges: "more" });
  assert.equal(state.dailyCap, 5, "at most 5");
  state = applyNudgeSettingsChange(state, { evenings: true, weekends: true });
  assert.equal(state.preferences.allowEvenings, true);
  assert.equal(state.preferences.allowWeekends, true);
  state = applyNudgeSettingsChange(state, { evenings: false });
  assert.equal(state.preferences.allowEvenings, false);
});

test("Fewer nudges: after \"Send me fewer nudges\" the settings allow at most one nudge each day", async () => {
  const box = makeBox("fewer");
  const keys = ["AROZ_DATA", "JOSHU_AROZ_USER", "JOSHU_STATE_DIR"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  const state = { ...factoryProactiveState("2026-11-30"), dailyCap: 3, preferences: { ...factoryProactiveState("x").preferences, allowMorePerDay: true } };
  fs.writeFileSync(box.stateFile, JSON.stringify(state));
  const app = express();
  const router = express.Router();
  router.use(express.json());
  registerProactiveRoutes(router, { projectRoot: box.root });
  app.use("/joshu", router);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const url = `http://127.0.0.1:${server.address().port}/joshu/api/proactive/settings`;
  const post = (body) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }));
  try {
    // The companion read "Send me fewer nudges" and called nudge_settings with nudges fewer.
    const out = await post({ nudges: "fewer" });
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.deepEqual(out.body.settings, { dailyCap: 1, evenings: false, weekends: false });
    const after = readProactiveState(box.root);
    assert.equal(after.dailyCap, 1);
    assert.equal(canSendNudge(after).ok, true);
    assert.equal(canSendNudge({ ...after, sentCount: 1 }).ok, false, "at most one nudge each day");
    assert.equal((await post({ nothing: true })).status, 400);
  } finally {
    server.close();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

test("POST /api/proactive/nudge answers a declined nudge with 409 and starts the nudge wait", async () => {
  const box = makeBox("declined-route");
  box.composeReply = "NO_NUDGE: the party was on Tuesday";
  await withTickEnv(box, async ({ outbox }) => {
    const tasks = fakeTasks([task({ taskId: "t_a" })]);
    const app = express();
    const router = express.Router();
    router.use(express.json());
    registerProactiveRoutes(router, { projectRoot: box.root, ownerTasks: tasks });
    app.use("/joshu", router);
    const server = await new Promise((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const post = async () => {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/joshu/api/proactive/nudge`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      return { status: res.status, body: await res.json() };
    };
    try {
      assert.deepEqual(await post(), { status: 409, body: { ok: false, error: "nudge_declined", reason: "the party was on Tuesday" } });
      assert.equal((await post()).body.error, "no_candidate");
      assert.equal(outbox.length, 0);
    } finally {
      server.close();
    }
  });
});

let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${name}\n${error?.stack ?? error}`);
  }
}
if (failed) {
  console.error(`${failed} test(s) failed`);
  process.exit(1);
}
console.log(`all ${tests.length} tests passed`);
