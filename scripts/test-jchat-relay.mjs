#!/usr/bin/env npx tsx
/**
 * Tests: the jChat relay (change jchat-full-chat, tasks 2.1 to 2.5, 2.7, 2.8), with a fake Hermes gateway that
 * replays the recorded frames in test/fixtures/jchat-gateway/.
 *
 * Usage: npm run test:jchat-relay
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JChatDeviceLog, deviceOfFrame } from "../src/jchat/devices.ts";
import { JChatBrowserSession, goalNoticeBlock } from "../src/jchat/relay.ts";
import { JChatSessionIndex } from "../src/jchat/sessionIndex.ts";
import { JChatUploadStore, MAX_FILE_BYTES } from "../src/jchat/uploads.ts";
import { OwnerPromptStore } from "../src/ownerPrompts/store.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixtures = path.join(root, "test/fixtures/jchat-gateway");

function readFixture(name) {
  return fs
    .readFileSync(path.join(fixtures, `${name}.jsonl`), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

/** Gateway events (`params` of `event` notifications) of one fixture. */
function fixtureEvents(name) {
  return readFixture(name)
    .filter((row) => row.dir === "in" && row.f.method === "event")
    .map((row) => row.f.params);
}

function fixtureSessionId(name) {
  const ev = fixtureEvents(name).find((e) => typeof e.session_id === "string" && e.session_id.startsWith("local-"));
  return ev.session_id;
}

class FakeGateway {
  constructor(handlers, responder) {
    this.handlers = handlers;
    this.responder = responder;
    this.calls = [];
    this.closed = false;
  }
  async request(method, params = {}) {
    this.calls.push({ method, params });
    return this.responder(method, params, this);
  }
  emit(event) {
    this.handlers.onEvent(event);
  }
  drop() {
    this.handlers.onClose(new Error("dropped"));
  }
  close() {
    this.closed = true;
  }
}

function setup({ responder, hooks = {}, indexIds = [], prompts } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jchat-relay-"));
  const hermesHome = path.join(dir, "hermes");
  fs.mkdirSync(hermesHome, { recursive: true });
  const index = new JChatSessionIndex(dir);
  for (const id of indexIds) index.add(id);
  const uploads = new JChatUploadStore(dir);
  const sent = [];
  const gateways = [];
  const record = { ownerTurns: [], boxTurns: [], drained: [], devices: [] };
  const session = new JChatBrowserSession(
    { send: (text) => sent.push(JSON.parse(text)), close() {} },
    {
      index,
      uploads,
      prompts,
      reconnectDelaysMs: [1],
      connectGateway: async (handlers) => {
        const gw = new FakeGateway(handlers, responder ?? (() => ({})));
        gateways.push(gw);
        return gw;
      },
      hooks: {
        buildTurnContext: async () => ["[Joshu context: owner time 09:00]"],
        onOwnerTurn: (turn) => record.ownerTurns.push(turn),
        onOwnerDevice: (input) => record.devices.push(input),
        onBoxTurn: (turn) => record.boxTurns.push(turn),
        drainDesktopActions: ({ sessionId, toolPayload }) => {
          record.drained.push({ sessionId, tool: Boolean(toolPayload) });
          return toolPayload ? [{ type: "open", module: "jMail" }] : [];
        },
        ...hooks,
      },
    },
  );
  const call = async (frame) => {
    const id = Math.random();
    await session.handleBrowserFrame(JSON.stringify({ id, ...frame }));
    return sent.find((m) => m.id === id);
  };
  return { dir, hermesHome, index, uploads, session, sent, gateways, record, call, gw: () => gateways.at(-1) };
}

// 2.2: unknown operations and other channels' sessions are refused, with no gateway call.
{
  const t = setup();
  await t.session.start();
  const unknown = await t.call({ op: "shell.exec", command: "id" });
  assert.equal(unknown.ok, false);
  const sms = await t.call({ op: "open", sessionId: "local-sms-session" });
  assert.equal(sms.ok, false);
  assert.match(sms.error, /not a jChat chat/);
  const approval = await t.call({ op: "approval.respond", choice: "always" });
  assert.equal(approval.ok, false);
  assert.equal(t.gw().calls.length, 0, "no gateway method for refused operations");
  console.log("test-jchat-relay: refuses unknown operations and other sessions ok");
}

