import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import http from "node:http";
import test, { after, beforeEach } from "node:test";

/**
 * Voice scribe of change owner-projects (tasks 7.1 to 7.5): start_task on the Joshu task API, a slow
 * think becomes a task, the project block in the opener and the think call, the voice prompt, and
 * the transcript handed to Joshu when the call ends. Change owner-direct-channels (task 6.1): the
 * named channel on start_task and task_channel, and the route in the intake reply. One fake server
 * plays Joshu and the Hermes api_server.
 */
const plan = {
  taskDelayMs: 0,
  thinkDelayMs: 0,
  thinkAnswer: "Your next meeting is at 2 PM with Sam.",
  block: "Project Chicago trip: 1 open task.",
  route: "callback",
  routeDelayMs: 0,
  notSetUp: new Set(),
};
const requests = [];
let nextTask = 0;

const server = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", async () => {
    const url = new URL(req.url, "http://x");
    const body = raw ? JSON.parse(raw) : undefined;
    requests.push({ method: req.method, path: url.pathname, body, auth: req.headers.authorization });
    const reply = (status, value) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(value));
    };
    const p = url.pathname;
    if (p === "/v1/chat/completions") {
      await new Promise((resolve) => setTimeout(resolve, plan.thinkDelayMs));
      if (res.destroyed) return;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: plan.thinkAnswer } }] })}\n\n`);
      res.end("data: [DONE]\n\n");
      return;
    }
    if (p === "/joshu/api/owner-projects/status") return reply(200, { ok: true, enabled: true });
    if (p === "/joshu/api/owner-projects/block") return reply(200, { ok: true, text: plan.block });
    if (p === "/joshu/api/owner-projects/tasks" && req.method === "POST") {
      await new Promise((resolve) => setTimeout(resolve, plan.taskDelayMs));
      nextTask += 1;
      const named = body.namedChannel && !plan.notSetUp.has(body.namedChannel) ? body.namedChannel : null;
      return reply(201, {
        ok: true,
        task: {
          taskId: `t_${nextTask}`, title: body.title, project: "chicago-trip", projectName: "Chicago trip", status: "ready", namedChannel: named,
          ...(body.namedChannel && !named ? { namedChannelWarning: `${body.namedChannel} is not set up on this box, so the task started without a named channel.` } : {}),
        },
      });
    }
    const channel = p.match(/^\/joshu\/api\/owner-projects\/tasks\/([^/]+)\/channel$/);
    if (channel) {
      if (plan.notSetUp.has(body.channel)) return reply(409, { ok: false, error: `${body.channel} is not set up on this box, so the task keeps its channel.` });
      return reply(200, { ok: true, task: { taskId: channel[1], namedChannel: body.channel === "none" ? null : body.channel } });
    }
    const route = p.match(/^\/joshu\/api\/owner-projects\/tasks\/([^/]+)\/route$/);
    if (route) {
      await new Promise((resolve) => setTimeout(resolve, plan.routeDelayMs));
      if (res.destroyed) return;
      return reply(200, { route: plan.route, reason: "test" });
    }
    if (p === "/joshu/api/owner-projects/voice/transcript") return reply(202, { ok: true });
    if (p === "/joshu/api/realtime-goals/defer") return reply(200, { ok: true, goalId: "g1", reply: "Queued." });
    return reply(200, { items: [] });
  });
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const base = `http://127.0.0.1:${server.address().port}`;

Object.assign(process.env, {
  JOSHU_VOICE_PROVIDER: "gemini_live",
  GEMINI_LIVE_MODEL: "gemini-3.8-live-extended-thinking",
  GEMINI_API_KEY: "test",
  HERMES_API_KEY: "svc",
  HERMES_API_BASE_URL: base,
  JOSHU_API_BASE_URL: `${base}/joshu`,
  JOSHU_OWNER_NAME: "Dan",
});
delete process.env.JOSHU_OWNER_PROJECTS;

