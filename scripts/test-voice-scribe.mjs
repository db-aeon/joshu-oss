#!/usr/bin/env node
// Unit tests of change owner-projects, task 7.5 and the voice writer of task 5.3: the route
// POST /api/owner-projects/voice/transcript records the talk in the owner message record, answers
// 202 at once, and runs one pass over the transcript (a fake Hermes run here).
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "voice-scribe-"));
const savedEnv = { ...process.env };
process.env.JOSHU_OWNER_PROJECTS_STATE_DIR = path.join(tmp, "state");
process.env.JOSHU_OWNER_PROJECTS = "1";
process.env.HERMES_API_KEY = "svc-key";

const {
  buildVoicePassMessages,
  localDate,
  parseVoiceTranscriptBody,
  recordVoiceTranscript,
  registerVoiceScribeRoutes,
  tasksStartedByTalk,
} = await import("../src/ownerTasks/voiceRoutes.ts");
const { OwnerMessageRecord } = await import("../src/ownerChannel/messageRecord.ts");

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`not ok - ${name}\n${error.stack}`);
  }
}

const at = (s) => new Date(Date.parse("2026-11-29T17:00:00Z") + s * 1000).toISOString();
const talk = {
  channel: "voice",
  callId: "CA-1",
  chatId: "CA-1",
  transcript: [
    { role: "assistant", text: "Hi Dan, what can I do for you?", at: at(0) },
    { role: "user", text: "Book me a nonstop flight to Chicago on Tuesday.", at: at(3) },
    { role: "assistant", text: "I started on it in project Chicago trip.", at: at(5) },
    { role: "user", text: "Oh, and I need to renew my passport.", at: at(9) },
    { role: "assistant", text: "Got it.", at: at(10) },
    { role: "user", text: "What's on my calendar tomorrow?", at: at(14) },
    { role: "assistant", text: "You have the dentist at 3 PM.", at: at(18) },
  ],
  startedTaskIds: ["t_flight"],
  startedTitles: ["Nonstop flight to Chicago on Tuesday"],
};

const flightTask = {
  taskId: "t_flight",
  board: "project-chicago-trip",
  project: "chicago-trip",
  projectName: "Chicago trip",
  title: "Nonstop flight to Chicago on Tuesday",
  kind: "work",
  status: "running",
  nextStep: "companion",
  waitsOn: "",
  held: false,
  callbackYes: false,
  question: null,
  result: null,
  createdBy: "owner",
  origin: { channel: "voice", chatId: "CA-1", messageId: "CA-1:j1" },
  linked: null,
  createdAt: at(4),
};
const otherTask = { ...flightTask, taskId: "t_other", title: "Gym membership", origin: { channel: "sms", chatId: "+1" } };