// 2.1 + 2.4: a new chat is created as a gui session, indexed, and the context goes only in api_text.
{
  const t = setup({
    responder: (method) => {
      if (method === "session.create") return { session_id: "local-new", execution_generation: 0, revision: 0 };
      if (method === "prompt.submit") return { admission_id: "adm-1", status: "queued" };
      return {};
    },
  });
  await t.session.start();
  const reply = await t.call({ op: "send", text: "What is on my calendar?" });
  assert.equal(reply.ok, true);
  assert.equal(reply.result.sessionId, "local-new");
  const create = t.gw().calls.find((c) => c.method === "session.create");
  assert.equal(create.params.source, "gui");
  assert.deepEqual(create.params.client, { name: "joshu-jchat" });
  assert.ok(t.index.isJChatSession("local-new"));
  const createdAt = t.sent.findIndex((m) => m.event === "session.created" && m.sessionId === "local-new");
  assert.ok(createdAt >= 0 && createdAt < t.sent.findIndex((m) => m.id !== undefined && m.ok), "session.created comes before the reply");
  const submit = t.gw().calls.find((c) => c.method === "prompt.submit");
  assert.equal(submit.params.text, "What is on my calendar?");
  assert.match(submit.params.api_text, /^\[Joshu context: owner time 09:00\]\n\nWhat is on my calendar\?$/);
  assert.deepEqual(t.record.ownerTurns, [{ sessionId: "local-new", text: "What is on my calendar?" }]);
  assert.ok(!JSON.stringify(t.sent).includes("ticket"), "no ticket reaches the browser");
  console.log("test-jchat-relay: send creates an indexed gui session, context only in api_text ok");
}

// Goal notices that the owner saw go with the next message, in api_text only.
{
  const t = setup({
    responder: (method) => {
      if (method === "session.create") return { session_id: "local-notice", execution_generation: 0, revision: 0 };
      if (method === "prompt.submit") return { admission_id: "adm-n", status: "queued" };
      return {};
    },
  });
  await t.session.start();
  const reply = await t.call({ op: "send", text: "Thanks", notices: ["The table at Nopa is booked\nfor 7 pm.", "", 42] });
  assert.equal(reply.ok, true);
  const submit = t.gw().calls.find((c) => c.method === "prompt.submit");
  assert.equal(submit.params.text, "Thanks");
  assert.match(submit.params.api_text, /finished in the background[^\n]*\n- The table at Nopa is booked for 7 pm\.\n\nThanks$/);
  assert.equal(goalNoticeBlock(["a", "b", "c", "d", "e", "f"]).split("\n").length, 6, "at most 5 notices");
  assert.equal(goalNoticeBlock("not a list"), "");
  assert.equal(goalNoticeBlock(["x".repeat(5000)]).split("\n")[1].length, 4002, "each notice is cut to 4000 characters");
  console.log("test-jchat-relay: goal notices go with the next message in api_text ok");
}

// 2.1: recorded tool events reach the browser in order with inputs and results; approvals are dropped.
{
  const sid = fixtureSessionId("tools");
  const t = setup({ indexIds: [sid], responder: () => ({ execution_generation: 1, revision: 1, last_sequence: 0 }) });
  await t.session.start();
  await t.call({ op: "open", sessionId: sid });
  for (const ev of fixtureEvents("tools")) t.gw().emit(ev);
  t.gw().emit({ type: "approval.request", session_id: sid, payload: { command: "rm -rf /tmp/x" } });
  t.gw().emit({ type: "tool.start", session_id: "local-other", payload: { name: "web_search", args: {} } });
  const pushed = t.sent.filter((m) => m.event && m.sessionId === sid);
  const tools = pushed.filter((m) => m.event === "tool.start" || m.event === "tool.complete");
  assert.deepEqual(
    tools.map((m) => `${m.event}:${m.payload.name}`),
    ["tool.start:web_search", "tool.complete:web_search", "tool.start:web_extract", "tool.complete:web_extract", "tool.start:terminal", "tool.complete:terminal"],
  );
  assert.ok(tools[0].payload.args && typeof tools[0].payload.args === "object", "tool.start carries args");
  assert.ok("result" in tools[1].payload, "tool.complete carries the result");
  assert.ok(!t.sent.some((m) => String(m.event).startsWith("approval")), "approval events are dropped");
  assert.ok(!t.sent.some((m) => m.sessionId === "local-other"), "events of other sessions are dropped");
  assert.equal(t.record.boxTurns.length, 1);
  assert.match(t.record.boxTurns[0].text, /Louvre/);
  assert.ok(!t.gw().calls.some((c) => c.method === "approval.respond"), "no approval answer");
  console.log("test-jchat-relay: tool events in order with args and results, approvals dropped ok");
}

