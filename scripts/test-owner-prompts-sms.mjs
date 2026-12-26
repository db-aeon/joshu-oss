#!/usr/bin/env npx tsx
/**
 * Tests: owner prompts on SMS (change owner-prompt-store, tasks 4.1 to 4.4).
 *
 * - 4.1: an approval request of the action guard is an owner prompt; YES with its number lets the
 *   write run; a cancelled owner prompt blocks the write with the reason "cancelled".
 * - 4.2: the SMS ingress: one open owner prompt, two open owner prompts, "YES <n>", an unknown number,
 *   a late "yes", STOP before the ingress, a question, and an owner prompt of jChat that SMS does not see.
 * - 4.3: the SMS text of an owner prompt of Hermes from an SMS turn and from a Kanban task, and an
 *   SMS that does not go out (the owner prompt is cancelled).
 * - 4.4: the old records are deleted at start.
 *
 * Usage: npx tsx scripts/test-owner-prompts-sms.mjs
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";

const OWNER = "+15550001111";
const tmp = mkdtempSync(path.join(os.tmpdir(), "owner-prompts-sms-"));
Object.assign(process.env, {
  JOSHU_STATE_DIR: path.join(tmp, "state"),
  JOSHU_AROZ_USER: "owner@example.com",
  AROZ_DATA: path.join(tmp, "arozos-data"),
  JOSHU_ACTION_GUARD_ENABLED: "1",
  JOSHU_ACTION_GUARD_TIMEOUT_MS: String(30 * 60 * 1000),
  TWILIO_ACCOUNT_SID: "AC00000000000000000000000000000000",
  TWILIO_AUTH_TOKEN: "test",
  TWILIO_PHONE_NUMBER: "+15550009999",
  TWILIO_SMS_WEBHOOK_URL: "https://box.test/sms/inbound",
  TWILIO_OWNER_CALLER: OWNER,
});
const root = tmp;

const { setSmsTransportForTests } = await import("../src/twilioSmsSend.ts");
const { awaitOwnerApproval } = await import("../src/actionGuard/gate.ts");
const { blocksWrite } = await import("../src/actionGuard/pending.ts");
const { handleSmsApprovalIngress } = await import("../src/actionGuard/smsIngress.ts");
const { handleOwnerProjectsSms } = await import("../src/twilioSmsGateway.ts");
const { ownerPromptStore } = await import("../src/ownerPrompts/store.ts");
const { registerOwnerPromptRoutes } = await import("../src/ownerPrompts/routes.ts");
const { removeLegacyApprovalRecords } = await import("../src/ownerPrompts/legacy.ts");
const { actionGuardDir } = await import("../src/actionGuard/paths.ts");
const { ownerProjectsStateDir } = await import("../src/ownerTasks/paths.ts");

const store = ownerPromptStore(root);
const sent = [];
setSmsTransportForTests({
  send: async (_to, body) => {
    sent.push(body);
    return [`SM${sent.length}`];
  },
  status: async (sid) => ({ sid, status: "delivered" }),
  sleep: async () => {},
});
const replies = [];
const reply = (text) => handleSmsApprovalIngress(OWNER, text, root, { sendSms: async (_to, t) => replies.push(t) });
const lastReply = () => replies[replies.length - 1];
const until = async (check) => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(check(), "condition reached");
};
const openOf = async () => store.list((p) => p.state === "open");
const email = { to: "guest@example.com", subject: "Dinner on Friday", body: "Hi Ana, does 7 pm work?" };

// --- 4.1 Approval request of the action guard ---------------------------------------------------

{
  const pending = awaitOwnerApproval({ actionId: "nylas_send_message", summary: email }, root);
  await until(() => sent.length === 1);
  const [prompt] = await openOf();
  assert.equal(prompt.kind, "action_guard");
  assert.equal(prompt.route, "sms");
  assert.deepEqual(prompt.choices, ["once", "deny"]);
  const minutes = Math.round((Date.parse(prompt.expiresAt) - Date.parse(prompt.createdAt)) / 60_000);
  assert.equal(minutes, 30, "expiry of 30 minutes");
  const text = sent[0];
  assert.match(text, /^Your companion asks for your OK:/);
  assert.match(text, /Send an email to guest@example\.com with the subject "Dinner on Friday"/);
  assert.match(text, /Hi Ana, does 7 pm work\?/, "the full body of the email");
  assert.match(text, new RegExp(`Reply YES ${prompt.id} to allow it or NO ${prompt.id} to deny it\\. If you don't answer in 30 minutes, it won't run\\.$`));

  assert.equal(await reply(`YES ${prompt.id}`), true);
  assert.equal(lastReply(), `OK, request ${prompt.id} is approved.`);
  const result = await pending;
  assert.equal(result.decision, "approved");
  assert.equal(result.pendingId, String(prompt.id));
  assert.equal(blocksWrite(result.decision), false);
}

{
  const pending = awaitOwnerApproval({ actionId: "nylas_send_message", summary: email }, root);
  await until(() => sent.length === 2);
  const [prompt] = await openOf();
  // A restart of the Joshu API cancels it (OwnerPromptStore.start); here the same end, directly.
  await store.cancel(prompt.id, "producer_gone");
  const result = await pending;
  assert.equal(result.decision, "cancelled", "the reason says cancelled");
  assert.equal(blocksWrite(result.decision), true, "the write does not run");
  assert.equal(await reply("yes"), true, "a late yes is answered");
  assert.equal(lastReply(), `Request ${prompt.id} ended before you answered. Nothing changed.`);
}

{
  // The SMS did not go out: the owner prompt ends, and the write does not run.
  setSmsTransportForTests({ send: async () => { throw new Error("Twilio 21610"); }, sleep: async () => {} });
  const result = await awaitOwnerApproval({ actionId: "nylas_send_message", summary: email }, root);
  assert.equal(result.decision, "unavailable");
  const prompt = await store.get(Number(result.pendingId ?? 0));
  assert.equal((await openOf()).length, 0, "no open owner prompt stays behind");
  assert.equal(prompt, null, "unavailable gives no pending id");
  setSmsTransportForTests({
    send: async (_to, body) => {
      sent.push(body);
      return [`SM${sent.length}`];
    },
    status: async (sid) => ({ sid, status: "delivered" }),
    sleep: async () => {},
  });
}

// --- 4.2 SMS ingress -----------------------------------------------------------------------------

const openSms = (step, kind = "hermes_approval", route = "sms") =>
  store.open({
    kind,
    origin: { channel: route === "card" ? "jchat" : "sms" },
    step,
    requestLabel: route === "card" ? "a jChat chat" : "your text messages",
    choices: ["once", "deny"],
    route,
    expiresInMs: 5 * 60_000,
  });

{
  const { prompt: a } = await openSms("Run python -c 1");
  assert.equal(await reply("yes"), true, "one open owner prompt");
  assert.equal((await store.get(a.id)).state, "approved");
  assert.equal((await store.get(a.id)).choice, "once");

  const { prompt: b } = await openSms("Send an email to guest@example.com", "action_guard");
  const { prompt: c } = await openSms("Run rm -rf build");
  assert.equal(await reply("yes"), true, "two open owner prompts");
  assert.equal((await store.get(b.id)).state, "open");
  assert.equal((await store.get(c.id)).state, "open");
  assert.match(lastReply(), new RegExp(`Reply with the number, for example YES ${b.id}`));
  assert.match(lastReply(), new RegExp(`\\n${b.id}: Send an email to guest@example\\.com`));
  assert.match(lastReply(), new RegExp(`\\n${c.id}: Run rm -rf build`));

  assert.equal(await reply(`NO ${c.id}`), true);
  assert.equal((await store.get(c.id)).state, "denied");
  assert.equal((await store.get(b.id)).state, "open");
  assert.equal(await reply("YES 999"), true, "an unknown number is answered");
  assert.equal(lastReply(), "No open request 999 was sent here. Nothing changed.");
  assert.equal(await reply(`yes ${b.id}`), true);
  assert.equal((await store.get(b.id)).state, "approved");

  assert.equal(await reply(`YES ${c.id}`), true, "a second answer");
  assert.equal(lastReply(), `Request ${c.id} was already denied. Nothing changed.`);

  assert.equal(await reply("What is the step?"), false, "a question goes to the companion");

  const { prompt: card } = await openSms("Run python -c 2", "hermes_approval", "card");
  const otherStore = await store.list((p) => p.route === "sms" && p.state === "open");
  assert.equal(otherStore.length, 0);
  const lateBefore = replies.length;
  assert.equal(await reply("yes"), true, "late yes: an SMS owner prompt ended in the last 30 minutes");
  assert.equal((await store.get(card.id)).state, "open", "SMS never resolves an owner prompt of jChat");
  assert.equal(replies.length, lateBefore + 1);
  assert.match(lastReply(), /ended/);

  assert.equal(await handleSmsApprovalIngress("+15550002222", "yes", root), false, "not the owner");
}

{
  let ingressCalls = 0;
  const outcome = await handleOwnerProjectsSms(
    { from: OWNER, body: "STOP", messageSid: "SM-stop" },
    {
      projectRoot: root,
      ownerMobile: () => OWNER,
      sendSms: async () => {},
      approvalIngress: async () => {
        ingressCalls += 1;
        return true;
      },
    },
  );
  assert.equal(outcome, "keyword", "STOP is a carrier keyword");
  assert.equal(ingressCalls, 0, "the carrier keywords come before the owner prompts");
  const yes = await handleOwnerProjectsSms(
    { from: OWNER, body: "yes", messageSid: "SM-yes" },
    { projectRoot: root, ownerMobile: () => OWNER, sendSms: async () => {}, approvalIngress: async () => true },
  );
  assert.equal(yes, "approval");
}

// --- 4.3 SMS of an owner prompt of Hermes --------------------------------------------------------

{
  const smsTexts = [];
  let smsOk = true;
  const app = express();
  const router = express.Router();
  registerOwnerPromptRoutes(router, {
    apiKey: "gateway-key",
    store,
    isJChatSession: () => false,
    describe: async () => ({ step: "Delete the folder Consulting?", detail: "Files in this step: Consulting (folder, 14 files)", effect: "delete" }),
    sendSms: async (text) => {
      smsTexts.push(text);
      return smsOk ? { ok: true } : { ok: false, error: "owner mobile is not set" };
    },
  });
  app.use(router);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const open = (sessionKey) =>
    fetch(`http://127.0.0.1:${server.address().port}/api/owner-prompts`, {
      method: "POST",
      headers: { authorization: "Bearer gateway-key", "content-type": "application/json" },
      body: JSON.stringify({
        kind: "hermes_approval",
        session_key: sessionKey,
        session_id: "s-1",
        command: "rm -rf Consulting",
        description: "recursive delete",
        timeout_seconds: 300,
      }),
    }).then(async (r) => ({ status: r.status, body: await r.json() }));
  try {
    const fromSms = await open(`agent:main:joshu_sms:dm:${OWNER}`);
    assert.equal(fromSms.status, 200);
    assert.equal(fromSms.body.route, "sms");
    assert.equal(smsTexts.length, 1, "the SMS turn gets the owner prompt by SMS");
    const id = fromSms.body.id;
    assert.equal(
      smsTexts[0],
      `Your companion asks for your OK (from your text messages):\n` +
        "Delete the folder Consulting?\nFiles in this step: Consulting (folder, 14 files)\n" +
        `Reply YES ${id} to allow it or NO ${id} to deny it. If you don't answer in 5 minutes, it won't run.`,
    );

    const fromTask = await open("agent:main:local:dm:kanban-worker-7");
    assert.equal(fromTask.body.channel, "other");
    assert.equal(fromTask.body.route, "sms");
    assert.match(smsTexts[1], /\(from a task of your companion\):/);

    smsOk = false;
    const failed = await open(`agent:main:joshu_sms:dm:${OWNER}`);
    assert.equal(failed.status, 503, "an owner prompt that did not reach the owner");
    const cancelled = (await store.list((p) => p.kind === "hermes_approval")).at(-1);
    assert.equal(cancelled.state, "cancelled");
    assert.equal(cancelled.endedBy, "producer_stopped");
  } finally {
    server.close();
  }
}

// --- 4.4 Old records ------------------------------------------------------------------------------

{
  const pendingDir = path.join(actionGuardDir(root), "pending");
  mkdirSync(pendingDir, { recursive: true });
  writeFileSync(path.join(pendingDir, "old.json"), "{}");
  mkdirSync(ownerProjectsStateDir(root), { recursive: true });
  const promptsFile = path.join(ownerProjectsStateDir(root), "approval-prompts.json");
  writeFileSync(promptsFile, "[]");
  const removed = removeLegacyApprovalRecords(root);
  assert.equal(removed.length, 2);
  assert.equal(existsSync(pendingDir), false);
  assert.equal(existsSync(promptsFile), false);
  assert.deepEqual(removeLegacyApprovalRecords(root), [], "a second start removes nothing");
}

store.stop();
setSmsTransportForTests();
console.log("test-owner-prompts-sms: ok");