await check("parse: bounds the transcript and needs a channel and a call id", () => {
  assert.equal(parseVoiceTranscriptBody({ channel: "sms", callId: "x", transcript: [] }).ok, false);
  assert.equal(parseVoiceTranscriptBody({ channel: "voice", transcript: [{ role: "user", text: "hi" }] }).ok, false);
  assert.equal(parseVoiceTranscriptBody({ channel: "voice", callId: "c", transcript: [] }).ok, false);
  const many = Array.from({ length: 260 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", text: `line ${i}`, at: at(i) }));
  const parsed = parseVoiceTranscriptBody({ channel: "jchat_voice", callId: "s1", chatId: "chat-1", transcript: many, startedTaskIds: ["a"] });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.value.transcript.length, 200);
  assert.equal(parsed.value.transcript.at(-1).text, "line 259", "the end of the talk is kept");
  assert.equal(parsed.value.chatId, "chat-1");
  const big = parseVoiceTranscriptBody({ channel: "voice", callId: "c", transcript: Array.from({ length: 10 }, () => ({ role: "user", text: "x".repeat(9000), at: at(0) })) });
  assert.ok(big.value.transcript.reduce((n, t) => n + t.text.length, 0) <= 40_000);
});

await check("5.3 voice writer: each turn goes to the owner message record", async () => {
  const record = new OwnerMessageRecord(path.join(tmp, "record.jsonl"));
  const written = await recordVoiceTranscript(record, talk);
  assert.equal(written, 7);
  const recent = await record.recent(20);
  const owner = recent.filter((m) => m.direction === "in");
  assert.equal(owner.length, 3);
  assert.ok(owner.every((m) => m.channel === "voice" && m.chat === "CA-1" && m.thread === "CA-1"));
  assert.equal(owner[1].text, "Oh, and I need to renew my passport.");
  assert.equal(owner[1].at, at(9), "the time of the turn, not the time of the write");
  const out = recent.filter((m) => m.direction === "out");
  assert.ok(out.every((m) => m.delivered === true));
});

await check("started tasks: by id, or by the origin of the talk", () => {
  const byOrigin = { ...flightTask, taskId: "t_late", title: "Hotel", origin: { channel: "voice", chatId: "CA-1", messageId: "CA-1:j7" } };
  const started = tasksStartedByTalk([flightTask, otherTask, byOrigin], { ...talk, startedTaskIds: ["t_flight"] });
  assert.deepEqual(started.map((t) => t.taskId), ["t_flight", "t_late"]);
});

await check("7.5 pass prompt: a request in passing gets a task_start instruction, a started task gets none", () => {
  const messages = buildVoicePassMessages({
    input: talk,
    block: "Project Chicago trip: 1 open task.",
    started: [flightTask],
    filesRoot: "/files",
    journalDate: "2026-11-29",
  });
  const all = messages.map((m) => m.content).join("\n");
  assert.equal(messages[0].role, "system");
  assert.match(messages[0].content, /start exactly one task with the tool task_start/);
  assert.match(messages[0].content, /also a request said in passing/);
  assert.match(messages[0].content, /Never start a task for a request that a task in the list "Tasks that the talk started" already covers/);
  assert.match(messages[0].content, /"messageId":"CA-1:pass"/);
  assert.match(messages[0].content, /\/files\/Projects\/<project slug>\/journal_2026-11-29\.md/);
  assert.match(messages[0].content, /do not send any message to the owner/);
  assert.match(messages[1].content, /Project Chicago trip: 1 open task/);
  const user = messages[2].content;
  assert.match(user, /Tasks that the talk started[^]*- t_flight: Nonstop flight to Chicago on Tuesday \(project Chicago trip/);
  assert.match(user, /Owner: Oh, and I need to renew my passport\./);
  assert.doesNotMatch(user, /being filed/, "a started title with a known task is not listed twice");
  assert.equal(all.split("\n").filter((line) => /task_start/.test(line)).length, 1, "one task_start instruction");
});

await check("7.5 pass prompt lists a task still being filed by its title", () => {
  const messages = buildVoicePassMessages({
    input: { ...talk, startedTaskIds: [], startedTitles: ["Nonstop flight to Chicago on Tuesday"] },
    block: "",
    started: [],
    filesRoot: null,
    journalDate: "2026-11-29",
  });
  assert.match(messages[2].content, /- \(being filed\): Nonstop flight to Chicago on Tuesday/);
  assert.match(messages[1].content, /no projects yet/);
});

await check("journal date is the local date of the talk", () => {
  assert.equal(localDate(new Date("2026-11-30T05:00:00Z"), "America/Los_Angeles"), "2026-11-29");
  assert.equal(localDate(new Date("2026-11-30T05:00:00Z"), "Not/AZone"), "2026-11-30");
});

// Route
const runs = [];
const appended = [];
let releaseRun;
const passDone = [];
const app = express();
const router = express.Router();
router.use(express.json({ limit: "12mb" }));
registerVoiceScribeRoutes(router, {
  projectRoot: tmp,
  listTasks: async () => ({ ok: true, status: 200, value: [flightTask, otherTask] }),
  record: () => ({ append: async (m) => (appended.push(m), { ...m }) }),
  block: async () => "Project Chicago trip: 1 open task.",
  filesRoot: () => "/files",
  timeZone: () => "America/Los_Angeles",
  runHermes: async (run) => {
    runs.push(run);
    await new Promise((resolve) => (releaseRun = resolve));
    return "Started t_pass: Renew passport. Journal: chicago-trip.";
  },
  onPassDone: (callId, out) => passDone.push({ callId, out }),
});
app.use("/joshu", router);
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const url = `http://127.0.0.1:${server.address().port}/joshu/api/owner-projects/voice/transcript`;
const post = (body, auth = "Bearer svc-key") =>
  fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...(auth ? { Authorization: auth } : {}) }, body: JSON.stringify(body) });

async function waitFor(predicate, label) {
  for (let i = 0; i < 200; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

await check("route: needs the voice service key", async () => {
  assert.equal((await post(talk, "")).status, 403);
  assert.equal((await post(talk, "Bearer wrong")).status, 403);
});

await check("route: 202 at once, then the record and one Hermes run in the background", async () => {
  const res = await post(talk);
  assert.equal(res.status, 202, "answers before the run ends");
  await waitFor(() => runs.length === 1, "the run");
  assert.equal(appended.length, 7);
  assert.equal(runs[0].sessionId, "voice-pass:CA-1");
  assert.match(runs[0].messages[2].content, /- t_flight: Nonstop flight/);
  assert.doesNotMatch(runs[0].messages[2].content, /Gym membership/, "a task of another channel is not a task of the talk");
  releaseRun();
  await waitFor(() => passDone.length === 1, "pass done");
  assert.equal(passDone[0].out.ok, true);
});

await check("route: a second post for the same talk runs no second pass", async () => {
  const res = await post(talk);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).duplicate, true);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(runs.length, 1);
});

await check("route: a talk without an owner turn is recorded but runs no pass", async () => {
  const res = await post({ ...talk, callId: "CA-2", transcript: [{ role: "assistant", text: "Hi Dan?", at: at(0) }] });
  assert.equal(res.status, 202);
  await waitFor(() => passDone.some((d) => d.callId === "CA-2"), "pass done");
  assert.equal(runs.length, 1);
});

await check("route: 404 while the switch is off", async () => {
  process.env.JOSHU_OWNER_PROJECTS = "0";
  try {
    assert.equal((await post({ ...talk, callId: "CA-3" })).status, 404);
  } finally {
    process.env.JOSHU_OWNER_PROJECTS = "1";
  }
});

server.close();
process.env = savedEnv;
fs.rmSync(tmp, { recursive: true, force: true });
if (failures) {
  console.error(`${failures} test(s) failed`);
  process.exit(1);
}
console.log("voice scribe tests passed");