// 2.5: desktop_open completes -> desktop actions go to the browser.
{
  const sid = "local-desk";
  const t = setup({ indexIds: [sid], responder: () => ({ execution_generation: 1 }) });
  await t.session.start();
  await t.call({ op: "open", sessionId: sid });
  t.gw().emit({ type: "tool.complete", session_id: sid, payload: { name: "desktop_open", args: { module: "jMail" }, result: "{}" } });
  const actions = t.sent.filter((m) => m.event === "desktop_action");
  assert.equal(actions.length, 1);
  assert.deepEqual(actions[0].action, { type: "open", module: "jMail" });
  console.log("test-jchat-relay: desktop_open sends one desktop action ok");
}

// 2.3: the list has only jChat sessions (indexed and legacy), newest first.
{
  const t = setup({
    indexIds: ["local-jchat-a", "local-gone", "local-just-made"],
    responder: (method, params) =>
      method === "session.list" && params.scope === "live"
        ? { sessions: [{ session_id: "local-jchat-a", source: "local", title: "Dentist search", started_at: 10, last_active_at: 60, running: true }] }
        : method === "session.list"
        ? {
            sessions: [
              { session_id: "local-sms", source: "local", title: "sms", started_at: 5 },
              { session_id: "local-jchat-a", source: "local", title: "Dentist search", started_at: 10, last_active_at: 50 },
              { session_id: "cron-xyz", source: "cron", title: "EA morning", started_at: 99 },
              { session_id: "slack-1", source: "slack", title: "slack", started_at: 77 },
            ],
          }
        : {},
  });
  t.session.deps.hooks.listLegacySessions = async () => [{ id: "hermes-chat-123", title: "Old chat", lastActive: 30, messageCount: 4 }];
  // "local-gone" was made two days ago; "local-just-made" a moment ago and not listed yet.
  const indexFile = path.join(t.dir, "jchat", "sessions.json");
  const data = JSON.parse(fs.readFileSync(indexFile, "utf8"));
  data.sessions["local-gone"].createdAt = new Date(Date.now() - 2 * 86400000).toISOString();
  fs.writeFileSync(indexFile, JSON.stringify(data));
  const fresh = new JChatSessionIndex(t.dir);
  t.index.cache = null;
  await t.session.start();
  const reply = await t.call({ op: "list" });
  const listCall = t.gw().calls.find((c) => c.method === "session.list" && c.params.scope === "stored");
  assert.equal(listCall.params.include_hidden, true);
  assert.equal(listCall.params.limit, 200);
  assert.equal(t.index.isJChatSession("local-just-made"), true, "a new id stays in the index");
  void fresh;
  assert.deepEqual(reply.result.sessions.map((s) => s.id), ["local-jchat-a", "hermes-chat-123"]);
  assert.equal(reply.result.sessions[1].legacy, true);
  assert.equal(reply.result.sessions[0].running, true, "the live row wins over the stored one");
  assert.equal(t.index.isJChatSession("local-gone"), false, "ids that Hermes no longer has leave the index");
  console.log("test-jchat-relay: list has only jChat sessions ok");
}

// The list stops paging once every indexed chat is found (a busy box has many sessions of other channels).
{
  const pages = [
    { sessions: [{ session_id: "local-cron-1", source: "cron", title: "EA" }, { session_id: "local-j1", source: "local", title: "Chat one" }], next_cursor: "c1" },
    { sessions: [{ session_id: "local-j2", source: "local", title: "Chat two" }], next_cursor: "c2" },
    { sessions: [{ session_id: "local-sms", source: "local", title: "sms" }], next_cursor: "c3" },
  ];
  const t = setup({
    indexIds: ["local-j1", "local-j2"],
    responder: (method, params) => {
      if (method !== "session.list") return {};
      if (params.scope === "live") return { sessions: [] };
      return pages[{ undefined: 0, c1: 1, c2: 2 }[params.cursor] ?? 2];
    },
  });
  await t.session.start();
  const reply = await t.call({ op: "list" });
  assert.deepEqual(reply.result.sessions.map((r) => r.id).sort(), ["local-j1", "local-j2"]);
  const stored = t.gw().calls.filter((c) => c.method === "session.list" && c.params.scope === "stored");
  assert.equal(stored.length, 2, "no third page once both indexed chats are found");
  console.log("test-jchat-relay: list stops paging when the index is complete ok");
}