const { GeminiLiveClient } = await import("../dist/geminiLiveClient.js");
const { TwilioRealtimeSession } = await import("../dist/twilioRealtimeSession.js");
const { runNativeVoiceTool } = await import("../dist/nativeToolRunner.js");
const { WorkClaimGuard } = await import("../dist/workClaimGuard.js");
const { selectRealtimeTools, PHONE_TOOL_NAMES } = await import("../dist/realtimeTools.js");
const { buildVoiceSystemPrompt, resolveJoshuIdentity, ownerProjectsVoiceRules } = await import("../dist/joshuIdentity.js");
const { buildOpenerContext, fetchOpener } = await import("../dist/opener.js");
const { runJoshuThinkDetailed } = await import("../dist/brainThink.js");
const own = await import("../dist/ownerProjects.js");

class FakeSocket extends EventEmitter {
  readyState = 1;
  sent = [];
  send(msg) {
    this.sent.push(JSON.parse(msg));
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close");
  }
  server(msg) {
    this.emit("message", Buffer.from(JSON.stringify(msg)));
  }
}
const geminiSockets = [];
GeminiLiveClient.prototype.createSocket = function createSocket() {
  const socket = new FakeSocket();
  geminiSockets.push(socket);
  return socket;
};

async function waitFor(predicate, label, tries = 300) {
  for (let i = 0; i < tries; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for ${label}`);
}

const ctx = (callId = "CA-1", channel = "voice") => ({
  channel,
  chatId: callId,
  callId,
  tasks: new own.VoiceTaskLog(),
});
const posts = (path) => requests.filter((r) => r.method === "POST" && r.path === path);

beforeEach(() => {
  plan.taskDelayMs = 0;
  plan.thinkDelayMs = 0;
  plan.route = "callback";
  plan.routeDelayMs = 0;
  plan.notSetUp = new Set();
  requests.length = 0;
  own.setOwnerProjectsSwitchForTest(undefined);
});
after(() => server.close());

// --- 7.1 start_task -------------------------------------------------------------------------

test("7.1 start_task makes a task through the Joshu task API and returns at once", async () => {
  const c = ctx("CA-71");
  const t0 = Date.now();
  const outcome = await runNativeVoiceTool({
    kind: "start_task",
    task: { callSid: "CA-71", jobId: "j1", presentation: "phone", title: "Flight to Chicago", objective: "Nonstop to Chicago on Tuesday", userQuote: "Book me a flight to Chicago Tuesday" },
    ownerProjects: c,
  });
  assert.ok(Date.now() - t0 < 1_000, "under a second");
  assert.equal(outcome.result.status, "queued");
  assert.equal(outcome.result.task_id, "t_" + nextTask);
  assert.equal(outcome.result.project, "Chicago trip");
  assert.match(outcome.result.instruction, /started on it in project Chicago trip/);
  assert.equal(outcome.result.route, "callback");
  assert.match(outcome.result.instruction, /I'll call you back when it's done or if I need you, or text you if you'd rather/);
  assert.match(outcome.result.instruction, /Do not offer a callback as a choice/);
  assert.doesNotMatch(outcome.result.instruction, /callback_yes/);
  const [post] = posts("/joshu/api/owner-projects/tasks");
  assert.deepEqual(post.body.origin, { channel: "voice", chatId: "CA-71", messageId: "CA-71:j1" });
  assert.equal(post.body.createdBy, "owner");
  assert.equal(post.body.idempotencyKey, "voice-task:CA-71:j1");
  assert.equal(post.body.namedChannel, undefined, "no channel named");
  assert.match(post.body.objective, /Book me a flight to Chicago Tuesday/);
  assert.equal(post.auth, "Bearer svc");
  assert.equal(posts("/joshu/api/realtime-goals/defer").length, 0, "no realtime goal");
});

test("7.1 a slow task API still answers in under a second; the task log keeps the task", async () => {
  plan.taskDelayMs = 1_500;
  const c = ctx("CA-72", "jchat_voice");
  const t0 = Date.now();
  const outcome = await runNativeVoiceTool({
    kind: "start_task",
    task: { callSid: "chat-1", jobId: "j2", presentation: "screen", title: "Passport renewal", objective: "Renew the passport" },
    ownerProjects: c,
  });
  assert.ok(Date.now() - t0 < 1_100, "answered within the reply time");
  assert.equal(outcome.result.status, "queued");
  assert.equal(outcome.result.task_id, undefined);
  assert.match(outcome.result.note, /still filing/);
  assert.match(outcome.result.instruction, /comes here in the chat/);
  assert.equal(outcome.result.route, undefined, "the screen names no route");
  assert.ok(!requests.some((r) => r.path.endsWith("/route")), "the screen reads no route");
  const settled = await c.tasks.settled(3_000);
  assert.equal(settled.taskIds.length, 1, "the task is known once Joshu made it");
});

test("7.1 with the switch off, start_task keeps the realtime-goal path", async () => {
  const outcome = await runNativeVoiceTool({
    kind: "start_task",
    task: { callSid: "CA-73", jobId: "j3", presentation: "phone", title: "Flights", objective: "Flights to Austin" },
  });
  assert.equal(outcome.result.goal_id, "g1");
  assert.equal(posts("/joshu/api/realtime-goals/defer").length, 1);
  assert.equal(posts("/joshu/api/owner-projects/tasks").length, 0);
});

test("7.1 the work claim check counts start_task as a tool call", () => {
  const guard = new WorkClaimGuard();
  guard.noteReply("I'm working on your Chicago flight now.", false);
  assert.equal(guard.onInteractionEnd({ functionCalls: ["start_task"], toolRunning: false }), undefined);
  guard.noteReply("I'm working on your Chicago flight now.", false);
  assert.ok(guard.onInteractionEnd({ functionCalls: [], toolRunning: false }), "without the call, the note comes");
});

test("7.1 + 6.1 start_task is declared on the phone and in jChat; task_channel and send_by only on the phone with the switch on", () => {
  const names = (tools) => tools.map((tool) => tool.name);
  const phoneTools = selectRealtimeTools(PHONE_TOOL_NAMES, [], { nativeAsyncTools: true, ownerProjects: true });
  const phone = names(phoneTools);
  assert.ok(phone.includes("start_task"));
  assert.ok(phone.includes("task_channel"));
  assert.ok(!phone.includes("callback_yes"), "6.1: callback_yes is gone");
  assert.ok(!PHONE_TOOL_NAMES.includes("callback_yes"));
  const webTools = selectRealtimeTools(undefined, [], { nativeAsyncTools: true, ownerProjects: true });
  const web = names(webTools);
  assert.ok(web.includes("start_task"));
  assert.ok(!web.includes("task_channel"));
  assert.equal(webTools.find((t) => t.name === "start_task").parameters.properties.send_by, undefined, "jChat: no send_by");
  const offTools = selectRealtimeTools(PHONE_TOOL_NAMES, [], { nativeAsyncTools: true });
  const off = names(offTools);
  assert.ok(off.includes("start_task"));
  assert.ok(!off.includes("task_channel"), "switch off: no new tool");
  assert.equal(offTools.find((t) => t.name === "start_task").parameters.properties.send_by, undefined, "switch off: no send_by");
  const startTask = phoneTools.find((t) => t.name === "start_task");
  assert.match(startTask.description, /never wait on the work/);
  assert.deepEqual(startTask.parameters.properties.send_by.enum, ["sms", "email", "call", "dont_call"]);
  assert.deepEqual(startTask.parameters.required, ["title", "objective", "user_quote"], "send_by is optional");
  const taskChannel = phoneTools.find((t) => t.name === "task_channel");
  assert.deepEqual(taskChannel.parameters.properties.channel.enum, ["sms", "email", "call", "dont_call"]);
  assert.deepEqual(taskChannel.parameters.required, ["channel"], "task_id is optional");
});

// --- 7.2 slow think ---------------------------------------------------------------------------

test("7.2 a think call past the budget starts a task with the words of the owner", async () => {
  plan.thinkDelayMs = 600;
  const c = ctx("CA-74");
  const outcome = await runNativeVoiceTool({
    kind: "think",
    think: { callSid: "CA-74", jobId: "k1", intent: "renew_passport", summary: "Owner wants the passport renewed", userQuote: "Can you renew my passport?", presentation: "phone" },
    ownerProjects: c,
    budgetMs: 100,
  });
  assert.equal(outcome.result.status, "queued");
  assert.equal(outcome.result.reason, "think_budget");
  assert.match(outcome.result.instruction, /took longer than a call can wait/);
  const [post] = posts("/joshu/api/owner-projects/tasks");
  assert.equal(post.body.title, "Can you renew my passport?");
  assert.match(post.body.objective, /renew my passport/);
  assert.equal(posts("/joshu/api/realtime-goals/jobs").length, 0, "no inline job, no late answer");
});

test("7.2 a follow-up on a task past the budget waits longer and never starts a task", async () => {
  plan.thinkDelayMs = 600;
  const c = ctx("CA-74b");
  const outcome = await runNativeVoiceTool({
    kind: "think",
    think: { callSid: "CA-74b", jobId: "k1b", intent: "task_follow_up", summary: "flight search status", userQuote: "I wanted to check on the flight search", presentation: "phone" },
    ownerProjects: c,
    budgetMs: 100,
  });
  assert.equal(outcome.result.status, "done", "the answer came within the extra wait");
  assert.equal(posts("/joshu/api/owner-projects/tasks").length, 0, "no new task for a status question");
});

test("7.2 a think call within the budget answers in the call and starts no task", async () => {
  const c = ctx("CA-75");
  const outcome = await runNativeVoiceTool({
    kind: "think",
    think: { callSid: "CA-75", jobId: "k2", intent: "calendar", summary: "next meeting", userQuote: "When is my next meeting?", presentation: "phone" },
    ownerProjects: c,
    budgetMs: 2_000,
  });
  assert.equal(outcome.result.status, "done");
  assert.equal(outcome.result.answer, plan.thinkAnswer);
  assert.equal(posts("/joshu/api/owner-projects/tasks").length, 0);
});

// --- 7.3 project block ------------------------------------------------------------------------

test("7.3 each think call gets the project block and skips the realtime-goal broker", async () => {
  await runJoshuThinkDetailed({ callSid: "CA-76", jobId: "k3", intent: "status", summary: "flight status", userQuote: "Where is the flight?", presentation: "phone", ownerProjects: true });
  const [run] = posts("/v1/chat/completions");
  const system = run.body.messages.filter((m) => m.role === "system").map((m) => m.content).join("\n");
  assert.match(system, /Project Chicago trip: 1 open task/);
  assert.match(system, /Do not start a new task here/);
  assert.equal(posts("/joshu/api/realtime-goals/route").length, 0);
  assert.equal(posts("/joshu/api/realtime-goals/context").length, 0);

  requests.length = 0;
  await runJoshuThinkDetailed({ callSid: "CA-77", jobId: "k4", intent: "status", summary: "s", userQuote: "q", presentation: "phone" });
  assert.equal(posts("/joshu/api/realtime-goals/route").length, 1, "switch off: the broker as before");
  assert.ok(!requests.some((r) => r.path === "/joshu/api/owner-projects/block"));
});

test("7.3 the opener gets the project block while the switch is on", async () => {
  const on = await fetchOpener("CA-78", "inbound", 2_500, { ownerProjects: true });
  assert.equal(on.projectBlock, plan.block);
  const context = buildOpenerContext("inbound", on);
  assert.match(context, /Projects and tasks of the owner/);
  assert.match(context, /Project Chicago trip/);

  requests.length = 0;
  const off = await fetchOpener("CA-79", "inbound");
  assert.equal(off.projectBlock, undefined);
  assert.ok(!requests.some((r) => r.path === "/joshu/api/owner-projects/block"));
});

// --- 7.4 prompt and callback yes ---------------------------------------------------------------

test("7.4 + 6.2 the voice prompt: start the task, keep talking, no callback offer on the phone", () => {
  const identity = resolveJoshuIdentity();
  const phone = buildVoiceSystemPrompt(identity, "phone", { nativeAsyncTools: true, ownerProjects: true });
  assert.match(phone, /call start_task/);
  assert.match(phone, /keep the conversation going/);
  assert.match(phone, /Never wait on the work of a task/);
  assert.match(phone, /name the project from the result/);
  assert.match(phone, /do not offer a callback as a choice/);
  assert.match(phone, /calls the owner back when the task is done or needs the owner, or texts when the owner says so/);
  assert.match(phone, /pass send_by to start_task/);
  assert.match(phone, /call task_channel/);
  assert.match(phone, /Never promise a channel that a tool result did not record/);
  assert.doesNotMatch(phone, /callback_yes/);
  assert.doesNotMatch(phone, /Want me to call you back/);
  assert.doesNotMatch(phone, /answer follows on its own/, "no late answers");
  const web = buildVoiceSystemPrompt(identity, "web", { nativeAsyncTools: true, ownerProjects: true });
  assert.match(web, /comes here in the chat/);
  assert.match(web, /Do not offer a phone call/);
  assert.doesNotMatch(web, /task_channel|send_by/);
  const off = buildVoiceSystemPrompt(identity, "phone", { nativeAsyncTools: true });
  assert.match(off, /confirm it is queued/);
  assert.doesNotMatch(off, /task_channel|callback_yes/);
});

// --- 6.1 named channel on the phone ------------------------------------------------------------

const channelPosts = () => requests.filter((r) => r.method === "POST" && r.path.endsWith("/channel"));

test("6.1 Text me after the start: task_channel records sms on the task of the call", async () => {
  const c = ctx("CA-80");
  const started = await runNativeVoiceTool({
    kind: "start_task",
    task: { callSid: "CA-80", jobId: "j9", presentation: "phone", title: "Amazon order", objective: "Order the printer paper" },
    ownerProjects: c,
  });
  const texted = await runNativeVoiceTool({ kind: "task_channel", args: { channel: "sms" }, ownerProjects: c });
  assert.equal(texted.result.status, "recorded");
  assert.equal(texted.result.task_id, started.result.task_id, "the latest task of the call");
  assert.equal(texted.result.channel, "sms");
  assert.match(texted.result.instruction, /you will text the owner/);
  const [post] = channelPosts();
  assert.equal(post.path, `/joshu/api/owner-projects/tasks/${started.result.task_id}/channel`);
  assert.deepEqual(post.body, { channel: "sms" });
  assert.equal(post.auth, "Bearer svc");

  const none = await runNativeVoiceTool({ kind: "task_channel", args: { channel: "sms" }, ownerProjects: ctx("CA-81") });
  assert.equal(none.result.status, "error", "no task of the call, nothing recorded");
  assert.match(none.result.instruction, /Do not promise a channel/);
  const odd = await runNativeVoiceTool({ kind: "task_channel", args: { channel: "pigeon" }, ownerProjects: c });
  assert.equal(odd.result.status, "error");
  assert.equal(channelPosts().length, 1, "an unknown channel is not sent");
});

test("6.1 Don't call me: the first text channel of the channel order", async () => {
  const { runTaskChannel, namedChannelFor, firstTextChannel } = own;
  // The order SMS then email (the default): sms.
  assert.equal(firstTextChannel({ ownerChannelOrder: ["sms", "email", "slack", "telegram"], channelChoice: "sms" }), "sms");
  assert.equal(firstTextChannel({ ownerChannelOrder: ["slack", "email", "sms"] }), "email");
  assert.equal(firstTextChannel({ ownerChannelOrder: ["call", "slack"], channelChoice: "email" }), "email", "no text channel in the order: the channel choice");
  assert.equal(firstTextChannel({ channelChoice: "email" }), "email", "a reader without the order");
  assert.equal(firstTextChannel(undefined), "sms");
  assert.equal(namedChannelFor("dont_call", () => { throw new Error("no file"); }), "sms", "a failed read falls back to sms");
  assert.equal(namedChannelFor("email", () => ({ ownerChannelOrder: ["sms"] })), "email", "a named channel stays");

  // With the request: start_task with send_by dont_call names sms.
  const c = ctx("CA-82");
  const started = await runNativeVoiceTool({
    kind: "start_task",
    task: { callSid: "CA-82", jobId: "j10", presentation: "phone", title: "Dentist", objective: "Move the dentist to Friday", userQuote: "Don't call me, I'm in a meeting. Move the dentist to Friday." },
    ownerProjects: c,
    sendBy: "dont_call",
  });
  assert.equal(started.result.status, "queued");
  const [post] = posts("/joshu/api/owner-projects/tasks");
  assert.equal(post.body.namedChannel, "sms");

  // Later in the call, with the order email first: email.
  const later = await runTaskChannel(c, { channel: "dont_call" }, () => ({ ownerChannelOrder: ["email", "sms"], channelChoice: "email" }));
  assert.equal(later.status, "recorded");
  assert.deepEqual(channelPosts().at(-1).body, { channel: "email" });
});

test("6.1 send_by at the start names the channel, and the intake reply names the route", async () => {
  plan.route = "sms";
  const c = ctx("CA-83");
  const started = await runNativeVoiceTool({
    kind: "start_task",
    task: { callSid: "CA-83", jobId: "j11", presentation: "phone", title: "Hotels in Austin", objective: "Three hotels in Austin" },
    ownerProjects: c,
    sendBy: "sms",
  });
  assert.equal(posts("/joshu/api/owner-projects/tasks")[0].body.namedChannel, "sms");
  assert.equal(started.result.route, "sms");
  assert.match(started.result.instruction, /I'll text you when it's done or if I need you/);
  const routeRead = requests.find((r) => r.path.endsWith("/route"));
  assert.equal(routeRead.path, `/joshu/api/owner-projects/tasks/${started.result.task_id}/route`);

  for (const [route, phrase] of [["email", /I'll email you/], ["slack", /You'll get it in writing/], ["jchat", /You'll get it in writing/], ["callback", /I'll call you back/]]) {
    plan.route = route;
    const out = await runNativeVoiceTool({
      kind: "start_task",
      task: { callSid: "CA-83", jobId: `j-${route}`, presentation: "phone", title: `Task ${route}`, objective: "x" },
      ownerProjects: c,
    });
    assert.match(out.result.instruction, phrase, route);
  }
});

test("6.1 a channel that is not set up: the start goes on, and the owner is told", async () => {
  plan.notSetUp = new Set(["email"]);
  const c = ctx("CA-84");
  const started = await runNativeVoiceTool({
    kind: "start_task",
    task: { callSid: "CA-84", jobId: "j12", presentation: "phone", title: "Hotels", objective: "Hotels" },
    ownerProjects: c,
    sendBy: "email",
  });
  assert.equal(started.result.status, "queued");
  assert.match(started.result.instruction, /not set up on this box/);
  assert.match(started.result.instruction, /do not promise that channel/);
  const refused = await runNativeVoiceTool({ kind: "task_channel", args: { channel: "email" }, ownerProjects: c });
  assert.equal(refused.result.status, "not_set_up");
  assert.match(refused.result.instruction, /email is not set up on this box/);
  assert.match(refused.result.instruction, /Do not promise that channel/);
});

test("6.2 a slow or failed route read keeps start_task fast, with the default sentence", async () => {
  plan.routeDelayMs = 2_000;
  const c = ctx("CA-85");
  const t0 = Date.now();
  const out = await runNativeVoiceTool({
    kind: "start_task",
    task: { callSid: "CA-85", jobId: "j13", presentation: "phone", title: "Flights", objective: "Flights" },
    ownerProjects: c,
  });
  assert.ok(Date.now() - t0 < 1_100, "answered within the reply time");
  assert.equal(out.result.route, "unknown");
  assert.match(out.result.instruction, /I'll call you back when it's done, or text you if you'd rather/);

  // A task that is still being filed has no id yet: the default sentence, and no route read.
  plan.routeDelayMs = 0;
  plan.taskDelayMs = 1_500;
  requests.length = 0;
  const filing = await runNativeVoiceTool({
    kind: "start_task",
    task: { callSid: "CA-85", jobId: "j14", presentation: "phone", title: "Hotel", objective: "Hotel" },
    ownerProjects: c,
  });
  assert.match(filing.result.instruction, /I'll call you back when it's done, or text you if you'd rather/);
  assert.match(filing.result.note, /task_channel without a task_id uses the latest task/);
  assert.ok(!requests.some((r) => r.path.endsWith("/route")));
  await c.tasks.settled(3_000);
});

// --- 7.5 transcript ----------------------------------------------------------------------------

test("7.5 the transcript keeps the whole talk within its limits", () => {
  const t = new own.VoiceTranscript();
  for (let i = 0; i < 250; i += 1) t.push(i % 2 ? "assistant" : "user", `turn ${i}`);
  assert.equal(t.all.length, own.TRANSCRIPT_MAX_TURNS);
  assert.equal(t.all.at(-1).text, "turn 249");
  const long = new own.VoiceTranscript();
  for (let i = 0; i < 10; i += 1) long.push("user", "x".repeat(9_000));
  assert.ok(long.all.reduce((sum, turn) => sum + turn.text.length, 0) <= own.TRANSCRIPT_MAX_CHARS);
});

test("7.5 phone call with the switch on: owner-projects setup, and the whole transcript goes to Joshu at the end", async () => {
  own.setOwnerProjectsSwitchForTest(true);
  const session = new TwilioRealtimeSession(new FakeSocket());
  session.handleStart("CA-call-1", "MZ-1", { gate: { mode: "inbound", via: "trusted" } });
  const gemini = geminiSockets.at(-1);
  gemini.emit("open");
  await waitFor(() => gemini.sent.some((msg) => msg.setup), "setup");
  const setup = gemini.sent.find((msg) => msg.setup).setup;
  const tools = setup.tools.flatMap((tool) => tool.functionDeclarations ?? []).map((decl) => decl.name);
  assert.ok(tools.includes("task_channel"));
  assert.ok(!tools.includes("callback_yes"));
  assert.match(setup.systemInstruction.parts[0].text, /keep the conversation going/);
  assert.match(setup.systemInstruction.parts[0].text, /Project Chicago trip/, "project block in the opener context");
  gemini.server({ setupComplete: {} });

  // Fourteen owner turns: more than the 12 turns of the think summary.
  for (let i = 0; i < 14; i += 1) {
    gemini.server({ serverContent: { inputTranscription: { text: `Owner line ${i}` } } });
    gemini.server({ serverContent: { turnComplete: true } });
  }
  gemini.server({ toolCall: { functionCalls: [{ id: "c1", name: "start_task", args: { title: "Flight to Chicago", objective: "Nonstop Tuesday", user_quote: "Book a flight to Chicago and text me", send_by: "sms" } }] } });
  await waitFor(() => gemini.sent.some((msg) => msg.toolResponse), "start_task result");
  const response = gemini.sent.find((msg) => msg.toolResponse).toolResponse.functionResponses[0].response;
  assert.equal(response.status, "queued");
  assert.equal(posts("/joshu/api/owner-projects/tasks")[0].body.namedChannel, "sms", "send_by reaches the task start");
  const taskId = response.task_id;

  session.close();
  await waitFor(() => posts("/joshu/api/owner-projects/voice/transcript").length === 1, "transcript post");
  const [post] = posts("/joshu/api/owner-projects/voice/transcript");
  assert.equal(post.body.channel, "voice");
  assert.equal(post.body.callId, "CA-call-1");
  assert.equal(post.body.transcript.filter((turn) => turn.role === "user").length, 14);
  assert.ok(post.body.transcript.every((turn) => turn.at));
  assert.deepEqual(post.body.startedTaskIds, [taskId]);
  assert.equal(posts("/joshu/api/realtime-goals/defer").length, 0);
});

test("7.5 phone call with the switch off: no transcript post, no new tool", async () => {
  own.setOwnerProjectsSwitchForTest(false);
  const session = new TwilioRealtimeSession(new FakeSocket());
  session.handleStart("CA-call-2", "MZ-2", { gate: { mode: "inbound", via: "trusted" } });
  const gemini = geminiSockets.at(-1);
  gemini.emit("open");
  await waitFor(() => gemini.sent.some((msg) => msg.setup), "setup");
  const setup = gemini.sent.find((msg) => msg.setup).setup;
  const tools = setup.tools.flatMap((tool) => tool.functionDeclarations ?? []).map((decl) => decl.name);
  assert.ok(!tools.includes("task_channel"));
  gemini.server({ setupComplete: {} });
  gemini.server({ serverContent: { inputTranscription: { text: "Hello there" } } });
  gemini.server({ serverContent: { turnComplete: true } });
  session.close();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(posts("/joshu/api/owner-projects/voice/transcript").length, 0);
  assert.ok(!requests.some((r) => r.path === "/joshu/api/owner-projects/block"));
});


// --- task_status (walkthrough on the canary box: a status question must not wait on think) ---------

test("task_status lists open tasks and tasks done in the last 24 hours, and is declared while the switch is on", async () => {
  const { taskStatusLines, TASK_STATUS_TOOL_NAME } = await import("../dist/ownerProjects.js");
  const now = Date.parse("2026-11-30T15:30:00Z");
  const lines = taskStatusLines([
    { title: "Nonstop IND to LAX", projectName: "other", status: "done", result: "American 1899, $480", completedAt: "2026-11-30T15:19:00Z" },
    { title: "Old thing", projectName: "other", status: "done", result: "x", completedAt: "2026-11-27T10:00:00Z" },
    { title: "Hotel", projectName: "Chicago trip", status: "blocked", nextStep: "owner", question: "Which hotel?" },
    { title: "Quotes", projectName: "Kitchen", status: "running", nextStep: "companion" },
    { title: "Blog posts", projectName: "Marketing", status: "todo", nextStep: "none" },
  ], now);
  assert.deepEqual(lines, [
    'other: "Nonstop IND to LAX" is done. Result: American 1899, $480',
    'Chicago trip: "Hotel" waits on the owner: Which hotel?',
    'Kitchen: "Quotes" is in work.',
    'Marketing: "Blog posts" is a to-do; nobody works on it until the owner says to start it.',
  ]);
  const names = (tools) => tools.map((tool) => tool.name);
  assert.ok(names(selectRealtimeTools(PHONE_TOOL_NAMES, [], { nativeAsyncTools: true, ownerProjects: true })).includes(TASK_STATUS_TOOL_NAME));
  assert.ok(names(selectRealtimeTools(undefined, [], { nativeAsyncTools: true, ownerProjects: true })).includes(TASK_STATUS_TOOL_NAME));
  assert.ok(!names(selectRealtimeTools(PHONE_TOOL_NAMES, [], { nativeAsyncTools: true })).includes(TASK_STATUS_TOOL_NAME));
  const rules = ownerProjectsVoiceRules("phone").join("\n");
  assert.match(rules, /call task_status/);
  assert.match(rules, /Never say it twice/);
  assert.match(rules, /Say each answer once/);
});
