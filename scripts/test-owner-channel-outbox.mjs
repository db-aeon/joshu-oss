#!/usr/bin/env npx tsx
/**
 * Unit tests of the owner outbox of change owner-projects (tasks 6.2 to 6.5, 5.1, and the SMS,
 * jChat, and outbox writers of 5.3): the route order of design decision 6, the dispatcher with the
 * SMS receipt and the second channel, `hermes send` for Slack and Telegram, the jChat route, the
 * platform-send route, the joshu_sms hand-off of the Twilio webhook, and the owner message record
 * writers. Offline: fakes for Twilio, Hermes, and the Kanban task state; local HTTP only.
 *
 * Usage: npx tsx scripts/test-owner-channel-outbox.mjs
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "owner-channel-outbox-"));
process.env.JOSHU_OWNER_PROJECTS_STATE_DIR = path.join(temp, "owner-projects");
process.env.JOSHU_STATE_DIR = path.join(temp, "state");
process.env.AROZ_DATA = path.join(temp, "aroz");
process.env.JOSHU_AROZ_USER = "owner";

const { OwnerOutbox } = await import("../src/ownerChannel/outbox/outbox.ts");
const { OwnerProjectsOutboxStore } = await import("../src/ownerChannel/outbox/store.ts");
const { planTaskDelivery } = await import("../src/ownerChannel/outbox/taskPolicy.ts");
const { TaskOutboxDispatcher } = await import("../src/ownerChannel/outbox/taskDispatcher.ts");
const { hermesSendArgs, hermesSendBody, hermesSendMessage } = await import("../src/ownerChannel/outbox/hermesSend.ts");
const outboxIndex = await import("../src/ownerChannel/outbox/index.ts");
const { handlePlatformSend, inboxMessageKind, inboxMessageText } = await import("../src/ownerChannel/outbox/routes.ts");
const { forwardOwnerSms, flushOwnerSmsPending, SMS_LISTENER_DOWN_TEXT } = await import("../src/ownerChannel/outbox/smsPlatform.ts");
const { recordJchatTurn, recordOwnerSmsIn, recordOwnerMessage } = await import("../src/ownerChannel/outbox/recordWriters.ts");
const { OwnerMessageRecord } = await import("../src/ownerChannel/messageRecord.ts");
const gateway = await import("../src/twilioSmsGateway.ts");
const { deliver } = await import("../src/research/recurring/delivery.ts");
const { smsModelReplyPlaintext } = await import("../src/smsModelReplyPlaintext.ts");

const MIN = 60_000;
const NOW = Date.parse("2026-11-29T15:00:00Z");
const iso = (ms) => new Date(ms).toISOString();
const msg = (minutesAgo, channel, extra = {}) => ({
  at: iso(NOW - minutesAgo * MIN),
  channel,
  chat: "",
  thread: "",
  direction: "in",
  text: "hi",
  project: "",
  taskId: "",
  delivered: null,
  outboxItemId: "",
  ...extra,
});
const allCaps = { sms: true, email: true, slack: true, telegram: true, callback: true };

function item(task = {}, extra = {}) {
  return {
    id: "item-1",
    ownerKey: "owner",
    kind: "completed",
    title: "Chicago flight",
    text: "Booked the 11:25 flight.",
    contentKey: "k",
    origin: { channel: "jchat", sessionKey: "x" },
    createdAt: iso(NOW - MIN),
    updatedAt: iso(NOW - MIN),
    state: "ready",
    attempts: [],
    task: { kind: "result", taskId: "t1", project: "travel", origin: null, ...task },
    ...extra,
  };
}

function plan(input) {
  return planTaskDelivery({
    now: NOW,
    liveCallSid: null,
    namedChannel: null,
    channelOrder: ["sms", "email", "slack", "telegram"],
    callWindowOpen: true,
    capabilities: allCaps,
    messages: [],
    ...input,
  });
}

// ---- change owner-direct-channels: requirement "The owner outbox sends a task item on a direct channel"
{
  // Owner asked on a call for a text: the named channel wins over the callback of the origin.
  const p = plan({ item: item({ kind: "question", origin: { channel: "voice", chatId: "CA1" } }), namedChannel: "sms" });
  assert.equal(p.type, "text");
  assert.equal(p.route, "sms");
  assert.equal(p.reason, "named_channel");
  console.log("ok scenario: owner asked on a call for a text");
}
{
  // Owner asked on a call and hung up: a callback, with no yes.
  const p = plan({ item: item({ origin: { channel: "voice", chatId: "CA1" } }) });
  assert.deepEqual(p, { type: "callback", reason: "origin_call" });
  // Outside the call window: the next channel of the order (scenario "Result at night").
  const night = plan({ item: item({ origin: { channel: "voice", chatId: "CA1" } }), callWindowOpen: false });
  assert.equal(night.route, "sms");
  assert.equal(night.reason, "channel_order");
  // While the call is live, the call offers it.
  assert.equal(plan({ item: item({ origin: { channel: "voice" } }), liveCallSid: "CA1" }).type, "voice_live");
  // The call offered it, and the owner hung up before hearing it: a callback after the call.
  const offeredOnCall = item({ origin: { channel: "voice" } }, { attempts: [{ at: iso(NOW - MIN), route: "voice", outcome: "not_heard", providerId: "CA1" }] });
  assert.deepEqual(plan({ item: offeredOnCall }), { type: "callback", reason: "origin_call" });
  console.log("ok scenario: owner asked on a call and hung up");
}
{
  // Owner wrote in jChat last; the task came from a text: SMS, not jChat.
  const messages = [msg(60, "sms", { chat: "+15550001111" }), msg(1, "jchat", { chat: "hermes-chat-1" })];
  const p = plan({ item: item({ origin: { channel: "sms", chatId: "+15550001111" } }), messages });
  assert.equal(p.route, "sms");
  assert.equal(p.reason, "origin_channel");
  console.log("ok scenario: owner wrote in jChat last");
}
{
  // Task from jChat: the result comes in jChat.
  assert.deepEqual(plan({ item: item({ origin: { channel: "jchat", chatId: "hermes-chat-1" } }) }), { type: "jchat", reason: "origin_jchat" });
  assert.deepEqual(plan({ item: item({ origin: { channel: "jchat_voice" } }) }), { type: "jchat", reason: "origin_jchat" });
  console.log("ok scenario: task from jChat");
}
{
  // Task from a Slack channel: not a direct channel, so the channel order decides.
  const messages = [msg(60, "slack", { chat: "C900", thread: "171.5" })];
  const p = plan({ item: item({ origin: { channel: "slack", chatId: "C900", threadId: "171.5" } }), messages });
  assert.equal(p.route, "sms");
  assert.equal(p.reason, "channel_order");
  // A Slack direct message is a direct channel: the reply goes there.
  const dm = plan({ item: item({ origin: { channel: "slack", chatId: "D123" } }), messages });
  assert.equal(dm.route, "slack");
  assert.equal(dm.address.replyAddress, "D123");
  console.log("ok scenario: task from a Slack channel");
}
{
  // Owner is on a call: the call offers the result of a task from a text.
  const p = plan({ item: item({ origin: { channel: "sms" } }), liveCallSid: "CA7" });
  assert.equal(p.type, "voice_live");
  console.log("ok scenario: owner is on a call");
}
{
  // Change owner-email-companion-turn: a task that the owner asked for by email answers in that thread.
  const fromEmail = plan({ item: item({ origin: { channel: "email", threadId: "t-laptops", messageId: "m-laptops" } }) });
  assert.equal(fromEmail.route, "email");
  assert.equal(fromEmail.address.threadId, "t-laptops", "a reply in the thread of the request");
  assert.equal(fromEmail.address.messageId, "m-laptops");
  // A task from a text when SMS is not set up: a new email from the channel order.
  const fromText = plan({ item: item({ origin: { channel: "sms", chatId: "+15550001111" } }), capabilities: { ...allCaps, sms: false } });
  assert.equal(fromText.route, "email");
  assert.equal(fromText.address.threadId, undefined, "a new email");
  assert.equal(fromText.address.messageId, undefined);
  console.log("ok scenario: an email about a task asked for by email is a reply in that thread");
}
{
  // No mobile, the email send fails twice, no Slack or Telegram direct message: the item waits in jChat.
  const caps = { ...allCaps, sms: false };
  const failed = item({}, { attempts: [{ at: iso(NOW - 2 * MIN), route: "email", outcome: "failed" }, { at: iso(NOW - MIN), route: "email", outcome: "failed" }] });
  assert.deepEqual(plan({ item: failed, capabilities: caps }), { type: "jchat", reason: "no_route" });
  // The owner adds a mobile while the item waits: the next pass texts it.
  assert.equal(plan({ item: failed, capabilities: allCaps }).route, "sms", "a waiting item goes out when a direct channel becomes usable");
  console.log("ok scenario: no mobile and no chat connection");
}
{
  // A channel that does not reach the owner hands the item to the next channel of the order.
  const missed = item({ origin: { channel: "voice" } }, { attempts: [{ at: iso(NOW - MIN), route: "voice", outcome: "failed", detail: "callback item gone" }] });
  assert.equal(plan({ item: missed }).route, "sms", "missed callback: next channel");
  const sms = item({}, { attempts: [{ at: iso(NOW - MIN), route: "sms", outcome: "undelivered" }] });
  assert.equal(plan({ item: sms }).route, "email", "undelivered SMS: next channel");
  const bounced = item({ origin: { channel: "email" } }, { attempts: [{ at: iso(NOW - MIN), route: "email", outcome: "undelivered" }] });
  assert.equal(plan({ item: bounced, channelOrder: ["email", "sms"] }).route, "sms", "bounced email: next channel");
  // Telegram fails twice: the next channel of the order, with the direct message unknown for Slack.
  const tg = item({ origin: { channel: "telegram", chatId: "42" } }, { attempts: [
    { at: iso(NOW - 2 * MIN), route: "telegram", outcome: "failed" },
    { at: iso(NOW - MIN), route: "telegram", outcome: "failed" },
  ] });
  assert.equal(plan({ item: tg }).route, "sms", "Telegram fails twice: SMS");
  const tgOnce = item({ origin: { channel: "telegram", chatId: "42" } }, { attempts: [{ at: iso(NOW - MIN), route: "telegram", outcome: "failed" }] });
  assert.equal(plan({ item: tgOnce }).route, "telegram", "one failed Telegram send: Telegram again");
  console.log("ok scenario: a channel that does not reach the owner hands the item to the next channel");
}
{
  // The channel order: Slack first needs a known direct message, else it is skipped.
  const order = ["slack", "email", "sms"];
  assert.equal(plan({ item: item(), channelOrder: order }).route, "email", "no Slack direct message known: skipped");
  const withDm = plan({ item: item(), channelOrder: order, messages: [msg(600, "slack", { chat: "D55" })] });
  assert.equal(withDm.route, "slack");
  assert.equal(withDm.address.replyAddress, "D55");
  // A call in the order is a callback.
  assert.equal(plan({ item: item(), channelOrder: ["call", "sms"] }).type, "callback");
  // preferChannel of the item is a named channel too.
  assert.equal(plan({ item: item({ preferChannel: "email" }) }).route, "email");
  console.log("ok channel order: direct message, call, item preference");
}

// ---- dispatcher: SMS receipt, record, second channel, deleted task
function fakeRecord() {
  const lines = [];
  return {
    lines,
    messages: [],
    async append(input) {
      lines.push({ ...input });
      return input;
    },
    async markDelivered(id, delivered) {
      for (const line of lines) if (line.outboxItemId === id) line.delivered = delivered;
    },
    async recent() {
      return this.messages;
    },
  };
}
function fakeSenders(statuses = {}) {
  const sent = [];
  return {
    sent,
    capabilities: () => allCaps,
    async sendText(route, address, text) {
      sent.push({ route, address, text });
      if (route === "sms") return { ok: true, pendingIds: ["SM1"] };
      if (route === "email" && statuses.emailFails) return { ok: false, error: "nylas 503" };
      return { ok: true, providerId: `${route}-1` };
    },
    async smsStatus() {
      return { status: statuses.sms ?? "delivered" };
    },
  };
}
function runtimeFor(name, deps) {
  const store = new OwnerProjectsOutboxStore(path.join(temp, `${name}.json`));
  const outbox = new OwnerOutbox(store);
  const dispatcher = new TaskOutboxDispatcher(outbox, {
    taskState: async () => ({ deleted: false, namedChannel: null }),
    liveCall: async () => null,
    channelOrder: () => ["sms", "email", "slack", "telegram"],
    ...deps,
  });
  return { outbox, dispatcher, store };
}
const forceDue = async (store, id) =>
  store.transaction((state) => {
    const it = state.outbox.find((x) => x.id === id);
    if (it?.smsPending) it.smsPending.checkAt = iso(Date.now() - 1000);
    if (it?.smsPending) it.smsPending.sentAt = iso(Date.now() - 11 * MIN);
    if (it) it.retryAt = undefined;
    return { result: undefined, changed: true };
  });

{
  const record = fakeRecord();
  record.messages = [msg(0, "sms", { chat: "+15550001111", at: iso(Date.now() - 2 * MIN) })];
  const senders = fakeSenders({ sms: "delivered" });
  const { outbox, dispatcher, store } = runtimeFor("receipt", { senders, record });
  const { item: queued } = await outbox.addForTask({ kind: "result", title: "Flight", text: "Booked.", taskId: "t1", project: "travel" });
  await dispatcher.dispatch();
  assert.equal(senders.sent[0].route, "sms");
  assert.equal((await outbox.get(queued.id)).state, "ready", "an SMS is not heard before its receipt");
  assert.equal(record.lines[0].delivered, undefined, "record line waits for the receipt");
  await forceDue(store, queued.id);
  await dispatcher.dispatch();
  assert.equal((await outbox.get(queued.id)).state, "heard");
  assert.equal(record.lines[0].delivered, true, "receipt marks the record line delivered");
  assert.equal(record.lines[0].outboxItemId, queued.id);
  assert.equal(record.lines[0].taskId, "t1");
  assert.equal(record.lines[0].project, "travel");
  console.log("ok dispatcher: SMS receipt and record");
}
{
  const record = fakeRecord();
  record.messages = [msg(0, "sms", { at: iso(Date.now() - 2 * MIN) })];
  const senders = fakeSenders({ sms: "undelivered" });
  const { outbox, dispatcher, store } = runtimeFor("second", { senders, record });
  const { item: queued } = await outbox.addForTask({ kind: "question", title: "Hotel", text: "Which hotel?", taskId: "t2" });
  await dispatcher.dispatch();
  await forceDue(store, queued.id);
  await dispatcher.dispatch();
  assert.equal(record.lines[0].delivered, false, "undelivered question is not delivered in the record");
  assert.equal((await outbox.get(queued.id)).task.jchatVisible, true, "jChat shows it while it waits to retry");
  await forceDue(store, queued.id);
  await dispatcher.dispatch();
  assert.deepEqual(senders.sent.map((s) => s.route), ["sms", "email"], "second channel after an undelivered SMS");
  assert.equal((await outbox.get(queued.id)).state, "heard");
  assert.equal(record.lines[1].delivered, true);
  assert.equal(record.lines[0].delivered, false, "the SMS line stays not delivered");
  console.log("ok dispatcher: second channel after an undelivered SMS");
}
{
  const record = fakeRecord();
  const senders = fakeSenders();
  const { outbox, dispatcher } = runtimeFor("deleted", { senders, record, taskState: async () => ({ deleted: true, namedChannel: null }) });
  const { item: queued } = await outbox.addForTask({ kind: "result", title: "Gone", text: "Done.", taskId: "t3" });
  await dispatcher.dispatch();
  assert.equal((await outbox.get(queued.id)).state, "cancelled", "item of a deleted task is dropped");
  assert.equal(senders.sent.length, 0);
  console.log("ok dispatcher: deleted task gets nothing more");
}
{
  // Change owner-direct-channels, scenario "Email bounces": the email attempt becomes undelivered,
  // the item opens again, and the next pass takes the next channel of the order.
  const { isDeliveryStatusNotice, bounceNamesOwner, recordOwnerEmailBounce } = await import("../src/ownerChannel/outbox/emailBounce.ts");
  assert.equal(isDeliveryStatusNotice({ from: "Mail Delivery Subsystem <mailer-daemon@googlemail.com>", subject: "Delivery Status Notification (Failure)" }), true);
  assert.equal(isDeliveryStatusNotice({ from: "postmaster@outlook.com", subject: "Undeliverable: Hotels" }), true);
  assert.equal(isDeliveryStatusNotice({ from: "sam@example.test", subject: "Hotel options" }), false);
  assert.equal(bounceNamesOwner("The email to owner@example.test could not be delivered.", ["Owner@Example.test"]), true);
  assert.equal(bounceNamesOwner("The email to other@example.test could not be delivered.", ["owner@example.test"]), false);

  const record = fakeRecord();
  const senders = fakeSenders();
  const { outbox, dispatcher } = runtimeFor("bounce", { senders, record, channelOrder: () => ["email", "sms"] });
  const { item: queued } = await outbox.addForTask({ kind: "result", title: "Hotels", text: "Three hotels.", taskId: "t-bounce" });
  await dispatcher.dispatch();
  assert.equal(senders.sent[0].route, "email");
  assert.equal((await outbox.get(queued.id)).state, "heard");
  // A notice about somebody else, or one with no owner address, changes nothing.
  assert.equal(await recordOwnerEmailBounce(outbox, { body: "to other@example.test failed", receivedAt: Date.now(), ownerEmails: ["owner@example.test"] }), null);
  // The notice names the owner and quotes no message id: the newest email of the last 24 hours.
  const reopened = await recordOwnerEmailBounce(outbox, { body: "Address not found: owner@example.test", receivedAt: Date.now() + 1000, ownerEmails: ["owner@example.test"] });
  assert.equal(reopened, queued.id);
  const after = await outbox.get(queued.id);
  assert.equal(after.state, "ready");
  assert.equal(after.attempts.find((a) => a.route === "email").outcome, "undelivered");
  await dispatcher.dispatch();
  assert.deepEqual(senders.sent.map((s) => s.route), ["email", "sms"], "the bounced item goes out by SMS");
  // A notice older than the email does not match it.
  assert.equal(await recordOwnerEmailBounce(outbox, { body: "owner@example.test", receivedAt: Date.now() - 60 * MIN, ownerEmails: ["owner@example.test"] }), null);
  console.log("ok scenario: email bounces");
}
{
  // A task from a phone call: the item goes to one callback of the realtime-goal outbox and mirrors its state.
  const record = fakeRecord();
  record.messages = [msg(0, "sms", { at: iso(Date.now() - 60 * MIN) })];
  let brokerState = "open";
  const handed = [];
  const { outbox, dispatcher } = runtimeFor("callback", {
    senders: fakeSenders(),
    record,
    handoffCallback: async (it) => {
      handed.push(it.id);
      return { ok: true, brokerItemId: "b1" };
    },
    handoffState: async () => brokerState,
  });
  const { item: queued } = await outbox.addForTask({ kind: "result", title: "Report", text: "Here it is.", taskId: "t4", origin: { channel: "voice" } });
  await dispatcher.dispatch();
  assert.deepEqual(handed, [queued.id]);
  await dispatcher.dispatch();
  assert.equal(handed.length, 1, "one callback");
  brokerState = "heard";
  await dispatcher.dispatch();
  assert.equal((await outbox.get(queued.id)).state, "heard");
  assert.equal(record.lines.at(-1).channel, "voice");
  console.log("ok dispatcher: callback for a task from a phone call");
}
{
  // Live call: the call offers every open item; heard on the call goes to the record; an ended call re-routes.
  const record = fakeRecord();
  const { outbox, dispatcher } = runtimeFor("live", { senders: fakeSenders(), record, liveCall: async () => "CA9" });
  const { item: queued } = await outbox.addForTask({ kind: "result", title: "Report", text: "Ready.", taskId: "t5" });
  await dispatcher.dispatch();
  assert.equal(dispatcher.lastPlan.get(queued.id).type, "voice_live");
  const offered = await outbox.pendingForCall("CA9", { anyRoute: true });
  assert.deepEqual(offered.map((x) => x.id), [queued.id]);
  await outbox.markOffered([queued.id], "CA9");
  await outbox.endActiveCall("CA9");
  assert.equal((await outbox.get(queued.id)).attempts.at(-1).outcome, "not_heard");
  await outbox.markOffered([queued.id], "CA10");
  assert.deepEqual(await dispatcher.markHeardOnCall([queued.id], "transcript_coverage", "CA10"), [queued.id]);
  assert.equal(record.lines.at(-1).channel, "voice");
  assert.equal(record.lines.at(-1).delivered, true);
  console.log("ok live call: offered, ended, heard");
}

// ---- 6.3: hermes send command line with a fake spawn
{
  const calls = [];
  const fakeSpawn = (command, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    let body = "";
    child.stdin.on("data", (c) => (body += c));
    child.stdin.on("end", () => {
      calls.push({ command, args, env: options.env, body });
      child.stdout.end(JSON.stringify({ success: true, message_id: "777" }));
      setImmediate(() => child.emit("close", 0));
    });
    child.kill = () => true;
    return child;
  };
  assert.deepEqual(hermesSendArgs({ platform: "telegram", chatId: "42" }), ["send", "--to", "telegram:42", "--json", "--file", "-"]);
  assert.deepEqual(hermesSendArgs({ platform: "slack", chatId: "C9", threadId: "171.5" }).slice(0, 3), ["send", "--to", "slack:C9:171.5"]);
  assert.equal(hermesSendBody("Done.", [{ path: "/tmp/r.pdf", filename: "r.pdf" }]), "Done.\nMEDIA:/tmp/r.pdf");
  const ok = await hermesSendMessage(
    { platform: "telegram", chatId: "42", text: "Result: booked." },
    { spawn: fakeSpawn, hermesBin: "/opt/hermes/bin/hermes", hermesHome: "/root/.hermes" },
  );
  assert.deepEqual(ok, { ok: true, providerId: "777" });
  assert.equal(calls[0].command, "/opt/hermes/bin/hermes");
  assert.deepEqual(calls[0].args, ["send", "--to", "telegram:42", "--json", "--file", "-"]);
  assert.equal(calls[0].env.HERMES_HOME, "/root/.hermes");
  assert.equal(calls[0].body, "Result: booked.");
  assert.ok(!JSON.stringify(calls[0].args).includes("TOKEN"), "no bot token on the command line");
  const failSpawn = (command, args) => {
    const child = fakeSpawn(command, args, { env: {} });
    child.stdin.removeAllListeners("end");
    child.stdin.on("end", () => {
      child.stdout.end(JSON.stringify({ error: "No live adapter for platform 'telegram'" }));
      setImmediate(() => child.emit("close", 1));
    });
    return child;
  };
  const failed = await hermesSendMessage({ platform: "telegram", chatId: "42", text: "x" }, { spawn: failSpawn });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /No live adapter/);
  console.log("ok hermes send: command line, result, failure");
}

// ---- enqueueOwnerMessage, the jChat route (6.5), and platform-send
{
  const record = new OwnerMessageRecord(path.join(temp, "jchat-record.jsonl"));
  const deleted = new Set(["gone"]);
  const rt = runtimeFor("index", {
    // No route is usable: the item waits in jChat.
    senders: { ...fakeSenders(), capabilities: () => ({ sms: false, email: false, slack: false, telegram: false, callback: false }) },
    record,
    taskState: async (id) => ({ deleted: deleted.has(id), namedChannel: null }),
  });
  outboxIndex.setOwnerProjectsOutboxForTests({ outbox: rt.outbox, dispatcher: rt.dispatcher }, temp);
  const queued = await outboxIndex.enqueueOwnerMessage(temp, { kind: "result", title: "Hotel", text: "Booked the Hilton.", taskId: "t6", project: "travel" });
  assert.equal(queued.ok, true);
  assert.ok(queued.itemId);
  assert.equal((await outboxIndex.enqueueOwnerMessage(temp, { kind: "result", title: "x", text: "y", taskId: "gone" })).ok, false, "deleted task");
  await rt.dispatcher.dispatch();
  const { events } = await outboxIndex.jchatOutboxEvents(temp);
  assert.deepEqual(events.map((e) => [e.id, e.text]), [[queued.itemId, "Booked the Hilton."]]);
  assert.equal((await rt.outbox.get(queued.itemId)).state, "ready", "not heard before jChat shows it");
  assert.equal(await outboxIndex.markJchatOutboxItemSeen(temp, queued.itemId, "hermes-chat-7"), true);
  assert.equal((await rt.outbox.get(queued.itemId)).state, "heard");
  assert.deepEqual(await outboxIndex.jchatOutboxEvents(temp), { events: [], openQuestions: [] });
  const lines = await record.recent();
  assert.equal(lines.at(-1).channel, "jchat");
  assert.equal(lines.at(-1).delivered, true);
  assert.equal(lines.at(-1).outboxItemId, queued.itemId);
  console.log("ok jChat: open item shown on the next open, then heard");

  // A question shows only while its Kanban task waits on the owner (change jchat-settled-questions).
  let waits = true;
  const qrt = runtimeFor("questions", {
    senders: { ...fakeSenders(), capabilities: () => ({ sms: false, email: false, slack: false, telegram: false, callback: false }) },
    record,
    taskState: async (id) => {
      if (id === "unread") throw new Error("Kanban did not answer");
      return { deleted: false, namedChannel: null, waitsOnOwner: waits };
    },
  });
  outboxIndex.setOwnerProjectsOutboxForTests({ outbox: qrt.outbox, dispatcher: qrt.dispatcher }, temp);
  const origin = { channel: "jchat", chatId: "local-a", threadId: "", messageId: "" };
  const say = async (kind, text, taskId) => {
    const out = await outboxIndex.enqueueOwnerMessage(temp, { kind, title: "Meeting", text, taskId, project: "other", origin });
    await qrt.dispatcher.dispatch();
    return out.itemId;
  };
  const shown = async () => {
    const out = await outboxIndex.jchatOutboxEvents(temp);
    return { events: out.events.map((e) => [e.id, e.chat, e.question]), open: out.openQuestions };
  };
  const q1 = await say("question", "Are all three times still good?", "t7");
  assert.deepEqual(await shown(), { events: [[q1, "local-a", true]], open: [q1] }, "an open question");
  waits = false;
  assert.deepEqual(await shown(), { events: [], open: [] }, "settled before jChat showed it");
  waits = true;
  await outboxIndex.markJchatOutboxItemSeen(temp, q1, "local-a");
  assert.deepEqual(await shown(), { events: [], open: [q1] }, "seen, and it still waits on the owner");
  waits = false;
  assert.deepEqual(await shown(), { events: [], open: [] }, "seen, then settled");
  const done = await say("result", "The meeting is booked.", "t7");
  assert.deepEqual(await shown(), { events: [[done, "local-a", false]], open: [] }, "a result is not a question");
  await outboxIndex.markJchatOutboxItemSeen(temp, done, "local-a");
  waits = true;
  const q2 = await say("question", "Which room?", "t7");
  assert.deepEqual(await shown(), { events: [[q2, "local-a", true]], open: [q2] }, "a newer question replaces the older one");
  const q3 = await say("question", "Which day?", "unread");
  assert.deepEqual((await shown()).open, [q2, q3], "a task that the box cannot read keeps its question");
  // The older question was in flight on another route, so the newer one did not supersede it.
  const q4 = await say("question", "Which hotel?", "t8");
  const { item: q5 } = await qrt.outbox.addForTask({ kind: "question", title: "Trip", text: "Which flight?", taskId: "t8", origin, supersede: false });
  await qrt.dispatcher.dispatch();
  const two = await shown();
  assert.equal((await qrt.outbox.get(q4)).state, "ready", "the older question is still open in the outbox");
  assert.equal(two.events.some(([id]) => id === q4), false, "an older question that the owner did not see does not show");
  assert.ok(two.events.some(([id, , question]) => id === q5.id && question), "the newer question shows");
  console.log("ok jChat: a question shows only while the task waits on the owner");

  // previewOwnerRoute: the route now, without sending.
  assert.equal(await outboxIndex.previewOwnerRoute(temp, { kind: "nudge", title: "Hotel", text: "Which one?" }), "jchat");
  const previewRec = fakeRecord();
  previewRec.messages = [msg(0, "email", { at: iso(Date.now() - 60 * MIN) })];
  const previewRt = runtimeFor("preview", { senders: fakeSenders(), record: previewRec });
  outboxIndex.setOwnerProjectsOutboxForTests({ outbox: previewRt.outbox, dispatcher: previewRt.dispatcher }, temp);
  assert.deepEqual(await outboxIndex.previewOwnerRouteDetail(temp, { kind: "nudge", title: "Hotel", text: "Which one?" }), {
    channel: "sms",
    reason: "channel_order",
  });
  assert.equal((await previewRt.outbox.list()).length, 0, "a preview queues nothing");
  // The route after the call (change owner-direct-channels, design decision 7): the live call does not count.
  const onCallRt = runtimeFor("after-call", { senders: fakeSenders(), record: fakeRecord(), liveCall: async () => "CA42" });
  const phoneItem = { id: "p", ownerKey: "owner", kind: "completed", title: "Order", text: "", contentKey: "p", origin: { channel: "pstn_voice", sessionKey: "pstn:owner" }, createdAt: iso(Date.now()), updatedAt: iso(Date.now()), state: "ready", attempts: [], task: { kind: "result", taskId: "t-call", project: "other", origin: { channel: "voice", chatId: "CA42" } } };
  assert.equal((await onCallRt.dispatcher.preview(phoneItem)).type, "voice_live");
  assert.deepEqual(await onCallRt.dispatcher.preview(phoneItem, { afterCall: true }), { type: "callback", reason: "origin_call" });
  const namedRt = runtimeFor("after-call-named", { senders: fakeSenders(), record: fakeRecord(), liveCall: async () => "CA42", taskState: async () => ({ deleted: false, namedChannel: "sms" }) });
  assert.equal((await namedRt.dispatcher.preview(phoneItem, { afterCall: true })).route, "sms", "a named channel wins after the call");
  console.log("ok route after the call");
  console.log("ok previewOwnerRoute: channel without sending");

  // platform-send: joshu_inbox
  assert.equal(inboxMessageKind({ nextStep: "owner", status: "blocked" }), "question");
  assert.equal(inboxMessageKind({ nextStep: "closed", status: "done" }), "result");
  const enqueued = [];
  const inbox = await handlePlatformSend(
    temp,
    { platform: "joshu_inbox", chat_id: "owner", text: "Which hotel, the Hilton or the Marriott?", metadata: { task_id: "t7" } },
    {
      getTask: async (id) => ({ taskId: id, title: "Hotel", project: "travel", nextStep: "owner", status: "blocked", origin: { channel: "slack", chatId: "C1" } }),
      enqueue: async (input) => {
        enqueued.push(input);
        return { ok: true, itemId: "i1" };
      },
    },
  );
  assert.deepEqual(inbox, { status: 200, json: { ok: true, itemId: "i1" } });
  assert.deepEqual(enqueued[0], {
    kind: "question",
    title: "Hotel",
    text: "Which hotel, the Hilton or the Marriott?",
    taskId: "t7",
    project: "travel",
    origin: { channel: "slack", chatId: "C1" },
  });
  // A question reaches the owner as the worker wrote it (the block reason), not as the owner inbox
  // turn rewrote it (a test box, 2026-12-04: the rewrite offered all three clips at once).
  const workerQuestion =
    "Storyboard's approved. The reference pictures are ready. Approve them and I'll make the scene 1 clip.\n\nHiker: https://box/pic-1";
  const rewritten = `${workerQuestion}\n\nSay go and I'll do all three 5-second clips in one pass.`;
  const blockedTask = { taskId: "t_a359c471", title: "Video ad", project: "other", nextStep: "owner", status: "blocked", question: workerQuestion, origin: { channel: "jchat" } };
  const relayed = await handlePlatformSend(
    temp,
    { platform: "joshu_inbox", chat_id: "owner", text: rewritten, task_id: "t_a359c471" },
    { getTask: async () => blockedTask, enqueue: async (input) => (enqueued.push(input), { ok: true, itemId: "i2" }) },
  );
  assert.equal(relayed.status, 200);
  assert.equal(enqueued[1].kind, "question");
  assert.equal(enqueued[1].text, workerQuestion, "the owner gets the question of the worker, word for word");
  assert.equal(inboxMessageText("question", { ...blockedTask, question: null }, "Which one?"), "Which one?", "no block reason: the text of the turn");
  // By SMS the question keeps its words: the SMS route removes only markdown marks.
  assert.equal(smsModelReplyPlaintext(workerQuestion), workerQuestion);
  assert.equal(smsModelReplyPlaintext("**Approve** the [storyboard](https://box/s)?"), "Approve the storyboard: https://box/s?");
  assert.equal(inboxMessageText("result", { ...blockedTask, nextStep: "closed", status: "done" }, "Done."), "Done.", "a result keeps the text of the turn");
  // platform-send: joshu_sms only to the owner mobile, sent at once with the receipt.
  const refused = await handlePlatformSend(temp, { platform: "joshu_sms", chat_id: "+15559990000", text: "hi" }, { ownerMobile: () => "+15550001111" });
  assert.equal(refused.status, 403);
  const smsSenders = fakeSenders();
  const smsRt = runtimeFor("direct", { senders: smsSenders, record: fakeRecord() });
  outboxIndex.setOwnerProjectsOutboxForTests({ outbox: smsRt.outbox, dispatcher: smsRt.dispatcher }, temp);
  const direct = await handlePlatformSend(temp, { platform: "joshu_sms", chat_id: "+15550001111", text: "Line one.\nLine two." }, { ownerMobile: () => "+15550001111" });
  assert.equal(direct.status, 200);
  assert.ok(direct.json.itemId);
  assert.deepEqual(smsSenders.sent.map((s) => [s.route, s.text]), [["sms", "Line one.\nLine two."]]);
  assert.ok((await smsRt.outbox.get(direct.json.itemId)).smsPending, "the direct reply waits for its receipt");
  const again = await handlePlatformSend(temp, { platform: "joshu_sms", chat_id: "+15550001111", text: "Line one.\nLine two." }, { ownerMobile: () => "+15550001111" });
  assert.notEqual(again.json.itemId, direct.json.itemId, "a second equal reply is its own item");
  outboxIndex.setOwnerProjectsOutboxForTests(null);
  console.log("ok platform-send: joshu_inbox kinds, joshu_sms direct reply");
}

// ---- 5.1: the joshu_sms hand-off (listener, pending file, notice)
async function listener(answer) {
  const got = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      got.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body || "{}") });
      res.writeHead(answer()).end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { got, port: server.address().port, close: () => new Promise((r) => server.close(r)) };
}
{
  let up = false;
  const l = await listener(() => (up ? 202 : 503));
  const pendingFile = path.join(temp, "sms-pending.json");
  const notices = [];
  const deps = { port: l.port, apiKey: "k1", pendingFile, sleep: async () => undefined, sendSms: async (to, body) => notices.push([to, body]) };
  const message = { chat_id: "+15550001111", user_id: "+15550001111", text: "book the 11:25 flight", message_id: "SM100" };
  const down = await forwardOwnerSms(message, temp, deps);
  assert.deepEqual(down, { delivered: false, notified: true });
  assert.deepEqual(notices, [["+15550001111", SMS_LISTENER_DOWN_TEXT]]);
  assert.equal(JSON.parse(fs.readFileSync(pendingFile, "utf8")).length, 1, "the text is kept");
  up = true;
  const flushed = await flushOwnerSmsPending(temp, deps);
  assert.equal(flushed.posted, 1);
  assert.equal(flushed.remaining, 0);
  const last = l.got.at(-1);
  assert.equal(last.url, "/in");
  assert.equal(last.auth, "Bearer k1");
  assert.deepEqual(last.body, message);
  const ok = await forwardOwnerSms({ ...message, message_id: "SM101", text: "also the hotel" }, temp, deps);
  assert.deepEqual(ok, { delivered: true, notified: false });
  assert.equal(notices.length, 1, "no notice when the listener took it");
  await l.close();
  console.log("ok joshu_sms: listener down keeps the text and tells the owner once; flush posts it");
}

// ---- 5.1: the webhook branch
{
  const sends = [];
  const forwards = [];
  const records = [];
  const deps = {
    projectRoot: temp,
    ownerMobile: () => "+15550001111",
    sendSms: async (to, body) => sends.push([to, body]),
    approvalIngress: async (_from, body) => body.trim().toLowerCase() === "yes",
    forward: async (m) => forwards.push(m),
    record: async (_root, input) => records.push(input),
  };
  assert.equal(await gateway.handleOwnerProjectsSms({ from: "+15550001111", body: "STOP", messageSid: "SM1" }, deps), "keyword");
  assert.equal(forwards.length, 0, "STOP starts no turn");
  assert.match(sends[0][1], /unsubscribed/);
  assert.equal(await gateway.handleOwnerProjectsSms({ from: "+15550001111", body: "yes", messageSid: "SM2" }, deps), "approval");
  assert.equal(forwards.length, 0, "approval reply starts no turn");
  assert.equal(await gateway.handleOwnerProjectsSms({ from: "+15559990000", body: "hello", messageSid: "SM3" }, deps), "not_owner");
  assert.equal(forwards.length, 0);
  assert.equal(await gateway.handleOwnerProjectsSms({ from: "(555) 000-1111", body: " what's open? ", messageSid: "SM4" }, deps), "forwarded");
  assert.deepEqual(forwards[0], { chat_id: "+15550001111", user_id: "+15550001111", text: "what's open?", message_id: "SM4" });
  assert.deepEqual(records[0], { from: "+15550001111", text: "what's open?" });
  console.log("ok webhook: STOP and approvals stay in code; a normal text reaches the listener");
}
{
  // Route level: the signed Twilio webhook hands the text to joshu_sms, also when the box still has a
  // value of the old switch that turned owner projects off.
  process.env.JOSHU_OWNER_PROJECTS = "0";
  const express = (await import("express")).default;
  const twilio = (await import("twilio")).default;
  Object.assign(process.env, {
    TWILIO_ACCOUNT_SID: "AC00000000000000000000000000000000",
    TWILIO_AUTH_TOKEN: "test-token",
    TWILIO_PHONE_NUMBER: "+15550002222",
    TWILIO_SMS_WEBHOOK_URL: "https://box.example.test/joshu/api/twilio/sms/inbound",
    TWILIO_OWNER_CALLER: "+15550001111",
    HERMES_API_KEY: "k2",
  });
  const sends = [];
  gateway.setTwilioSmsGatewaySendForTests(async (to, body) => sends.push([to, body]));
  const app = express();
  const router = express.Router();
  gateway.registerTwilioSmsRoutes(router, "/joshu");
  app.use("/joshu", router);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const post = async (params) => {
    const url = process.env.TWILIO_SMS_WEBHOOK_URL;
    const signature = twilio.getExpectedTwilioSignature(process.env.TWILIO_AUTH_TOKEN, url, params);
    const res = await fetch(`http://127.0.0.1:${server.address().port}/joshu/api/twilio/sms/inbound`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signature },
      body: new URLSearchParams(params).toString(),
    });
    return res.status;
  };
  const waitFor = async (check) => {
    for (let i = 0; i < 100 && !check(); i += 1) await new Promise((r) => setTimeout(r, 20));
    assert.ok(check());
  };

  const l = await listener(() => 202);
  process.env.JOSHU_OWNER_SMS_PLATFORM_PORT = String(l.port);
  assert.equal(await post({ From: "+15550001111", Body: "what's open?", MessageSid: "SM11" }), 200);
  await waitFor(() => l.got.length === 1);
  assert.deepEqual(l.got[0].body, { chat_id: "+15550001111", user_id: "+15550001111", text: "what's open?", message_id: "SM11" });
  assert.equal(l.got[0].auth, "Bearer k2");
  assert.deepEqual(sends, [], "the companion turn answers, not this code");
  // Scenario "Owner texts DONE": a word that the old path read as a command starts a companion turn.
  assert.equal(await post({ From: "+15550001111", Body: "DONE", MessageSid: "SM13" }), 200);
  await waitFor(() => l.got.length === 2);
  assert.equal(l.got[1].body.text, "DONE");
  assert.deepEqual(sends, []);
  assert.equal(await post({ From: "+15550001111", Body: "STOP", MessageSid: "SM12" }), 200);
  await waitFor(() => sends.length === 1);
  assert.equal(l.got.length, 2, "STOP starts no turn");
  const messages = await OwnerMessageRecord.forProject(process.cwd()).recent();
  assert.ok(messages.some((m) => m.channel === "sms" && m.direction === "in" && m.text === "what's open?"), "inbound SMS in the record");
  await l.close();
  await new Promise((r) => server.close(r));
  gateway.setTwilioSmsGatewaySendForTests();
  delete process.env.JOSHU_OWNER_PROJECTS;
  console.log("ok webhook route: texts go to joshu_sms, also DONE; STOP does not");
}

// ---- 5.3: record writers (jChat, AG-UI, SMS)
{
  const lines = [];
  const record = { append: async (input) => (lines.push(input), input) };
  assert.equal(await recordJchatTurn(temp, { sessionId: "s1", direction: "in", text: "plan my trip" }, { record }), true);
  assert.equal(await recordJchatTurn(temp, { sessionId: "s1", direction: "out", text: "On it." }, { record }), true);
  assert.equal(await recordOwnerSmsIn(temp, { from: "+15550001111", text: "status?" }, { record }), true);
  assert.equal(await recordOwnerMessage(temp, { channel: "jchat", direction: "in", text: "  " }, { record }), false, "empty text");
  assert.deepEqual(lines, [
    { channel: "jchat", direction: "in", chat: "s1", text: "plan my trip" },
    { channel: "jchat", direction: "out", chat: "s1", text: "On it.", delivered: true },
    { channel: "sms", direction: "in", chat: "+15550001111", text: "status?" },
  ]);
  console.log("ok record writers: jChat in and out, SMS in");
}

// ---- 6.4: research updates go through the owner outbox (email stays direct)
{
  const queued = [];
  const senders = {
    profileEmails: () => [{ email: "owner@example.test" }],
    email: async () => "nylas-1",
    ownerOutbox: async (input) => (queued.push(input), { ok: true, itemId: "o1" }),
  };
  const slack = await deliver("slack", { subject: "Heat pumps: Nov 29", text: "People talk about price.", dedupeKey: "r1:1" }, senders);
  assert.deepEqual(slack, { delivered: true, channel: "slack", messageId: "o1" });
  assert.deepEqual(queued[0], { kind: "result", title: "Heat pumps: Nov 29", text: "People talk about price.", preferChannel: "slack" });
  const failed = await deliver("sms", { subject: "Heat pumps: update failed", text: "long", smsText: "short", dedupeKey: "r1:2:failed" }, senders);
  assert.equal(failed.delivered, true);
  assert.equal(queued[1].kind, "failed");
  assert.equal(queued[1].text, "short");
  const email = await deliver("email", { subject: "Heat pumps", text: "x", dedupeKey: "r1:3" }, senders);
  assert.equal(email.messageId, "nylas-1", "email stays a direct send");
  assert.equal(queued.length, 2);
  console.log("ok research: updates go through the owner outbox");
}

console.log("test-owner-channel-outbox: ok");