// 2.8: upload limits, images staged natively, other files named in api_text.
{
  const t = setup({
    responder: (method) => {
      if (method === "session.create") return { session_id: "local-files" };
      if (method === "prompt.submit") return { admission_id: "adm-2" };
      return {};
    },
  });
  await t.session.start();
  await assert.rejects(t.uploads.save({ name: "big.pdf", mime: "application/pdf", bytes: Buffer.alloc(MAX_FILE_BYTES + 1) }), /25 MB/);
  const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
  const image = await t.uploads.save({ name: "photo.png", mime: "image/png", bytes: png });
  const doc = await t.uploads.save({ name: "notes.txt", mime: "text/plain", bytes: Buffer.from("Total due: 12 USD") });
  const many = [];
  for (let i = 0; i < 11; i += 1) many.push((await t.uploads.save({ name: `f${i}.txt`, mime: "text/plain", bytes: Buffer.from("x") })).id);
  const tooMany = await t.call({ op: "send", text: "eleven files", uploadIds: many });
  assert.equal(tooMany.ok, false);
  assert.match(tooMany.error, /up to 10 files/);
  const reply = await t.call({ op: "send", text: "Read these", uploadIds: [image.id, doc.id] });
  assert.equal(reply.ok, true, reply.error);
  const submit = t.gw().calls.filter((c) => c.method === "prompt.submit").at(-1);
  assert.equal(submit.params.attachments, undefined, "no native attachment (Hermes would save the model text)");
  assert.match(submit.params.api_text, /photo\.png \(image\/png, 16 bytes\): .*vision tool/);
  assert.match(submit.params.api_text, /notes\.txt \(text\/plain, 17 bytes\)/);
  assert.ok(!submit.params.text.includes("notes.txt"), "file lines stay out of the saved text");
  console.log("test-jchat-relay: upload limits, all files named in api_text ok");
}

// 3.4 / D9: edit rewinds to the row, then sends the new text.
{
  const sid = fixtureSessionId("edit");
  const t = setup({
    indexIds: [sid],
    responder: (method) => {
      if (method === "session.resume") return { execution_generation: 2, revision: 2 };
      if (method === "session.mutate") return { revision: 3, execution_generation: 3 };
      if (method === "prompt.submit") return { admission_id: "adm-3" };
      return {};
    },
  });
  await t.session.start();
  const reply = await t.call({ op: "edit", sessionId: sid, rowId: 125, text: "Name one fruit that is yellow." });
  assert.equal(reply.ok, true, reply.error);
  const mutate = t.gw().calls.find((c) => c.method === "session.mutate");
  assert.equal(mutate.params.operation, "rewind");
  assert.deepEqual(mutate.params.payload, { target_message_id: 125 });
  assert.equal(mutate.params.expected_revision, 2);
  assert.equal(mutate.params.expected_generation, 2);
  const order = t.gw().calls.map((c) => c.method);
  assert.ok(order.indexOf("session.mutate") < order.indexOf("prompt.submit"));
  console.log("test-jchat-relay: edit rewinds then submits ok");
}

