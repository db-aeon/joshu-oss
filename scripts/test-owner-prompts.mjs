#!/usr/bin/env npx tsx
/**
 * Tests: the owner prompt store (change owner-prompt-store, tasks 2.1 to 2.5).
 *
 * - Store: each state change, one end only, expiry, two answers at the same time, events, wait,
 *   the expiry timer, and the cleanup of old ended owner prompts.
 * - Reply parser and matcher: numbers, short confirmations, one and two open owner prompts, late replies.
 * - Origin: the session key of each platform, jChat by the session index, unknown keys.
 * - Routes: open, deny at once for email, wait, cancel, and the reply route, which resolves only with
 *   the resolve token; no route resolves an owner prompt with the key alone.
 * - Start: open owner prompts whose producer is gone are cancelled.
 *
 * Usage: npx tsx scripts/test-owner-prompts.mjs
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";

const tmp = mkdtempSync(path.join(os.tmpdir(), "owner-prompts-"));
process.env.JOSHU_STATE_DIR = path.join(tmp, "state");

const { OwnerPromptStore, ownerPromptsFile, PRODUCER_GONE_MS, ENDED_RETENTION_MS, tokenMatches } = await import(
  "../src/ownerPrompts/store.ts"
);
const { parseOwnerReply, parseApprovalReply, matchReply, handleOwnerReply, LATE_REPLY_MS } = await import(
  "../src/ownerPrompts/reply.ts"
);
const { originChannel, parseSessionKey } = await import("../src/ownerPrompts/origin.ts");
const { ORIGIN_DELIVERY } = await import("../src/ownerPrompts/latency.ts");
const { ownerPromptMessage, timeLeft } = await import("../src/ownerPrompts/text.ts");
const { registerOwnerPromptRoutes } = await import("../src/ownerPrompts/routes.ts");

let fileCount = 0;
const newStore = (now = Date.now) => new OwnerPromptStore(path.join(tmp, `store-${++fileCount}`, "prompts.json"), now);
const guardInput = (overrides = {}) => ({
  kind: "action_guard",
  origin: { channel: "other" },
  step: "Send an email to guest@example.com",
  requestLabel: "an email send",
  choices: ["once", "deny"],
  route: "sms",
  expiresInMs: 30 * 60 * 1000,
  ...overrides,
});
const hermesInput = (overrides = {}) => ({
  kind: "hermes_approval",
  origin: { channel: "jchat", sessionKey: "agent:main:local:dm:s1", sessionId: "s1" },
  step: "Delete the folder Consulting?",
  detail: "Files in this step: Consulting (folder, 14 files)",
  effect: "delete",
  requestLabel: "a jChat chat",
  choices: ["once", "deny"],
  route: "card",
  expiresInMs: 300_000,
  withToken: true,
  ...overrides,
});

// --- 2.1 Store ---------------------------------------------------------------------------------

{
  const store = newStore();
  const events = [];
  store.on("change", (p) => events.push(`${p.id}:${p.state}`));
  const a = await store.open(guardInput());
  const b = await store.open(hermesInput());
  assert.equal(a.prompt.id, 1);
  assert.equal(b.prompt.id, 2, "ids count up");
  assert.equal(a.token, undefined, "no token unless asked");
  assert.ok(b.token && tokenMatches(b.prompt, b.token), "the token matches its owner prompt");
  assert.ok(!tokenMatches(a.prompt, b.token), "the token of one owner prompt does not match another");
  const fileText = readFileSync(store.file, "utf8");
  assert.ok(!fileText.includes(b.token), "the file has only the hash of the token");
  assert.deepEqual((await store.list((p) => p.state === "open")).map((p) => p.kind), ["action_guard", "hermes_approval"]);

  assert.deepEqual((await store.resolve(1, "session", "reply")).reason, "choice_not_allowed", "the action guard offers no session");
  const approved = await store.resolve(1, "once", "reply");
  assert.equal(approved.ok, true);
  assert.equal(approved.prompt.state, "approved");
  assert.equal(approved.prompt.endedBy, "reply");
  const again = await store.resolve(1, "deny", "card");
  assert.equal(again.ok, false);
  assert.equal(again.reason, "ended");
  assert.equal((await store.get(1)).state, "approved", "an ended owner prompt does not change again");

  // Two answers at the same time: one wins, the other gets "ended".
  const [x, y] = await Promise.all([store.resolve(2, "deny", "card"), store.resolve(2, "once", "reply")]);
  assert.equal([x, y].filter((r) => r.ok).length, 1);
  assert.equal((await store.get(2)).state, "denied");
  assert.equal((await store.resolve(99, "once", "reply")).reason, "not_found");
  assert.deepEqual(events, ["1:open", "2:open", "1:approved", "2:denied"]);
}

{
  // Expiry with a clock: an answer after the expiry finds the owner prompt expired.
  let now = Date.parse("2026-12-06T12:00:00Z");
  const store = newStore(() => now);
  await store.open(guardInput({ expiresInMs: 60_000 }));
  now += 61_000;
  const late = await store.resolve(1, "once", "reply");
  assert.equal(late.reason, "ended");
  assert.equal(late.prompt.state, "expired");
  assert.equal(late.prompt.endedBy, "expiry");

  // An owner prompt of Hermes whose producer stopped waiting is cancelled; a wait keeps it open.
  const kept = (await store.open(hermesInput({ expiresInMs: 600_000 }))).prompt;
  const gone = (await store.open(hermesInput({ expiresInMs: 600_000 }))).prompt;
  now += PRODUCER_GONE_MS - 1000;
  await store.touch(kept.id);
  now += 2000;
  await store.sweep();
  assert.equal((await store.get(kept.id)).state, "open");
  assert.equal((await store.get(gone.id)).state, "cancelled");
  assert.equal((await store.get(gone.id)).endedBy, "producer_gone");

  // Ended owner prompts are kept for 7 days.
  now += ENDED_RETENTION_MS + 1000;
  await store.sweep();
  const left = await store.list();
  assert.deepEqual(left.map((p) => [p.id, p.state]), [[kept.id, "expired"]], "old ended owner prompts are gone; the open one expires now and stays 7 days");
}

{
  // wait() returns when the owner prompt ends, and after maxMs when it does not.
  const store = newStore();
  const { prompt } = await store.open(guardInput());
  const started = Date.now();
  const timedOut = await store.wait(prompt.id, 50);
  assert.equal(timedOut.state, "open");
  assert.ok(Date.now() - started >= 45);
  const waiting = store.wait(prompt.id, 5000);
  setTimeout(() => void store.resolve(prompt.id, "deny", "reply"), 20);
  assert.equal((await waiting).state, "denied");
  assert.equal(await store.wait(424242, 10), null);
}

{
  // The timer of a started store expires an owner prompt at its expiry, with no other call.
  const store = newStore();
  await store.start();
  const { prompt } = await store.open(guardInput({ expiresInMs: 80 }));
  const ended = await store.wait(prompt.id, 2000);
  assert.equal(ended.state, "expired");
  store.stop();
}

// --- 2.2 Reply parser and matcher ----------------------------------------------------------------

assert.deepEqual(parseOwnerReply("YES"), { verb: "yes" });
assert.deepEqual(parseOwnerReply("yes 2"), { verb: "yes", id: 2 });
assert.deepEqual(parseOwnerReply("NO 12"), { verb: "no", id: 12 });
assert.deepEqual(parseOwnerReply("no #7."), { verb: "no", id: 7 });
assert.deepEqual(parseOwnerReply("ok"), { verb: "yes" });
assert.deepEqual(parseOwnerReply("yes please"), { verb: "yes" });
assert.deepEqual(parseOwnerReply("Yes, 3"), { verb: "yes", id: 3 });
assert.equal(parseOwnerReply("What is the step?"), null);
assert.equal(parseOwnerReply("Ok on Nevada. Before I blocked it, did you check the dates with Ana?"), null);
assert.equal(parseApprovalReply("y"), "approved", "the old parser keeps its answers");
assert.equal(parseApprovalReply("reject"), "denied");

{
  const now = Date.parse("2026-12-06T12:00:00Z");
  const p = (id, state, extra = {}) => ({ id, state, kind: "action_guard", step: `step ${id}`, choices: ["once", "deny"], ...extra });
  assert.deepEqual(matchReply({ verb: "yes" }, [p(2, "open")], now), { kind: "resolve", prompt: p(2, "open"), choice: "once" });
  assert.equal(matchReply({ verb: "yes" }, [p(2, "open"), p(3, "open")], now).kind, "ambiguous");
  assert.equal(matchReply({ verb: "no", id: 3 }, [p(2, "open"), p(3, "open")], now).prompt.id, 3);
  assert.equal(matchReply({ verb: "no", id: 3 }, [p(2, "open"), p(3, "open")], now).choice, "deny");
  assert.deepEqual(matchReply({ verb: "yes", id: 9 }, [p(2, "open")], now), { kind: "unknown_id", id: 9 });
  assert.equal(matchReply({ verb: "yes", id: 2 }, [p(2, "expired")], now).kind, "ended");
  const recent = p(4, "cancelled", { endedAt: new Date(now - 60_000).toISOString() });
  const old = p(5, "expired", { endedAt: new Date(now - LATE_REPLY_MS - 1).toISOString() });
  assert.equal(matchReply({ verb: "yes" }, [recent], now).kind, "ended", "a late bare yes gets the answer that the request ended");
  assert.equal(matchReply({ verb: "yes" }, [old], now).kind, "none", "an old ended request does not catch a bare yes");
}

{
  // handleOwnerReply: one open owner prompt, then two, then a question.
  const store = newStore();
  const sms = (p) => p.route === "sms";
  await store.open(guardInput());
  const one = await handleOwnerReply(store, "yes", sms);
  assert.equal(one.handled, true);
  assert.equal(one.prompt.state, "approved");
  await store.open(guardInput({ step: "Send an email to a@example.com" }));
  await store.open(guardInput({ step: "Send an email to b@example.com" }));
  const two = await handleOwnerReply(store, "yes", sms);
  assert.equal(two.handled, true);
  assert.match(two.replyText, /More than one request is open/);
  assert.match(two.replyText, /2: Send an email to a@example.com/);
  assert.match(two.replyText, /3: Send an email to b@example.com/);
  assert.equal((await store.list((p) => p.state === "open")).length, 2, "an ambiguous reply changes nothing");
  assert.equal((await handleOwnerReply(store, "What is the step?", sms)).handled, false, "a question goes to the companion");
  assert.equal((await handleOwnerReply(store, "NO 3", sms)).prompt.state, "denied");
  assert.match((await handleOwnerReply(store, "yes 3", sms)).replyText, /Request 3 was already denied/);
  assert.equal((await handleOwnerReply(store, "yes 2", sms)).prompt.state, "approved");
  // No request is open, and the last ones were answered: a bare yes is the answer to the next question
  // of the companion, so it goes to the companion.
  assert.equal((await handleOwnerReply(store, "yes", sms)).handled, false, "a bare yes after an answer goes to the companion");
  // A request that went to a jChat card and was denied there: "YES 4" by SMS gets the answer that it ended.
  const card = await store.open(guardInput({ route: "card" }));
  await store.resolve(card.prompt.id, "deny", "card");
  const twice = await handleOwnerReply(store, `YES ${card.prompt.id}`, sms);
  assert.equal(twice.replyText, `Request ${card.prompt.id} was already denied. Nothing changed.`);
  assert.equal((await store.get(card.prompt.id)).state, "denied");
  // An open request of another chat stays unknown in this chat.
  const other = await store.open(guardInput({ route: "card" }));
  assert.match((await handleOwnerReply(store, `YES ${other.prompt.id}`, sms)).replyText, /No open request/);
  assert.equal((await store.get(other.prompt.id)).state, "open");
}

// --- 2.3 Origin and latency class ---------------------------------------------------------------

{
  const jchatIds = new Set(["20261206_aa"]);
  const isJChat = (id) => jchatIds.has(id);
  const cases = [
    [{ sessionKey: "agent:main:local:dm:20261206_aa", sessionId: "20261206_aa" }, "jchat"],
    [{ sessionKey: "agent:main:local:dm:kanban_1", sessionId: "kanban_1" }, "other"],
    [{ sessionKey: "agent:main:joshu_sms:dm:+15550001111" }, "sms"],
    [{ sessionKey: "agent:main:slack:group:T1:C1:171.1" }, "slack"],
    [{ sessionKey: "agent:main:telegram:dm:12345" }, "telegram"],
    [{ sessionKey: "agent:main:joshu_email:dm:thread-1" }, "email"],
    [{ sessionKey: "agent:main:joshu_inbox:dm:owner" }, "other"],
    [{ sessionKey: "agent:main:api_server:dm:voice-pass:abc" }, "other"],
    [{ sessionKey: "garbage" }, "other"],
    [{}, "other"],
  ];
  for (const [input, expected] of cases) assert.equal(originChannel(input, isJChat), expected, JSON.stringify(input));
  assert.deepEqual(parseSessionKey("agent:main:slack:group:T1:C1"), { profile: "main", platform: "slack", chatType: "group", rest: ["T1", "C1"] });
  assert.equal(ORIGIN_DELIVERY.jchat.route, "card");
  assert.equal(ORIGIN_DELIVERY.sms.route, "sms");
  assert.equal(ORIGIN_DELIVERY.slack.route, "chat");
  assert.equal(ORIGIN_DELIVERY.email.route, "none");
  assert.equal(ORIGIN_DELIVERY.email.latencyClass, "async");
  assert.equal(ORIGIN_DELIVERY.other.route, "sms");
}

{
  // The text names the step, the request, the number, and the time left.
  const now = Date.parse("2026-12-06T12:00:00Z");
  const prompt = { id: 2, kind: "hermes_approval", step: "Delete the folder Consulting?", detail: "Files in this step: Consulting (folder, 14 files)", requestLabel: "your text messages", expiresAt: new Date(now + 300_000).toISOString() };
  const message = ownerPromptMessage(prompt, now);
  assert.match(message, /^Your companion asks for your OK \(from your text messages\):\nDelete the folder Consulting\?\nFiles in this step: Consulting \(folder, 14 files\)\n/);
  assert.match(message, /Reply YES 2 to allow it or NO 2 to deny it\. If you don't answer in 5 minutes, it won't run\./);
  assert.equal(timeLeft({ expiresAt: new Date(now + 30_000).toISOString() }, now), "30 seconds");
}

// --- 2.4 Routes ---------------------------------------------------------------------------------

{
  const store = newStore();
  const described = [];
  const app = express();
  const router = express.Router();
  registerOwnerPromptRoutes(router, {
    apiKey: "gateway-key",
    store,
    isJChatSession: (id) => id === "jchat-1",
    waitStepMs: 300,
    describe: async (command, reason) => {
      described.push([command, reason]);
      return command.startsWith("rm ") ? { step: "Delete the folder Consulting?", detail: "Files in this step: Consulting (folder, 14 files)", effect: "delete" } : null;
    },
  });
  app.use(router);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (method, route, body, headers = {}) =>
    fetch(`${base}${route}`, {
      method,
      headers: { authorization: "Bearer gateway-key", "content-type": "application/json", ...headers },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }).then(async (r) => ({ status: r.status, body: await r.json() }));
  try {
    const noKey = await fetch(`${base}/api/owner-prompts`, { method: "POST" });
    assert.equal(noKey.status, 403, "the routes need the key");

    const opened = await call("POST", "/api/owner-prompts", {
      kind: "hermes_approval",
      session_key: "agent:main:local:dm:jchat-1",
      session_id: "jchat-1",
      command: "rm -rf Consulting",
      description: "recursive delete",
      choices: ["once", "session", "always", "deny"],
      timeout_seconds: 300,
    });
    assert.equal(opened.status, 200);
    assert.equal(opened.body.channel, "jchat");
    assert.equal(opened.body.route, "card");
    assert.ok(opened.body.token);
    assert.match(opened.body.text, /YES 1/);
    const stored = await store.get(opened.body.id);
    assert.deepEqual(stored.choices, ["once", "deny"], "an approval covers one run, so session and always are no choices");
    assert.deepEqual([stored.step, stored.detail, stored.effect], ["Delete the folder Consulting?", "Files in this step: Consulting (folder, 14 files)", "delete"]);
    assert.deepEqual(described, [["rm -rf Consulting", "recursive delete"]]);
    assert.equal(opened.body.text.includes("rm -rf"), false, "no code in the text for the owner");

    // A step with nothing for the owner to judge: the box denies it and asks nobody.
    const technical = await call("POST", "/api/owner-prompts", {
      kind: "hermes_approval",
      session_key: "agent:main:local:dm:jchat-1",
      session_id: "jchat-1",
      command: 'python -c "import docx"',
      description: "script execution via -e/-c flag",
    });
    assert.deepEqual(technical.body, { ok: true, deny_now: true, channel: "jchat" });
    assert.equal((await store.list()).length, 1, "a technical step opens no owner prompt");

    const email = await call("POST", "/api/owner-prompts", {
      kind: "hermes_approval",
      session_key: "agent:main:joshu_email:dm:thread-1",
      command: "python -c 1",
    });
    assert.deepEqual(email.body, { ok: true, deny_now: true, channel: "email" });
    assert.equal((await store.list()).length, 1, "an email origin opens no owner prompt");
    assert.equal(described.length, 2, "an email origin asks no model");

    const badKind = await call("POST", "/api/owner-prompts", { kind: "action_guard" });
    assert.equal(badKind.status, 400, "the action guard opens owner prompts in process only");

    // wait: needs the token, and answers within the wait step.
    assert.equal((await call("GET", `/api/owner-prompts/${opened.body.id}/wait`)).status, 404);
    const started = Date.now();
    const waited = await call("GET", `/api/owner-prompts/${opened.body.id}/wait`, null, { "x-owner-prompt-token": opened.body.token });
    assert.equal(waited.body.state, "open");
    assert.ok(Date.now() - started < 2000);

    // The companion has the key but no token: no route resolves the owner prompt.
    const slackPrompt = await call("POST", "/api/owner-prompts", {
      kind: "hermes_approval",
      session_key: "agent:main:slack:group:T1:C1:171.1",
      chat_id: "C1",
      thread_id: "171.1",
      command: "rm -rf /tmp/x",
      description: "recursive delete",
    });
    assert.equal(slackPrompt.body.route, "chat");
    const keyOnly = await call("POST", "/api/owner-prompts/reply", { text: `yes ${slackPrompt.body.id}` });
    assert.deepEqual(keyOnly.body, { ok: true, handled: false });
    const wrongToken = await call("POST", "/api/owner-prompts/reply", { text: `yes ${slackPrompt.body.id}`, tokens: [opened.body.token] });
    assert.equal(wrongToken.body.handled, true);
    assert.match(wrongToken.body.reply_text, /No open request/, "a card owner prompt is not a chat owner prompt");
    assert.equal((await store.get(slackPrompt.body.id)).state, "open");
    for (const route of [`/api/owner-prompts/${slackPrompt.body.id}/cancel`, `/api/owner-prompts/${slackPrompt.body.id}/wait`]) {
      const r = await call(route.endsWith("cancel") ? "POST" : "GET", route, route.endsWith("cancel") ? { reason: "producer_stopped" } : null);
      assert.equal(r.status, 404, `${route} needs the token`);
    }

    // The plugin, with the token: a question is not handled; "yes" approves once.
    const question = await call("POST", "/api/owner-prompts/reply", { text: "what does it delete?", tokens: [slackPrompt.body.token] });
    assert.equal(question.body.handled, false);
    const yes = await call("POST", "/api/owner-prompts/reply", { text: "yes", tokens: [slackPrompt.body.token] });
    assert.equal(yes.body.handled, true);
    assert.equal(yes.body.prompt.state, "approved");
    assert.equal(yes.body.prompt.choice, "once");
    assert.match(yes.body.reply_text, /approved/);

    // cancel: only with reason producer_stopped.
    const tokenHeader = { "x-owner-prompt-token": opened.body.token };
    assert.equal((await call("POST", `/api/owner-prompts/${opened.body.id}/cancel`, { reason: "owner_said_so" }, tokenHeader)).status, 400);
    const cancelled = await call("POST", `/api/owner-prompts/${opened.body.id}/cancel`, { reason: "producer_stopped" }, tokenHeader);
    assert.equal(cancelled.body.state, "cancelled");
    const after = await call("GET", `/api/owner-prompts/${opened.body.id}/wait`, null, tokenHeader);
    assert.equal(after.body.state, "cancelled", "wait answers at once for an ended owner prompt");

    // A request through a proxy is refused even with the key.
    const proxied = await call("POST", "/api/owner-prompts/reply", { text: "yes" }, { "x-forwarded-for": "203.0.113.9" });
    assert.equal(proxied.status, 403);
  } finally {
    server.close();
  }
}

// --- 2.5 Start: owner prompts whose producer is gone ----------------------------------------------

{
  let now = Date.parse("2026-12-06T12:00:00Z");
  const file = path.join(tmp, "restart", "prompts.json");
  const before = new OwnerPromptStore(file, () => now);
  await before.open(guardInput());
  await before.open(hermesInput({ expiresInMs: 600_000 }));
  now += PRODUCER_GONE_MS + 1000;
  const after = new OwnerPromptStore(file, () => now);
  const cancelled = await after.start();
  after.stop();
  assert.deepEqual(
    cancelled.map((p) => [p.kind, p.state, p.endedBy]).sort(),
    [["action_guard", "cancelled", "producer_gone"], ["hermes_approval", "cancelled", "producer_gone"]],
  );
  const late = await handleOwnerReply(after, "yes", (p) => p.route === "sms", now);
  assert.equal(late.handled, true);
  assert.match(late.replyText, /Request 1 ended before you answered/);
}

{
  // The default file is in the Joshu state folder.
  assert.equal(ownerPromptsFile("/srv/project"), path.join(tmp, "state", "owner-prompts", "prompts.json"));
}

console.log("test-owner-prompts: ok");
