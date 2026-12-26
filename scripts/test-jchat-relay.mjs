#!/usr/bin/env npx tsx
/**
 * Tests: the jChat relay (change jchat-full-chat, tasks 2.1 to 2.5, 2.7, 2.8, and change jchat-history-attachments,
 * tasks 1.1 to 1.3 and 2.2), with a fake Hermes gateway that replays the recorded frames in test/fixtures/jchat-gateway/.
 *
 * Usage: npm run test:jchat-relay
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JChatDeviceLog, deviceOfFrame } from "../src/jchat/devices.ts";
import { HISTORY_PAGE_ROWS, JChatBrowserSession, RELAY_PING_MS, goalNoticeBlock } from "../src/jchat/relay.ts";
import { JChatSessionIndex } from "../src/jchat/sessionIndex.ts";
import { readStoredSessions } from "../src/jchat/storedSessions.ts";
import { FILES_ONLY_TEXT, JChatUploadStore, MAX_FILE_BYTES, matchUploadsToRows, uploadFileHeaders } from "../src/jchat/uploads.ts";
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

function setup({ responder, hooks = {}, indexIds = [], prompts, ownerSignedIn, log, pingMs } = {}) {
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
      ownerSignedIn,
      log,
      pingMs,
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
        getStoredSession: async (id) => (/pruned|gone|just-made/.test(id) ? null : { id, title: "" }),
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

// Change office-companion-edits, task 4.5: a message from the panel of a desktop app carries the app state, and
// each file has its own chats.
{
  let made = 0;
  const contexts = [];
  const appMessages = [];
  const t = setup({
    responder: (method) => {
      if (method === "session.create") return { session_id: `local-app-${(made += 1)}`, execution_generation: 0, revision: 0 };
      if (method === "session.list") return { sessions: [{ session_id: "local-app-1", title: "Parking", last_active: 10 }] };
      return {};
    },
    hooks: {
      buildTurnContext: async ({ app }) => {
        contexts.push(app);
        return app ? [`[app ${app.id} panel ${app.state.panel}]`] : ["[plain]"];
      },
      onAppMessage: (app) => appMessages.push(app.label),
    },
  });
  await t.session.start();
  const brief = { id: "office-app", scope: "user:/Desktop/brief.docx", label: "brief.docx", state: { panel: "abcd1234" } };
  const find = async (app) => (await t.call({ op: "find", app })).result.sessionId;
  assert.equal(await find(brief), null, "a file without a chat");
  const first = await t.call({ op: "send", text: "Make it shorter", app: brief });
  assert.equal(first.result.sessionId, "local-app-1");
  const submit = t.gw().calls.find((c) => c.method === "prompt.submit");
  assert.equal(submit.params.text, "Make it shorter", "the chat keeps only the words of the owner");
  assert.equal(submit.params.api_text, "[app office-app panel abcd1234]\n\nMake it shorter");
  assert.equal(await find(brief), "local-app-1");
  assert.equal(await find({ ...brief, scope: "user:/Desktop/budget.xlsx" }), null, "another file has no chat");
  assert.equal(await find({ ...brief, id: "jmail" }), null, "another app has no chat");
  await t.call({ op: "send", text: "Hello" });
  assert.equal(contexts.at(-1), null, "a message from jChat has no app state");
  assert.equal(await find(brief), "local-app-1");
  await new Promise((r) => setTimeout(r, 5));
  await t.call({ op: "send", text: "New chat", app: brief });
  assert.equal(await find(brief), "local-app-3", "the newest chat of the file");
  assert.deepEqual(appMessages, ["brief.docx", "brief.docx"]);
  const { result } = await t.call({ op: "list" });
  assert.equal(result.sessions[0].file, "brief.docx", "the chat list names the file");
  const reread = new JChatSessionIndex(t.dir);
  assert.equal(reread.lastOfFile("office-app", brief.scope), "local-app-3", "the file stays after a restart");
  assert.ok(!fs.readFileSync(reread.file, "utf8").includes("abcd1234"), "the index does not keep the app state");
  // Hermes deletes old sessions, and the panel then opens with an empty chat.
  const old = { ...brief, scope: "user:/Desktop/old.docx", label: "old.docx" };
  t.index.add("local-pruned", old, new Date(Date.now() - 40 * 24 * 3600 * 1000));
  assert.equal(t.index.lastOfFile("office-app", old.scope), "local-pruned");
  assert.equal(await find(old), null, "a chat that Hermes deleted");
  console.log("test-jchat-relay: app state of a message and chats of a file ok");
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
        ? {
            sessions: [
              { session_id: "local-jchat-a", source: "local", title: "Dentist search", started_at: 10, last_active_at: 60, running: true },
              { session_id: "local-terminal", source: "local", title: "a terminal session", started_at: 70, last_active_at: 80 },
            ],
          }
        : {},
    hooks: {
      // The stored sessions of Hermes with a source of jChat: also the sessions of other local clients.
      listStoredSessions: async () => [
        { id: "local-sms", source: "local", title: "sms", started_at: 5, last_active: 6 },
        { id: "local-jchat-a", source: "local", title: "Dentist search", started_at: 10, last_active: 50, message_count: 8 },
      ],
    },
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
  const listCalls = t.gw().calls.filter((c) => c.method === "session.list");
  assert.deepEqual(listCalls.map((c) => c.params.scope), ["live"], "the stored feed of the gateway is not read (change jchat-fast-open, D5)");
  assert.equal(listCalls[0].params.include_hidden, true, "a new chat with no title is hidden until it has one");
  assert.equal(listCalls[0].params.limit, 200);
  assert.equal(t.index.isJChatSession("local-just-made"), true, "a new id stays in the index");
  void fresh;
  assert.deepEqual(reply.result.sessions.map((s) => s.id), ["local-jchat-a", "hermes-chat-123"]);
  assert.equal(reply.result.sessions[1].legacy, true);
  assert.equal(reply.result.sessions[0].running, true, "the live row says that the chat runs");
  assert.deepEqual([reply.result.sessions[0].lastActiveAt, reply.result.sessions[0].messageCount], [60, 8], "the newer last activity of the two rows");
  assert.equal(t.index.isJChatSession("local-gone"), false, "ids that Hermes no longer has leave the index");
  console.log("test-jchat-relay: list has only jChat sessions ok");
}

// The chats of a file follow a rename in Office, and a new file with an old name has no chat (change office-new-files).
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jchat-files-"));
  const index = new JChatSessionIndex(dir);
  const app = (file) => ({ id: "office-app", scope: `desktop:${file}`, label: file });
  index.add("chat-old", app("Untitled document.docx"), new Date("2026-12-14T09:00:00Z"));
  index.add("chat-new", app("Untitled document.docx"), new Date("2026-12-15T09:00:00Z"));
  index.add("chat-other", app("budget.xlsx"));
  index.add("chat-gone", app("Plan.docx"));
  index.add("chat-plain");
  index.renameFile("office-app", "desktop:Untitled document.docx", { scope: "desktop:Plan.docx", label: "Plan.docx" });
  const reread = new JChatSessionIndex(dir);
  assert.equal(reread.lastOfFile("office-app", "desktop:Plan.docx"), "chat-new", "the chat follows the file, and not the chat of an earlier Plan.docx");
  assert.equal(reread.lastOfFile("office-app", "desktop:Untitled document.docx"), null);
  assert.deepEqual([reread.appFile("chat-old").label, reread.appFile("chat-gone").label], ["Plan.docx", "Plan.docx"], "past chats keep the name of their file");
  assert.equal(reread.lastOfFile("office-app", "desktop:budget.xlsx"), "chat-other");
  reread.releaseFile("office-app", "desktop:Plan.docx");
  assert.equal(reread.lastOfFile("office-app", "desktop:Plan.docx"), null);
  assert.equal(reread.isJChatSession("chat-new"), true, "the chat stays in the list of past chats");
  console.log("test-jchat-relay: chats follow a file ok");
}

// change jchat-fast-open 3.2: the stored sessions come a page of 200 at a time until a page is not full, for
// each source that a jChat session can have.
{
  const all = Array.from({ length: 450 }, (_, i) => ({ id: `local-${i}`, source: "local", last_active: 1000 - i }));
  const requests = [];
  const page = async (source, offset, limit) => {
    requests.push([source, offset, limit]);
    const data = source === "local" ? all.slice(offset, offset + limit) : source === "gui" ? [{ id: "local-gui-1", source: "gui" }] : [];
    return { object: "list", data, limit, offset, has_more: offset + limit < (source === "local" ? all.length : 1) };
  };
  const rows = await readStoredSessions(page, ["local"]);
  assert.equal(rows.length, 450);
  assert.deepEqual(requests, [["local", 0, 200], ["local", 200, 200], ["local", 400, 200]], "450 rows in three requests");
  requests.length = 0;
  const both = await readStoredSessions(page);
  assert.equal(both.length, 451, "the sessions of source local and of source gui");
  assert.deepEqual(requests.map((r) => r[0]), ["local", "local", "local", "gui"]);
  await assert.rejects(readStoredSessions(async () => Promise.reject(new Error("Hermes session list failed with status 503"))), /503/);
  console.log("test-jchat-relay: stored sessions page by page ok");
}

// change jchat-fast-open 3.3: where each chat of the list comes from, and what a failed read does.
{
  let storedFails = false;
  let liveFails = false;
  let stored = [
    { id: "local-only-stored", title: "Stored", started_at: 10, last_active: 400, message_count: 12 },
    { id: "local-old-but-active", title: "Old chat", started_at: 1, last_active: 300 },
    { id: "local-other-client", title: "not jChat", started_at: 50, last_active: 900 },
  ];
  const byId = [];
  const t = setup({
    indexIds: ["local-only-stored", "local-only-live", "local-in-neither", "local-old-but-active"],
    responder: (method, params) => {
      if (method !== "session.list") return {};
      assert.equal(params.scope, "live");
      if (liveFails) throw new Error("gateway restarting");
      // A new chat with no title: Hermes has not listed it with the stored sessions yet.
      return { sessions: [{ session_id: "local-only-live", title: "", started_at: 500, last_active_at: 500, running: true }] };
    },
    hooks: {
      listStoredSessions: async () => {
        if (storedFails) throw new Error("Hermes session list failed with status 503");
        return stored;
      },
      getStoredSession: async (id) => {
        byId.push(id);
        return { id, title: `By id ${id}`, started_at: 20, ended_at: null };
      },
      getNewestMessageAt: async () => 350,
    },
  });
  await t.session.start();
  const list = async () => (await t.call({ op: "list" })).result.sessions.map((r) => [r.id, r.lastActiveAt, r.running]);
  assert.deepEqual(await list(), [
    ["local-only-live", 500, true],
    ["local-only-stored", 400, false],
    ["local-in-neither", 350, false],
    ["local-old-but-active", 300, false],
  ]);
  assert.deepEqual(byId, ["local-in-neither"], "only the chat that both reads left out is read by its id");

  // The owner sends a message in the old chat: it is first in the list.
  stored = stored.map((row) => (row.id === "local-old-but-active" ? { ...row, last_active: 800 } : row));
  assert.equal((await list())[0][0], "local-old-but-active");

  // The stored read fails: no chat leaves the list, and the chats come from the live feed and the reads by id.
  storedFails = true;
  byId.length = 0;
  const withoutStored = await list();
  assert.deepEqual(withoutStored.map((r) => r[0]).sort(), ["local-in-neither", "local-old-but-active", "local-only-live", "local-only-stored"]);
  assert.equal(byId.length, 3);
  for (const id of ["local-only-stored", "local-in-neither", "local-old-but-active"]) assert.equal(t.index.isJChatSession(id), true);

  // The live feed fails: the stored chats and the reads by id still make the list.
  storedFails = false;
  liveFails = true;
  assert.deepEqual((await list()).map((r) => r[0]).sort(), ["local-in-neither", "local-old-but-active", "local-only-live", "local-only-stored"]);

  // Both fail: the relay says that the list did not load, so the window keeps the list that it shows.
  storedFails = true;
  const failed = await t.call({ op: "list" });
  assert.equal(failed.ok, false);
  assert.equal(failed.error, "The chat list did not load.");
  assert.equal(t.index.isJChatSession("local-only-live"), true, "and no chat leaves the index");
  console.log("test-jchat-relay: the list from the stored sessions, the live feed, and reads by id ok");
}

// A chat of the index can be in neither read of the list: the stored sessions leave out a chat with no title
// and an archived chat, and the live feed has only the chats that the gateway holds. jChat reads each missing
// chat by its id: a chat that Hermes still has stays and is listed; only a chat that
// Hermes answers it no longer has leaves the index; a failed read keeps the chat.
{
  const reads = [];
  const t = setup({
    indexIds: ["local-new-chat", "local-old-video", "local-pruned-chat", "local-read-fails", "local-made-now-gone"],
    // "local-old-video" is in neither read.
    responder: (method) => (method === "session.list" ? { sessions: [], scope: "live" } : {}),
    hooks: {
      listStoredSessions: async () => [{ id: "local-new-chat", source: "local", title: "New", started_at: 90, last_active: 95 }],
      getStoredSession: async (id) => {
        reads.push(id);
        if (id === "local-old-video") return { id, title: "Social video", started_at: 10, ended_at: 20, message_count: 223 };
        if (id === "local-read-fails") throw new Error("Hermes session read failed with status 503");
        return null;
      },
    },
  });
  const indexFile = path.join(t.dir, "jchat", "sessions.json");
  const data = JSON.parse(fs.readFileSync(indexFile, "utf8"));
  for (const id of ["local-new-chat", "local-old-video", "local-pruned-chat", "local-read-fails"]) {
    data.sessions[id].createdAt = new Date(Date.now() - 2 * 86400000).toISOString();
  }
  fs.writeFileSync(indexFile, JSON.stringify(data));
  t.index.cache = null;
  await t.session.start();
  const reply = await t.call({ op: "list" });
  assert.deepEqual(reads.sort(), ["local-made-now-gone", "local-old-video", "local-pruned-chat", "local-read-fails"], "only the chats that the list left out");
  const old = reply.result.sessions.find((r) => r.id === "local-old-video");
  assert.ok(old, "a chat that Hermes still has is in the list");
  assert.deepEqual([old.title, old.lastActiveAt, old.messageCount], ["Social video", 20, 223]);
  assert.equal(t.index.isJChatSession("local-old-video"), true, "and stays in the index");
  assert.equal(t.index.isJChatSession("local-read-fails"), true, "a failed read keeps the chat");
  assert.equal(t.index.isJChatSession("local-pruned-chat"), false, "a chat that Hermes no longer has leaves the index");
  assert.equal(t.index.isJChatSession("local-made-now-gone"), true, "a chat younger than a day stays: Hermes stores it with its first message");
  const open = await t.call({ op: "open", sessionId: "local-old-video" });
  assert.doesNotMatch(open.error ?? "", /not a jChat chat/, "the old chat opens");
  console.log("test-jchat-relay: an old chat missing from the list stays ok");
}

// A chat that is in neither read keeps its place in the list: the read by id has no last activity and no end
// time, so the list dates the chat by its newest message, as the other reads do. Before, it fell back to the
// start time and the chat went far down the list (seen on a box, 2026-12-21).
{
  // "local-freight" started at 10 and the owner last wrote in it at 500. "local-plan" was active at 300.
  let feed = "live";
  const newestReads = [];
  const t = setup({
    indexIds: ["local-freight", "local-plan", "local-no-messages"],
    responder: (method) => {
      if (method !== "session.list") return {};
      return { sessions: feed === "live" ? [{ session_id: "local-freight", source: "local", title: "Freight", started_at: 10, last_active_at: 500 }] : [] };
    },
    hooks: {
      listStoredSessions: async () => {
        const freight = { id: "local-freight", source: "local", title: "Freight", started_at: 10, last_active: 500 };
        const plan = { id: "local-plan", source: "local", title: "Plan", started_at: 100, last_active: 300 };
        const quiet = { id: "local-no-messages", source: "local", title: "Quiet", started_at: 200, last_active: 200 };
        return feed === "stored" ? [freight, plan, quiet] : [plan];
      },
      getStoredSession: async (id) => {
        if (id === "local-freight") return { id, title: "Freight", started_at: 10, ended_at: null, message_count: 40 };
        return { id, title: "Quiet", started_at: 200, ended_at: null, message_count: 0 };
      },
      getNewestMessageAt: async (id) => {
        newestReads.push(id);
        if (id === "local-no-messages") throw new Error("Hermes message read failed with status 503");
        return 500;
      },
    },
  });
  await t.session.start();
  const order = async () => (await t.call({ op: "list" })).result.sessions.map((r) => [r.id, r.lastActiveAt]);
  const expected = [["local-freight", 500], ["local-plan", 300], ["local-no-messages", 200]];
  assert.deepEqual(await order(), expected, "live feed; a chat whose message read fails falls back to its start time");
  feed = "neither";
  assert.deepEqual(await order(), expected, "the chat in neither read keeps its place by its newest message");
  assert.deepEqual(newestReads.sort(), ["local-freight", "local-no-messages", "local-no-messages"], "only the chats read by id");
  feed = "stored";
  assert.deepEqual(await order(), expected, "stored sessions");
  console.log("test-jchat-relay: a chat in neither read keeps its place ok");
}

// A last activity in the read by id wins, with no read of the newest message.
{
  const newestReads = [];
  const t = setup({
    indexIds: ["local-a"],
    responder: (method) => (method === "session.list" ? { sessions: [] } : {}),
    hooks: {
      getStoredSession: async (id) => ({ id, title: "A", started_at: 10, ended_at: null, last_active: 700 }),
      getNewestMessageAt: async (id) => {
        newestReads.push(id);
        return 600;
      },
    },
  });
  await t.session.start();
  const reply = await t.call({ op: "list" });
  assert.equal(reply.result.sessions[0].lastActiveAt, 700);
  assert.deepEqual(newestReads, []);
  console.log("test-jchat-relay: last activity of the read wins ok");
}

// A list with no getStoredSession hook drops nothing.
{
  const t = setup({ indexIds: ["local-gone-1"], responder: (method) => (method === "session.list" ? { sessions: [] } : {}) });
  delete t.session.deps.hooks.getStoredSession;
  const indexFile = path.join(t.dir, "jchat", "sessions.json");
  const data = JSON.parse(fs.readFileSync(indexFile, "utf8"));
  data.sessions["local-gone-1"].createdAt = new Date(Date.now() - 2 * 86400000).toISOString();
  fs.writeFileSync(indexFile, JSON.stringify(data));
  t.index.cache = null;
  await t.session.start();
  await t.call({ op: "list" });
  assert.equal(t.index.isJChatSession("local-gone-1"), true);
  console.log("test-jchat-relay: no read, no drop ok");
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

// jchat-history-attachments 1.1: the owner row of each upload (design D2).
{
  const t = (iso) => Date.parse(iso) / 1000;
  const base = { name: "a.zip", mime: "application/zip", size: 3, path: "/x/a.zip", sessionId: "local-s" };
  const rows = [
    { role: "user", row_id: 10, timestamp: t("2026-12-19T20:00:05Z"), text: "first" },
    { role: "assistant", row_id: 11, timestamp: t("2026-12-19T20:00:20Z"), text: "ok" },
    { role: "user", row_id: 12, timestamp: t("2026-12-19T20:16:27Z"), text: "please replace what was made with this" },
    { role: "assistant", row_id: 13, timestamp: t("2026-12-19T20:17:00Z"), text: "done" },
    { role: "user", row_id: 14, timestamp: t("2026-12-19T20:40:00Z"), text: "later" },
  ];
  const uploads = [
    // The case of an older upload: an upload from before the change, with only its upload time.
    { ...base, id: "8defc522-0000-4000-8000-000000000001", createdAt: "2026-12-19T20:16:25.000Z" },
    // A new upload that names its row.
    { ...base, id: "8defc522-0000-4000-8000-000000000002", createdAt: "2026-12-19T19:59:00.000Z", claimedAt: "2026-12-19T20:00:04.000Z", sentAt: "2026-12-19T20:00:04.500Z", rowId: 10 },
    // A row that a rewind removed: the file went with it.
    { ...base, id: "8defc522-0000-4000-8000-000000000003", createdAt: "2026-12-19T20:30:00.000Z", sentAt: "2026-12-19T20:30:01.000Z", rowId: 99 },
    // A failed send: claimed, never sent.
    { ...base, id: "8defc522-0000-4000-8000-000000000004", createdAt: "2026-12-19T20:39:00.000Z", claimedAt: "2026-12-19T20:39:01.000Z" },
    // A queued send: sent, no row id yet, the row came 3 minutes later.
    { ...base, id: "8defc522-0000-4000-8000-000000000005", createdAt: "2026-12-19T20:36:00.000Z", claimedAt: "2026-12-19T20:37:00.000Z", sentAt: "2026-12-19T20:37:00.000Z" },
    // An old upload too far from any owner row.
    { ...base, id: "8defc522-0000-4000-8000-000000000006", createdAt: "2026-12-19T20:20:00.000Z" },
  ];
  const { byRow, newBindings } = matchUploadsToRows(uploads, rows);
  assert.deepEqual(byRow.get(12).map((u) => u.id), [uploads[0].id], "the older upload goes on the row 2 seconds later");
  assert.deepEqual(byRow.get(10).map((u) => u.id), [uploads[1].id], "an upload with rowId goes on that row");
  assert.deepEqual(byRow.get(14).map((u) => u.id), [uploads[4].id], "a queued upload goes on the next owner row");
  assert.equal(byRow.has(99), false);
  assert.equal([...byRow.values()].flat().some((u) => u.id === uploads[3].id), false, "a failed send goes nowhere");
  assert.equal([...byRow.values()].flat().some((u) => u.id === uploads[5].id), false, "an old upload far from a row goes nowhere");
  assert.deepEqual(newBindings, [{ id: uploads[0].id, rowId: 12 }, { id: uploads[4].id, rowId: 14 }]);
  console.log("test-jchat-relay: the owner row of each upload ok");
}

// jchat-history-attachments 1.3: the headers of the file of an upload (design D3).
{
  const png = uploadFileHeaders({ name: "photo.png", mime: "image/png" });
  assert.equal(png["Content-Type"], "image/png");
  assert.match(png["Content-Disposition"], /^inline;/);
  const pdf = uploadFileHeaders({ name: "invoice.pdf", mime: "application/pdf" });
  assert.match(pdf["Content-Disposition"], /^inline;/);
  for (const file of [{ name: "files.zip", mime: "application/zip" }, { name: "page.html", mime: "text/html" }, { name: "logo.svg", mime: "image/svg+xml" }]) {
    const headers = uploadFileHeaders(file);
    assert.equal(headers["Content-Type"], "application/octet-stream", `${file.name} downloads`);
    assert.match(headers["Content-Disposition"], /^attachment;/);
  }
  for (const headers of [png, pdf]) {
    assert.equal(headers["X-Content-Type-Options"], "nosniff");
    assert.equal(headers["Content-Security-Policy"], "sandbox");
  }
  const named = uploadFileHeaders({ name: 'résumé "v2".pdf', mime: "application/pdf" });
  assert.match(named["Content-Disposition"], /filename="r_sum_ _v2_\.pdf"; filename\*=UTF-8''r%C3%A9sum%C3%A9%20%22v2%22\.pdf/);
  console.log("test-jchat-relay: headers of the file of an upload ok");
}

// jchat-history-attachments 1.2, 2.2: a file goes on its owner row in the transcript, and an edit keeps it.
{
  let nextRow = 40;
  const stored = [];
  const t = setup({
    responder: (method, params) => {
      if (method === "session.create") return { session_id: "local-history", execution_generation: 0, revision: 0 };
      if (method === "session.resume") return { execution_generation: 0, revision: 1 };
      if (method === "session.mutate") {
        const at = stored.findIndex((row) => row.row_id === params.payload.target_message_id);
        if (at >= 0) stored.splice(at);
        return { revision: 2 };
      }
      if (method === "prompt.submit") {
        if (params.text === "fail me") throw new Error("gateway refused");
        const row = { role: "user", row_id: (nextRow += 1), timestamp: Date.now() / 1000, text: params.text };
        stored.push(row, { role: "assistant", row_id: (nextRow += 1), timestamp: Date.now() / 1000, text: "Got it." });
        return { admission_id: "adm-h", status: "streaming", user_row_id: row.row_id };
      }
      if (method === "session.transcript") return { session_id: params.session_id, rows: stored.map((row) => ({ ...row })), reset: false };
      return {};
    },
  });
  await t.session.start();
  const zip = await t.uploads.save({ name: "site.zip", mime: "application/zip", bytes: Buffer.from("PK\u0003\u0004zip") });
  const sent = await t.call({ op: "send", text: "please replace what was made with this", uploadIds: [zip.id] });
  assert.equal(sent.ok, true, sent.error);
  const manifest = t.uploads.get(zip.id);
  assert.equal(manifest.rowId, 41, "the row id from prompt.submit is in the manifest");
  assert.ok(manifest.sentAt && manifest.claimedAt);

  const photo = await t.uploads.save({ name: "photo.png", mime: "image/png", bytes: Buffer.from("89504e470d0a1a0a0000000d49484452", "hex") });
  const note = await t.uploads.save({ name: "a-note.txt", mime: "text/plain", bytes: Buffer.from("note") });
  const onlyFiles = await t.call({ op: "send", sessionId: "local-history", uploadIds: [photo.id, note.id] });
  assert.equal(onlyFiles.ok, true, onlyFiles.error);

  const failed = await t.uploads.save({ name: "lost.txt", mime: "text/plain", bytes: Buffer.from("x") });
  const failedSend = await t.call({ op: "send", sessionId: "local-history", text: "fail me", uploadIds: [failed.id] });
  assert.equal(failedSend.ok, false);

  const read = await t.call({ op: "transcript", sessionId: "local-history" });
  assert.equal(read.ok, true, read.error);
  const owner = read.result.rows.filter((row) => row.role === "user");
  assert.deepEqual(owner[0].attachments, [{ id: zip.id, name: "site.zip", mime: "application/zip", size: 7, available: true }]);
  assert.equal(owner[0].text, "please replace what was made with this");
  assert.equal(owner[1].text, "", "a message with only files shows no words");
  assert.deepEqual(owner[1].attachments.map((a) => a.name), ["photo.png", "a-note.txt"], "the chips keep the order of the message");
  assert.ok(!read.result.rows.some((row) => (row.attachments ?? []).some((a) => a.id === failed.id)), "a failed send shows no file");
  assert.ok(!JSON.stringify(read.result.rows).includes("The owner attached"), "the model lines stay out of the rows");
  assert.equal(stored.find((row) => row.row_id === 43).text, FILES_ONLY_TEXT, "Hermes still keeps the text for the model");

  // A file that is gone keeps its name, without a link.
  fs.rmSync(t.uploads.get(photo.id).path);
  const later = await t.call({ op: "transcript", sessionId: "local-history" });
  assert.equal(later.result.rows.find((row) => row.row_id === 43).attachments[0].available, false);

  // An edit of the first message sends its file again, and the file moves to the new row.
  const edit = await t.call({ op: "edit", sessionId: "local-history", rowId: 41, text: "use this zip", uploadIds: [zip.id] });
  assert.equal(edit.ok, true, edit.error);
  const editSubmit = t.gw().calls.filter((c) => c.method === "prompt.submit").at(-1);
  assert.match(editSubmit.params.api_text, /site\.zip \(application\/zip, 7 bytes\)/);
  const newRow = stored.find((row) => row.role === "user").row_id;
  assert.equal(t.uploads.get(zip.id).rowId, newRow);
  const afterEdit = await t.call({ op: "transcript", sessionId: "local-history" });
  assert.deepEqual(afterEdit.result.rows.filter((row) => row.role === "user").map((row) => row.attachments?.map((a) => a.name)), [["site.zip"]]);

  // An upload from before this change (no claimedAt, sentAt, or rowId) is matched by time and then bound.
  const legacy = await t.uploads.save({ name: "old.zip", mime: "application/zip", bytes: Buffer.from("PK") });
  const legacyManifest = t.uploads.get(legacy.id);
  const legacyAt = Date.now() + 60_000;
  fs.writeFileSync(
    path.join(t.uploads.root, legacy.id, "upload.json"),
    JSON.stringify({ ...legacyManifest, sessionId: "local-history", createdAt: new Date(legacyAt).toISOString() }),
  );
  stored.push({ role: "user", row_id: 90, timestamp: legacyAt / 1000 + 2, text: "old message" });
  const legacyRead = await t.call({ op: "transcript", sessionId: "local-history" });
  assert.equal(legacyRead.result.rows.find((row) => row.row_id === 90).attachments[0].id, legacy.id);
  assert.equal(t.uploads.get(legacy.id).rowId, 90, "the time match is written into the manifest");

  // The file route serves only a file inside the folder of its upload.
  assert.equal(t.uploads.fileOf(zip.id).file, path.join(t.uploads.root, zip.id, "site.zip"));
  assert.equal(t.uploads.fileOf("../../etc/passwd"), null);
  const forged = t.uploads.get(legacy.id);
  fs.writeFileSync(path.join(t.uploads.root, legacy.id, "upload.json"), JSON.stringify({ ...forged, path: "/etc/hosts" }));
  assert.equal(t.uploads.fileOf(legacy.id), null, "a manifest path outside the upload folder is refused");
  console.log("test-jchat-relay: files on their owner rows, edit keeps them ok");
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
      step: `Delete the folder of ${sessionId}?`,
      detail: "Files in this step: Consulting (folder, 14 files)",
      effect: "delete",
      requestLabel: "a jChat chat",
      choices: ["once", "deny"],
      route,
      expiresInMs: 300_000,
      withToken: true,
    });
  const responder = (method) => (method === "session.resume" ? { execution_generation: 1, revision: 1, last_sequence: 0 } : {});
  let signedIn = false;
  const t = setup({ responder, indexIds: ["local-mine", "local-other"], prompts: store, ownerSignedIn: async () => signedIn });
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
  assert.equal(events[0].payload.step, "Delete the folder of local-mine?");
  assert.equal(events[0].payload.detail, "Files in this step: Consulting (folder, 14 files)");
  assert.equal(events[0].payload.effect, "delete");
  assert.deepEqual(events[0].payload.choices, ["once", "deny"]);
  assert.equal(events[0].payload.origin, undefined);
  assert.equal(events[0].payload.tokenHash, undefined);

  // Operation `prompt`: a prompt of another session, an SMS prompt, a bad choice are refused.
  for (const [frame, pattern] of [
    [{ promptId: other.id, choice: "once" }, /not in this chat/],
    [{ promptId: sms.id, choice: "once" }, /not in this chat/],
    [{ promptId: 999, choice: "once" }, /not in this chat/],
    [{ promptId: mine.id, choice: "always" }, /Pick one of the buttons/],
    [{ promptId: mine.id, choice: "session" }, /Pick one of the buttons/],
  ]) {
    const refused = await t.call({ op: "prompt", ...frame });
    assert.equal(refused.ok, false);
    assert.match(refused.error, pattern);
  }
  assert.equal((await store.get(other.id)).state, "open");
  assert.equal((await store.get(sms.id)).state, "open");

  // A click resolves by id, the event shows the end state, and a second click gets the end state.
  // A shell command on the box reaches the socket over localhost, without the desktop session of the owner.
  const shell = await t.call({ op: "prompt", promptId: mine.id, choice: "once" });
  assert.equal(shell.ok, false);
  assert.match(shell.error, /Sign in/);
  assert.equal((await store.get(mine.id)).state, "open");
  signedIn = true;
  const click = await t.call({ op: "prompt", promptId: mine.id, choice: "once" });
  assert.equal(click.ok, true);
  assert.equal(click.result.prompt.state, "approved");
  assert.equal(click.result.prompt.choice, "once");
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

// change jchat-fast-open 1.1, 1.2, 1.4: a chat opens with a resume that returns no messages and the newest
// page of its rows, older rows come a page at a time, and the log line of a read has no text of the chat.
{
  // A fake chat of 150 rows, oldest first. The fake gateway pages it as Hermes does: the newest rows first,
  // each page oldest first, and a cursor for the next older page until the first row is read.
  const all = Array.from({ length: 150 }, (_, i) => ({
    role: i % 2 === 0 ? "user" : "assistant",
    row_id: 1000 + i,
    timestamp: 1_700_000_000 + i * 60,
    text: `secret words of row ${i}`,
  }));
  const lines = [];
  const t = setup({
    indexIds: ["local-long"],
    log: (line) => lines.push(line),
    responder: (method, params) => {
      if (method === "session.resume") return { execution_generation: 3, revision: 9, running: true, last_sequence: 4 };
      if (method === "session.transcript") {
        if (params.cursor === "stale") return { rows: all.slice(-params.limit), next_cursor: `end:${150 - params.limit}`, reset: true };
        const end = params.cursor ? Number(params.cursor.split(":")[1]) : all.length;
        const start = Math.max(0, end - params.limit);
        return { session_id: params.session_id, rows: all.slice(start, end), next_cursor: start > 0 ? `end:${start}` : null, reset: !params.cursor };
      }
      return {};
    },
  });
  await t.session.start();
  const opened = await t.call({ op: "open", sessionId: "local-long" });
  assert.equal(opened.ok, true, opened.error);
  const calls = t.gw().calls;
  assert.deepEqual(calls.map((c) => c.method).sort(), ["session.resume", "session.transcript"], "open makes exactly these two calls");
  assert.deepEqual(calls.find((c) => c.method === "session.resume").params, { session_id: "local-long", omit_messages: true }, "the resume asks for no messages");
  assert.deepEqual(calls.find((c) => c.method === "session.transcript").params, { session_id: "local-long", order: "latest", limit: HISTORY_PAGE_ROWS });
  assert.equal(opened.result.running, true);
  assert.equal(opened.result.generation, 3);
  assert.equal(opened.result.messages, undefined, "open sends no second copy of the messages");
  assert.equal(opened.result.rows.length, HISTORY_PAGE_ROWS);
  assert.equal(opened.result.rows.at(-1).row_id, 1149, "the newest row is in the first page");
  assert.equal(opened.result.reset, false, "the first page is no reset");

  // Three pages give each row once, in order.
  const seen = [...opened.result.rows];
  let cursor = opened.result.nextCursor;
  let reads = 1;
  while (cursor) {
    const page = await t.call({ op: "transcript", sessionId: "local-long", cursor });
    assert.equal(page.ok, true, page.error);
    assert.equal(page.result.reset, false);
    seen.unshift(...page.result.rows);
    cursor = page.result.nextCursor;
    reads += 1;
  }
  assert.equal(reads, 3);
  assert.deepEqual(seen.map((row) => row.row_id), all.map((row) => row.row_id), "each row once, oldest first");

  // Hermes did not take the cursor: the page is the newest page again, and the relay says so.
  const stale = await t.call({ op: "transcript", sessionId: "local-long", cursor: "stale" });
  assert.equal(stale.result.reset, true);
  assert.equal(stale.result.rows.at(-1).row_id, 1149);
  const bad = await t.call({ op: "transcript", sessionId: "local-long", cursor: "x".repeat(2000) });
  assert.equal(bad.ok, false, "a cursor that is too long is refused");
  assert.equal((await t.call({ op: "transcript", sessionId: "local-long", cursor: 7 })).ok, false);

  // The log line of each read: the operation, the time, the rows, the size, and no text of a row.
  const openLine = lines.find((line) => /\bopen: \d+ ms, 60 rows, \d+ bytes$/.test(line));
  assert.ok(openLine, `a log line for open: ${lines.join(" | ")}`);
  assert.ok(lines.some((line) => /\btranscript: \d+ ms, 60 rows, \d+ bytes$/.test(line)));
  assert.ok(lines.every((line) => !line.includes("secret words")), "no text of a row in the log");
  console.log("test-jchat-relay: open reads the newest page, older pages by cursor, log without chat text ok");
}

// change jchat-fast-open 1.1: when the page read fails next to the resume, the relay reads the page once more.
{
  let reads = 0;
  const t = setup({
    indexIds: ["local-retry"],
    responder: (method) => {
      if (method === "session.resume") return { execution_generation: 0, revision: 1 };
      if (method === "session.transcript") {
        reads += 1;
        if (reads === 1) throw new Error("not mounted yet");
        return { rows: [{ role: "user", row_id: 1, timestamp: 1, text: "hi" }], next_cursor: null, reset: true };
      }
      return {};
    },
  });
  await t.session.start();
  const opened = await t.call({ op: "open", sessionId: "local-retry" });
  assert.equal(opened.ok, true, opened.error);
  assert.equal(reads, 2);
  assert.equal(opened.result.rows.length, 1);
  assert.equal(opened.result.nextCursor, null);
  console.log("test-jchat-relay: open reads the page again after one failure ok");
}

// change jchat-fast-open 1.3: an upload from before the row ids is matched by time. On a page that does not
// start at the first row of the chat, the match runs only when the page has a row from before the upload,
// so the file does not go to a later message while its own message is in an older page.
{
  const base = 1_700_000_000;
  const rowsOf = (from, count) =>
    Array.from({ length: count }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      row_id: from + i,
      timestamp: base + (from + i) * 30,
      text: `row ${from + i}`,
    }));
  const older = rowsOf(0, 4); // rows 0 to 3: the message of the upload is row 2, at base + 60
  const newer = rowsOf(4, 4); // rows 4 to 7: row 4 is an owner row 60 seconds after the upload
  const t = setup({
    indexIds: ["local-paged-files"],
    responder: (method, params) => {
      if (method === "session.resume") return { execution_generation: 0, revision: 1 };
      if (method === "session.transcript") {
        return params.cursor ? { rows: older.map((r) => ({ ...r })), next_cursor: null, reset: false } : { rows: newer.map((r) => ({ ...r })), next_cursor: "older", reset: true };
      }
      return {};
    },
  });
  await t.session.start();
  const sentAt = new Date((base + 60) * 1000);
  const old = await t.uploads.save({ name: "old.zip", mime: "application/zip", bytes: Buffer.from("PK\u0003\u0004old") }, new Date(sentAt.getTime() - 5_000));
  const prepared = t.uploads.prepareForMessage([old.id], "local-paged-files", sentAt);
  t.uploads.markSent(prepared.uploads, sentAt, null);
  assert.equal(t.uploads.get(old.id).rowId, undefined, "an upload from before the row ids");

  const newest = await t.call({ op: "open", sessionId: "local-paged-files" });
  assert.equal(newest.ok, true, newest.error);
  assert.ok(newest.result.rows.every((row) => !row.attachments), "no chip on the newer page");
  assert.equal(t.uploads.get(old.id).rowId, undefined, "and no row id written for a guess");
  const page = await t.call({ op: "transcript", sessionId: "local-paged-files", cursor: newest.result.nextCursor });
  assert.deepEqual(page.result.rows.filter((row) => row.attachments).map((row) => row.row_id), [2], "one chip, on the message of the upload");
  assert.equal(t.uploads.get(old.id).rowId, 2);
  // With the row id in the manifest, the newer page still shows no chip.
  const again = await t.call({ op: "transcript", sessionId: "local-paged-files" });
  assert.ok(again.result.rows.every((row) => !row.attachments));
  // A page that has a row from before the upload matches by time.
  const { byRow } = matchUploadsToRows([{ id: "u", name: "n", mime: "m", size: 1, path: "/x", createdAt: sentAt.toISOString(), sentAt: sentAt.toISOString() }], rowsOf(0, 6), false);
  assert.deepEqual([...byRow.keys()], [2]);
  console.log("test-jchat-relay: an old upload is matched only on the page of its message ok");
}

// change jchat-fast-open 4.1: the relay sends a keep-alive message to the window on a fixed interval, and
// stops when the connection closes.
{
  const t = setup({ pingMs: 10 });
  await t.session.start();
  await new Promise((resolve) => setTimeout(resolve, 55));
  const pings = () => t.sent.filter((m) => m.event === "relay.ping").length;
  assert.ok(pings() >= 3, `several keep-alive messages: ${pings()}`);
  assert.deepEqual(t.sent.find((m) => m.event === "relay.ping"), { event: "relay.ping" }, "the message has no content");
  t.session.close();
  const after = pings();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(pings(), after, "no message after the close");
  assert.equal(t.session.pingTimer._destroyed, true, "the timer is gone");
  assert.equal(RELAY_PING_MS, 15_000);
  console.log("test-jchat-relay: keep-alive messages until the close ok");
}

console.log("test-jchat-relay: all ok");