// Stop, clarify, rename, delete.
{
  const sid = "local-ctl";
  const t = setup({ indexIds: [sid], responder: (method) => (method === "session.resume" ? { execution_generation: 4, revision: 7 } : {}) });
  await t.session.start();
  await t.call({ op: "open", sessionId: sid });
  await t.call({ op: "stop", sessionId: sid });
  const interrupt = t.gw().calls.find((c) => c.method === "session.interrupt");
  assert.deepEqual(interrupt.params, { session_id: sid, execution_generation: 4 });
  await t.call({ op: "clarify", sessionId: sid, promptId: "p1", generation: 4, answer: "Tea" });
  assert.deepEqual(t.gw().calls.find((c) => c.method === "clarify.respond").params, { session_id: sid, execution_generation: 4, prompt_id: "p1", answer: "Tea" });
  await t.call({ op: "rename", sessionId: sid, title: "  Dentist   search " });
  const rename = t.gw().calls.find((c) => c.method === "session.mutate" && c.params.operation === "rename");
  assert.deepEqual(rename.params.payload, { title: "Dentist search" });
  await t.call({ op: "delete", sessionId: sid });
  const del = t.gw().calls.find((c) => c.method === "session.mutate" && c.params.operation === "delete");
  assert.equal(del.params.expected_generation, 4);
  assert.equal(t.index.isJChatSession(sid), false);
  console.log("test-jchat-relay: stop, clarify, rename, delete ok");
}

// 2.1: after the gateway socket drops, the relay reconnects, follows the session again, and replays.
{
  const sid = fixtureSessionId("resume");
  const replay = fixtureEvents("resume").filter((e) => e.session_id === sid && e.type === "message.complete");
  const t = setup({
    indexIds: [sid],
    responder: (method) => {
      if (method === "session.resume") return { execution_generation: 1, revision: 1, last_sequence: 3, replay_epoch: "e1" };
      if (method === "session.events.since") return { events: replay, last_sequence: 13 };
      return {};
    },
  });
  await t.session.start();
  await t.call({ op: "open", sessionId: sid });
  t.gw().drop();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(t.gateways.length, 2, "a new gateway connection");
  const since = t.gateways[1].calls.find((c) => c.method === "session.events.since");
  assert.deepEqual(since.params, { session_id: sid, last_sequence: 3, replay_epoch: "e1" });
  const replayed = t.sent.filter((m) => m.event === "message.complete" && m.replayed === true);
  assert.equal(replayed.length, 1);
  assert.ok(t.sent.some((m) => m.event === "relay.reconnecting"));
  console.log("test-jchat-relay: reconnect follows the session and replays missed events ok");
}

// Change mobile-view, D9: each owner message records its device, without the text, and a failing
// device log never stops the message.
{
  const responder = (method) => {
    if (method === "session.create") return { session_id: "local-phone", execution_generation: 0, revision: 0 };
    if (method === "prompt.submit") return { admission_id: "adm-p", status: "queued" };
    return {};
  };
  const t = setup({ responder });
  await t.session.start();
  assert.equal((await t.call({ op: "send", text: "From my phone", surface: "phone" })).ok, true);
  assert.equal((await t.call({ op: "send", sessionId: "local-phone", text: "From my laptop" })).ok, true);
  assert.equal((await t.call({ op: "send", sessionId: "local-phone", text: "Odd", surface: "tablet" })).ok, true);
  assert.deepEqual(t.record.devices, [
    { sessionId: "local-phone", device: "phone" },
    { sessionId: "local-phone", device: "other" },
    { sessionId: "local-phone", device: "other" },
  ]);
  assert.equal(deviceOfFrame({ surface: "phone" }), "phone");
  assert.equal(deviceOfFrame({}), "other");

  const failing = setup({ responder, hooks: { onOwnerDevice: () => { throw new Error("disk full"); } } });
  await failing.session.start();
  assert.equal((await failing.call({ op: "send", text: "Still sent", surface: "phone" })).ok, true, "the message goes out");
  assert.ok(failing.gw().calls.some((c) => c.method === "prompt.submit"));

  const log = new JChatDeviceLog(t.dir);
  log.append({ sessionId: "local-phone", device: "phone", at: new Date("2026-12-02T10:00:00Z") });
  log.append({ sessionId: "local-phone", device: "other", at: new Date("2026-12-02T11:00:00Z") });
  const lines = fs.readFileSync(path.join(t.dir, "jchat", "devices.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines, [
    { at: "2026-12-02T10:00:00.000Z", sessionId: "local-phone", device: "phone" },
    { at: "2026-12-02T11:00:00.000Z", sessionId: "local-phone", device: "other" },
  ]);
  console.log("test-jchat-relay: each owner message records its device, never the text ok");
}

