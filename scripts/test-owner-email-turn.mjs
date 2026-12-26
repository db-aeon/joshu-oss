#!/usr/bin/env npx tsx
/**
 * Unit tests of change owner-email-companion-turn, group 1: an email of the owner to the companion
 * alone is one companion turn on platform joshu_email, and the send of joshu_email replies in the
 * thread. Offline: a temporary files root, a fake listener on localhost, and a fake email sender.
 *
 * Usage: npx tsx scripts/test-owner-email-turn.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "owner-email-turn-"));
process.env.JOSHU_OWNER_PROJECTS_STATE_DIR = path.join(temp, "owner-projects");
process.env.JOSHU_STATE_DIR = path.join(temp, "state");
process.env.AROZ_DATA = path.join(temp, "aroz");
process.env.JOSHU_AROZ_USER = "owner";
process.env.HERMES_API_KEY = "test-key";
delete process.env.JOSHU_OWNER_EMAIL;
delete process.env.JOSHU_EA_CLASSIFIER_DISABLED;
delete process.env.JOSHU_EA_SCHEDULING_MAX_AGE_HOURS;

const OWNER = "maya@example.com";
const OWNER_HOME = "maya@home.example";
const COMPANION = "mina@companion.example";
const OUTSIDER = "dana@client.example";

const configDir = path.join(temp, "aroz", "files", "users", "owner", ".joshu", "nylas");
fs.mkdirSync(configDir, { recursive: true });
fs.writeFileSync(path.join(configDir, "agent.json"), JSON.stringify({ grantId: "grant-1", email: COMPANION }));
fs.writeFileSync(
  path.join(configDir, "profile.json"),
  JSON.stringify({ primaryWorkEmail: OWNER, personalEmail: OWNER_HOME, ownerName: "Maya" }),
);

// A fake listener of plugin joshu-owner-projects.
const received = [];
let listenerUp = true;
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    if (!listenerUp || req.headers.authorization !== "Bearer test-key") {
      res.writeHead(503).end("{}");
      return;
    }
    received.push(JSON.parse(body));
    res.writeHead(202, { "Content-Type": "application/json" }).end('{"ok":true}');
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
process.env.JOSHU_OWNER_SMS_PLATFORM_PORT = String(server.address().port);

const { isOwnerEmailToCompanionAlone } = await import("../src/ea/ownerAgentInboxMail.ts");
const { createTriageStubAfterMirror } = await import("../src/ea/triageStub.ts");
const email = await import("../src/ownerChannel/outbox/emailPlatform.ts");
const { handlePlatformSend } = await import("../src/ownerChannel/outbox/routes.ts");
const { OwnerMessageRecord } = await import("../src/ownerChannel/messageRecord.ts");

const filesRoot = path.join(temp, "files");
const projectRoot = path.join(temp, "app");
fs.mkdirSync(filesRoot, { recursive: true });
fs.mkdirSync(projectRoot, { recursive: true });

function writeMirror(threadId, messageId, body, attachments = []) {
  const rel = `connectors/mail/nylas/threads/${threadId}.md`;
  const full = path.join(filesRoot, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const att = attachments.length
    ? `    attachments:\n${attachments.map((name, i) => `      - filename: ${name}\n        message_id: ${messageId}\n        attachment_id: a${i}\n`).join("")}`
    : "";
  fs.writeFileSync(
    full,
    `---\nsource: nylas\nthread_id: ${threadId}\nthread_messages:\n  - id: ${messageId}\n${att}---\n\n` +
      `### Dec 5 — Maya <${OWNER}>\n\n${body}\n`,
  );
  return rel;
}

function stubs() {
  try {
    return fs.readdirSync(path.join(filesRoot, "Triage")).filter((name) => name.endsWith(".stub.md"));
  } catch {
    return [];
  }
}

const now = new Date().toISOString();
function input(threadId, messageId, overrides = {}) {
  return {
    filesRoot,
    projectRoot,
    provider: "nylas",
    threadId,
    sourcePath: `connectors/mail/nylas/threads/${threadId}.md`,
    subject: "Save for later",
    from: `Maya <${OWNER}>`,
    to: [COMPANION],
    cc: [],
    bcc: [],
    receivedAt: now,
    messageId,
    rfcMessageId: `<${messageId}@mail.example>`,
    ...overrides,
  };
}

const recordFile = () => new OwnerMessageRecord(path.join(process.env.JOSHU_OWNER_PROJECTS_STATE_DIR, "messages.jsonl"));

// ── who counts as "to the companion alone" ──────────────────────────────────────────────────────
{
  const base = { ownerEmails: [OWNER, OWNER_HOME], agentEmails: [COMPANION] };
  assert.equal(isOwnerEmailToCompanionAlone({ ...base, from: OWNER, to: [COMPANION], cc: [OWNER_HOME] }), true,
    "a second address of the owner in CC keeps the email to the companion alone");
  assert.equal(isOwnerEmailToCompanionAlone({ ...base, from: OWNER, to: [COMPANION], bcc: [OUTSIDER] }), false,
    "an outsider in BCC is somebody else on the email");
  assert.equal(isOwnerEmailToCompanionAlone({ ...base, from: OWNER, to: [COMPANION], cc: [OUTSIDER] }), false,
    "an outsider in CC is somebody else on the email");
  assert.equal(isOwnerEmailToCompanionAlone({ ...base, from: OWNER, to: [OWNER_HOME] }), false,
    "the companion must be in To or CC");
  assert.equal(isOwnerEmailToCompanionAlone({ ...base, from: `Dana <${OUTSIDER}>`, to: [COMPANION] }), false,
    "an outsider as sender is not the owner");
  assert.equal(isOwnerEmailToCompanionAlone({ ...base, from: `Maya <${OWNER}>`, to: [`Mina <${COMPANION}>`] }), true,
    "a forward from the owner to the companion alone counts");
}

// ── an email to the companion alone becomes one turn on joshu_email ─────────────────────────────
{
  writeMirror("t-save", "m-save-1", "Blog posts for March.\nFollow up with Sam about the price list.", ["notes.pdf"]);
  await createTriageStubAfterMirror(input("t-save", "m-save-1"));
  assert.equal(received.length, 1, "the listener got the email");
  const [post] = received;
  assert.equal(post.platform, "joshu_email");
  assert.equal(post.chat_id, "t-save", "the chat id is the email thread");
  assert.equal(post.message_id, "m-save-1");
  assert.match(post.text, /Subject: Save for later/);
  assert.match(post.text, /Thread id: t-save/);
  assert.match(post.text, /Message id: m-save-1/);
  assert.match(post.text, /Attachments: notes\.pdf/);
  assert.match(post.text, /Blog posts for March/);
  assert.deepEqual(stubs(), [], "no triage stub and no ingress task");
  const thread = await email.readOwnerEmailThread(projectRoot, "t-save");
  assert.equal(thread?.latestMessageId, "m-save-1");
  const recent = await recordFile().recent();
  assert.ok(recent.some((m) => m.channel === "email" && m.direction === "in" && m.thread === "t-save"),
    "the owner message record has the email");

  // The next sync of the same message is a duplicate: no second turn.
  await createTriageStubAfterMirror(input("t-save", "m-save-1", { priorLatestMessageId: "m-save-0" }));
  assert.equal(received.length, 1, "the same email starts no second turn");
}

// ── "Thanks!" gets no turn ──────────────────────────────────────────────────────────────────────
{
  writeMirror("t-thanks", "m-thanks-1", "Thanks!");
  await createTriageStubAfterMirror(input("t-thanks", "m-thanks-1", { subject: "Re: Save for later" }));
  assert.equal(received.length, 1, "a pure acknowledgement starts no turn");
  const recent = await recordFile().recent();
  assert.ok(recent.some((m) => m.thread === "t-thanks" && m.direction === "in"), "the acknowledgement is recorded");
}

// ── a forward keeps the forwarded email ─────────────────────────────────────────────────────────
{
  writeMirror("t-fwd", "m-fwd-1", "Can you set this up?\n\nFrom: Dana\nSent: Friday\nLet's meet next week.");
  await createTriageStubAfterMirror(input("t-fwd", "m-fwd-1", { subject: "Fwd: Meeting next week" }));
  const post = received.at(-1);
  assert.equal(post.chat_id, "t-fwd");
  assert.match(post.text, /Let's meet next week/, "the forwarded email is part of the turn");
}

// ── the listener is down: the email waits, then goes to mail ingress after an hour ──────────────
{
  listenerUp = false;
  const pendingFile = path.join(temp, "pending-down.json");
  const threadFile = path.join(temp, "threads-down.json");
  const message = {
    threadId: "t-down",
    messageId: "m-down-1",
    subject: "Question",
    text: "hello",
    mirror: { filesRoot, provider: "nylas", threadId: "t-down", sourcePath: "x.md", messageId: "m-down-1" },
  };
  let clock = Date.parse("2026-12-05T10:00:00Z");
  const fellBack = [];
  const deps = { pendingFile, threadFile, now: () => clock, fallback: async (mirror) => void fellBack.push(mirror) };
  const first = await email.forwardOwnerEmail(message, projectRoot, deps);
  assert.equal(first.delivered, false);
  const again = await email.forwardOwnerEmail(message, projectRoot, deps);
  assert.equal(again.duplicate, true, "a second sync of the same message adds nothing");
  clock += 30 * 60_000;
  await email.flushOwnerEmailPending(projectRoot, deps);
  assert.equal(fellBack.length, 0, "no fallback before an hour");
  clock += 31 * 60_000;
  const flushed = await email.flushOwnerEmailPending(projectRoot, deps);
  assert.equal(fellBack.length, 1, "after an hour the email goes to mail ingress");
  assert.equal(fellBack[0].threadId, "t-down");
  assert.equal(flushed.remaining, 0);
  listenerUp = true;
}

// ── the send of joshu_email replies in the thread, to the owner only ────────────────────────────
{
  const sent = [];
  const deps = {
    sendOwnerEmailReply: async (msg) => {
      sent.push(msg);
      return { messageId: "reply-1" };
    },
  };
  const ok = await handlePlatformSend(
    projectRoot,
    { platform: "joshu_email", chat_id: "t-save", text: "I saved two to-dos.\nI won't start them <yet>." },
    deps,
  );
  assert.equal(ok.status, 200);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].subject, "Re: Save for later");
  assert.equal(sent[0].replyToMessageId, "m-save-1", "a reply to the latest email of the owner");
  assert.equal(sent[0].html, "<p>I saved two to-dos.<br>I won't start them &lt;yet&gt;.</p>");
  const recent = await recordFile().recent();
  assert.ok(recent.some((m) => m.channel === "email" && m.direction === "out" && m.thread === "t-save"),
    "the reply is in the owner message record");

  const refused = await handlePlatformSend(projectRoot, { platform: "joshu_email", chat_id: "owner-email", text: "hi" }, deps);
  assert.equal(refused.status, 403, "a chat with no email of the owner gets nothing");
  assert.equal(sent.length, 1);
}

// ── group 3: a send of a task records the task, and the reply of the outsider goes to the task ───
{
  const { appendOutsiderSend, readOutsiderSendRecord, threadHolder } = await import("../src/ea/outsiderSendRecord.ts");
  const { recordCompanionSend } = await import("../src/nylas/sendAuthorization.ts");
  const { handOutsiderReplyToOwnerTask } = await import("../src/ea/mailCron.ts");
  const sendRoot = path.join(temp, "send-files");
  fs.mkdirSync(sendRoot, { recursive: true });

  // A send of the worker of a task records the task; a send of another worker records none.
  const auth = { allowed: true, outsiderRecipients: [OUTSIDER], ownerOkQuestionThreadId: undefined };
  await recordCompanionSend({ filesRoot: sendRoot, sendAuth: auth, messageId: "out-1", subject: "Price list", ownerTaskId: "t_task" });
  await recordCompanionSend({ filesRoot: sendRoot, sendAuth: auth, messageId: "out-2", subject: "Other" });
  const record = readOutsiderSendRecord(sendRoot);
  assert.equal(record.sends.find((l) => l.message_id === "out-1")?.owner_task_id, "t_task");
  assert.equal(record.sends.find((l) => l.message_id === "out-2")?.owner_task_id, undefined);

  // A reply in the thread of the send finds the task, through the message id of the send.
  assert.equal(threadHolder(record, { threadIds: ["t-new"], messageIds: ["out-1", "in-1"] }), "t_task");
  assert.equal(threadHolder(record, { threadIds: ["t-other"], messageIds: ["in-9"] }), null, "a new thread finds no task");
  appendOutsiderSend(sendRoot, { messageId: "out-3", threadId: "t-known", recipients: [OUTSIDER], ownerTaskId: "t_known" });
  assert.equal(threadHolder(readOutsiderSendRecord(sendRoot), { threadIds: ["t-known"] }), "t_known");

  // Change meeting-one-worker-all-guests: the thread holder of a thread.
  {
    const { appendTaskThread, companionWroteToOutsider, outsiderSendRecordPath } = await import("../src/ea/outsiderSendRecord.ts");
    // A send line whose thread id is the other copy of the thread: the reply in the copy in owner
    // Gmail has another thread id, and the caller passes the thread ids of all copies.
    assert.equal(threadHolder(readOutsiderSendRecord(sendRoot), { threadIds: ["t-known-gmail"] }), null);
    assert.equal(threadHolder(readOutsiderSendRecord(sendRoot), { threadIds: ["t-known-gmail", "t-known"] }), "t_known");
    // A handed thread (line task_thread) names the task for each copy of the thread.
    assert.equal(appendTaskThread(sendRoot, { ownerTaskId: "t_chat", threadIds: ["t-chat", "t-chat-gmail", "t-chat"] }), true);
    let after = readOutsiderSendRecord(sendRoot);
    assert.equal(threadHolder(after, { threadIds: ["t-chat-gmail"] }), "t_chat");
    assert.equal(threadHolder(after, { threadIds: ["t-chat"] }), "t_chat");
    assert.equal(appendTaskThread(sendRoot, { ownerTaskId: "t_chat", threadIds: ["t-chat"] }), false, "the same handoff writes no second line");
    assert.equal(appendTaskThread(sendRoot, { ownerTaskId: "", threadIds: ["t-chat"] }), false);
    assert.equal(appendTaskThread(sendRoot, { ownerTaskId: "t_chat", threadIds: [] }), false);
    // The latest line wins: a later handoff to another task moves the thread, and a later send of a
    // task wins over an earlier handoff.
    appendTaskThread(sendRoot, { ownerTaskId: "t_later", threadIds: ["t-chat"] });
    after = readOutsiderSendRecord(sendRoot);
    assert.equal(threadHolder(after, { threadIds: ["t-chat"] }), "t_later");
    assert.equal(threadHolder(after, { threadIds: ["t-chat-gmail"] }), "t_chat", "the copy that was not handed again keeps its task");
    appendOutsiderSend(sendRoot, { messageId: "out-4", threadId: "t-chat", recipients: [OUTSIDER], ownerTaskId: "t_sender" });
    assert.equal(threadHolder(readOutsiderSendRecord(sendRoot), { threadIds: ["t-chat"] }), "t_sender");
    // The line is not a send: the earlier readers of the record see the same sends and the same
    // owner-OK questions, and a line of a kind that a reader does not know is skipped.
    const sendsBefore = record.sends.length;
    fs.appendFileSync(outsiderSendRecordPath(sendRoot), `${JSON.stringify({ kind: "from_a_later_release", thread_ids: ["t-chat"] })}\n`);
    after = readOutsiderSendRecord(sendRoot);
    assert.equal(after.sends.length, sendsBefore + 2, "out-3 and out-4, and no handed thread");
    assert.ok(after.sends.every((line) => line.kind === "outsider_send"));
    assert.equal(after.ownerOkQuestions.length, 0);
    assert.equal(
      companionWroteToOutsider({ record: after, thread: { threadId: "t-chat-gmail", messages: [] }, isCompanion: () => false }),
      false,
      "a handed thread is no proof that the companion wrote to an outsider",
    );
  }

  // The handoff in mail ingress: an open task gets the reply, a closed task and a new thread get none.
  const handed = [];
  const service = {
    outsiderReply: async (taskId, sender, text) => {
      handed.push({ taskId, sender, text });
      return taskId === "t_closed"
        ? { ok: false, status: 409, error: "closed" }
        : { ok: true, status: 200, value: { taskId, unblocked: true } };
    },
  };
  const mirrorRel = "connectors/mail/nylas/threads/t-reply.md";
  fs.mkdirSync(path.join(sendRoot, path.dirname(mirrorRel)), { recursive: true });
  fs.writeFileSync(
    path.join(sendRoot, mirrorRel),
    `---\nsource: nylas\nthread_id: t-reply\nthread_messages:\n  - id: out-1\n  - id: in-1\n---\n\n### Dec 5 — Dana <${OUTSIDER}>\n\nHere is the price list.\n`,
  );
  const reply = { filesRoot: sendRoot, provider: "nylas", threadId: "t-reply", sourcePath: mirrorRel, from: `Dana <${OUTSIDER}>` };
  assert.equal(await handOutsiderReplyToOwnerTask(reply, projectRoot, service), "t_task");
  assert.equal(handed[0].taskId, "t_task");
  assert.match(handed[0].text, /Here is the price list/);
  assert.equal(handed[0].sender, `Dana <${OUTSIDER}>`);

  appendOutsiderSend(sendRoot, { messageId: "in-1", threadId: "t-reply", recipients: [OUTSIDER], ownerTaskId: "t_closed" });
  assert.equal(await handOutsiderReplyToOwnerTask(reply, projectRoot, service), null, "a closed task gets no handoff");

  const fresh = { ...reply, threadId: "t-fresh", sourcePath: "connectors/mail/nylas/threads/none.md" };
  const before = handed.length;
  assert.equal(await handOutsiderReplyToOwnerTask(fresh, projectRoot, service), null, "a new thread gets no handoff");
  assert.equal(handed.length, before);
}

assert.equal(email.replySubject("Re: Hotel"), "Re: Hotel");
assert.equal(email.replySubject(""), "Re: Your email");
assert.equal(email.plainTextEmailHtml("a\n\nb"), "<p>a</p>\n<p>b</p>");

server.close();
console.log("owner email turn tests passed");