// Change owner-prompt-store, task 5.1: event `prompt` for the sessions of the connection only, the open
// owner prompts again on `open`, and operation `prompt` resolves only an owner prompt of such a session.
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jchat-prompts-"));
  const store = new OwnerPromptStore(path.join(dir, "prompts.json"));
  const openPrompt = (sessionId, route = "card") =>
    store.open({
      kind: "hermes_approval",
      origin: { channel: route === "card" ? "jchat" : "sms", sessionKey: `agent:main:local:dm:${sessionId}`, sessionId },
      step: `Run a command for ${sessionId}`,
      requestLabel: "a jChat chat",
      choices: ["once", "session", "deny"],
      route,
      expiresInMs: 300_000,
      withToken: true,
    });
  const responder = (method) => (method === "session.resume" ? { execution_generation: 1, revision: 1, last_sequence: 0 } : {});
  const t = setup({ responder, indexIds: ["local-mine", "local-other"], prompts: store });
  await t.session.start();

  // A prompt that is open before the chat is opened comes with `open`.
  const { prompt: early } = await openPrompt("local-mine");
  const opened = await t.call({ op: "open", sessionId: "local-mine" });
  assert.equal(opened.ok, true);
  assert.deepEqual(opened.result.ownerPrompts.map((p) => p.id), [early.id]);
  assert.equal(opened.result.ownerPrompts[0].state, "open");
  assert.ok(opened.result.ownerPrompts[0].expiresInMs > 290_000);
  assert.equal(opened.result.ownerPrompts[0].tokenHash, undefined, "no token hash reaches the browser");
  assert.equal(opened.result.ownerPrompts[0].origin, undefined, "no origin reaches the browser");

  // Events: one for the session of the connection, none for another session or an SMS prompt.
  const before = t.sent.length;
  const { prompt: mine } = await openPrompt("local-mine");
  const { prompt: other } = await openPrompt("local-other");
  const { prompt: sms } = await openPrompt("local-mine", "sms");
  const events = t.sent.slice(before).filter((m) => m.event === "prompt");
  assert.deepEqual(events.map((e) => [e.sessionId, e.payload.id]), [["local-mine", mine.id]]);
  assert.equal(events[0].payload.step, "Run a command for local-mine");
  assert.deepEqual(events[0].payload.choices, ["once", "session", "deny"]);

  // Operation `prompt`: a prompt of another session, an SMS prompt, a bad choice are refused.
  for (const [frame, pattern] of [
    [{ promptId: other.id, choice: "once" }, /not in this chat/],
    [{ promptId: sms.id, choice: "once" }, /not in this chat/],
    [{ promptId: 999, choice: "once" }, /not in this chat/],
    [{ promptId: mine.id, choice: "always" }, /Pick one of the buttons/],
  ]) {
    const refused = await t.call({ op: "prompt", ...frame });
    assert.equal(refused.ok, false);
    assert.match(refused.error, pattern);
  }
  assert.equal((await store.get(other.id)).state, "open");
  assert.equal((await store.get(sms.id)).state, "open");

  // A click resolves by id, the event shows the end state, and a second click gets the end state.
  const click = await t.call({ op: "prompt", promptId: mine.id, choice: "session" });
  assert.equal(click.ok, true);
  assert.equal(click.result.prompt.state, "approved");
  assert.equal(click.result.prompt.choice, "session");
  const ended = await store.get(mine.id);
  assert.equal(ended.endedBy, "card");
  const endEvent = t.sent.filter((m) => m.event === "prompt" && m.payload.id === mine.id).at(-1);
  assert.equal(endEvent.payload.state, "approved");
  const again = await t.call({ op: "prompt", promptId: mine.id, choice: "deny" });
  assert.equal(again.ok, true);
  assert.equal(again.result.prompt.state, "approved", "an ended owner prompt does not change");

  // A cancel from elsewhere reaches the card too; after close, no more events.
  await store.cancel(early.id, "producer_stopped");
  assert.equal(t.sent.filter((m) => m.event === "prompt" && m.payload.id === early.id).at(-1).payload.state, "cancelled");
  t.session.close();
  const afterClose = t.sent.length;
  await openPrompt("local-mine");
  assert.equal(t.sent.length, afterClose, "a closed connection gets no event");
  assert.equal(store.listenerCount("change"), 0, "close removes the listener");
  console.log("test-jchat-relay: owner prompt events and operation prompt ok");
}

console.log("test-jchat-relay: all ok");
