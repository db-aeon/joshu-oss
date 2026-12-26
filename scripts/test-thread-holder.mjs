#!/usr/bin/env npx tsx
/**
 * Unit tests of change meeting-one-worker-all-guests, groups 1 and 2: the thread holder of a mail
 * thread (openspec/glossary.md). A task of the owner that works on a thread holds the thread, the
 * thread gets no new meeting task, and each later email on the thread goes to the task.
 *
 * Offline: a temporary files root, a fake Kanban bridge, and a fake owner-tasks service. The two
 * copies of a thread are two mail mirrors with the same RFC Message-ID. Both are in the folder of
 * the inbox of the companion here, because the list of the Gmail accounts needs Composio.
 *
 * Usage: npm run test:thread-holder
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "thread-holder-"));
process.env.JOSHU_OWNER_PROJECTS_STATE_DIR = path.join(temp, "owner-projects");
process.env.JOSHU_STATE_DIR = path.join(temp, "state");
delete process.env.JOSHU_OWNER_EMAIL;

const {
  buildMailIngressTaskBody,
  handOutsiderReplyToOwnerTask,
  handoffMailToTrackTask,
  openThreadHolder,
  queueMailIngressTask,
  THREAD_HOLDER_HANDOFF_NOTE,
} = await import("../src/ea/mailCron.ts");
const { queueSchedulingMeetingTask, HELD_BY_TASK_NOTE } = await import("../src/ea/schedulingCron.ts");
const { appendOutsiderSend, appendTaskThread, readOutsiderSendRecord, threadHolder } = await import(
  "../src/ea/outsiderSendRecord.ts"
);
const { registerCoordination, resolveMailCoordinationScope } = await import("../src/ea/conversationScope.ts");

const OWNER = "maya@example.com";
const COMPANION = "mina@companion.example";
const SAM = "sam@client.example";
const TASK = "t_0a11ce01";
const TRACK = "t_0c0ffee1";
const projectRoot = path.join(temp, "project");
fs.mkdirSync(projectRoot, { recursive: true });

let rootCount = 0;
function newFilesRoot() {
  rootCount += 1;
  const root = path.join(temp, `files-${rootCount}`);
  fs.mkdirSync(root, { recursive: true });
  return root;
}

/** One mail mirror in the folder of the inbox of the companion. Returns its path under the files root. */
function writeMirror(filesRoot, threadId, rfcMessageId, text = "Tuesday 9:00 or 14:00 works for me.") {
  const rel = `connectors/mail/nylas/threads/${threadId}.md`;
  fs.mkdirSync(path.join(filesRoot, path.dirname(rel)), { recursive: true });
  fs.writeFileSync(
    path.join(filesRoot, rel),
    [
      "---",
      "source: nylas",
      `thread_id: ${threadId}`,
      `rfc_message_id: "<${rfcMessageId}>"`,
      'subject: "Monday meeting"',
      `from: "Sam <${SAM}>"`,
      "thread_messages:",
      `  - id: in-${threadId}`,
      "---",
      "",
      `### Dec 17 — Sam <${SAM}>`,
      "",
      text,
      "",
    ].join("\n"),
  );
  return rel;
}

function ingressInput(filesRoot, threadId, sourcePath, over = {}) {
  return {
    filesRoot,
    projectRoot,
    provider: "nylas",
    threadId,
    sourcePath,
    subject: "Re: Monday meeting",
    from: `Sam <${SAM}>`,
    to: [COMPANION],
    cc: [OWNER],
    messageId: `in-${threadId}`,
    classification: {
      category: "scheduling",
      project_slug: "other",
      is_new_track: false,
      reason: "test",
      scheduling_hint: true,
      authorization: { agent_authorized: true, scheduling_eligible: true, owner_on_thread: true, reason: "companion_copied" },
      ...over,
    },
  };
}

/** Fake owner-tasks service: records each handed email; `closed` lists the closed tasks. */
function fakeService(closed = []) {
  const handed = [];
  return {
    handed,
    outsiderReply: async (taskId, sender, text) => {
      if (closed.includes(taskId)) return { ok: false, status: 409, error: `task ${taskId} is closed` };
      handed.push({ taskId, sender, text });
      return { ok: true, status: 200, value: { taskId, unblocked: false } };
    },
    getTask: async (taskId) => ({
      ok: true,
      status: 200,
      value: { taskId, board: "project-other", nextStep: closed.includes(taskId) ? "closed" : "work" },
    }),
  };
}

/** Fake Kanban bridge with one Kanban task. `tenant: "owner"` is the owner-task mark. */
function fakeBridge(taskId, tenant) {
  const task = { task_id: taskId, title: "Meeting with Sam, Dana, and Lee", status: "blocked", body: "the words of the request", tenant };
  const actions = [];
  const bridge = async (payload) => {
    actions.push(payload.action);
    switch (payload.action) {
      case "show":
        return { success: true, task: { ...task } };
      case "append_body":
        task.body += `\n${payload.append}`;
        return { success: true };
      case "comment":
        return { success: true };
      case "unblock":
        task.status = "ready";
        return { success: true, action_taken: "unblocked" };
      default:
        throw new Error(`unexpected Kanban bridge action ${payload.action}`);
    }
  };
  return { bridge, task, actions };
}

const handoffOpts = (filesRoot, taskId, sourcePath, threadId) => ({
  filesRoot,
  projectRoot,
  projectSlug: "other",
  taskId,
  sourcePath,
  messageId: `in-${threadId}`,
  from: `Sam <${SAM}>`,
  summary: "Sam offers Tuesday 9:00 or 14:00.",
});

// ── Requirement "A handoff makes the task the thread holder" ─────────────────────────────────────

// Scenario "Reply to an email that the companion sent from a chat turn".
{
  const filesRoot = newFilesRoot();
  const companionCopy = writeMirror(filesRoot, "th-companion", "reply-1@client.example");
  writeMirror(filesRoot, "th-gmail", "reply-1@client.example");
  // The send left from the chat turn, so its line has no task and the lookup finds nothing.
  appendOutsiderSend(filesRoot, { messageId: "out-chat", threadId: "th-companion", recipients: [SAM] });
  assert.equal(threadHolder(readOutsiderSendRecord(filesRoot), { threadIds: ["th-companion", "th-gmail"] }), null);

  const fake = fakeBridge(TASK, "owner");
  const result = await handoffMailToTrackTask(handoffOpts(filesRoot, TASK, companionCopy, "th-companion"), fake.bridge);
  assert.equal(result.ok, true);
  assert.equal(result.thread_holder, true, "the answer says that the task holds the thread");
  assert.equal(result.evaluation_queued, true, "the work on the task continues with the reply");
  assert.match(THREAD_HOLDER_HANDOFF_NOTE, /task of the owner/);
  assert.match(THREAD_HOLDER_HANDOFF_NOTE, /File the email only/);
  assert.match(THREAD_HOLDER_HANDOFF_NOTE, /no meeting task/);

  const record = readOutsiderSendRecord(filesRoot);
  assert.equal(threadHolder(record, { threadIds: ["th-companion"] }), TASK);
  assert.equal(threadHolder(record, { threadIds: ["th-gmail"] }), TASK, "the other copy of the thread has the same thread holder");
  const line = record.taskLines.find((l) => l.kind === "task_thread");
  assert.deepEqual([...line.thread_ids].sort(), ["th-companion", "th-gmail"]);
  assert.equal(line.owner_task_id, TASK);

  // A second handoff of the same thread writes no second line.
  const size = fs.statSync(path.join(filesRoot, "connectors/_state/outsider-sends.jsonl")).size;
  await handoffMailToTrackTask(handoffOpts(filesRoot, TASK, companionCopy, "th-companion"), fake.bridge);
  assert.equal(fs.statSync(path.join(filesRoot, "connectors/_state/outsider-sends.jsonl")).size, size);
}

// Scenario "Handoff to a track": no thread holder, and the answer is the same as before.
{
  const filesRoot = newFilesRoot();
  const mirror = writeMirror(filesRoot, "th-track", "track-1@client.example");
  const fake = fakeBridge(TRACK, null);
  const result = await handoffMailToTrackTask(handoffOpts(filesRoot, TRACK, mirror, "th-track"), fake.bridge);
  assert.deepEqual(result, { ok: true, evaluation_queued: true });
  assert.equal(threadHolder(readOutsiderSendRecord(filesRoot), { threadIds: ["th-track"] }), null);
  assert.equal(fs.existsSync(path.join(filesRoot, "connectors/_state/outsider-sends.jsonl")), false);
}

// ── Requirement "A thread with a thread holder gets no new meeting task" ─────────────────────────

// Scenario "The ingress worker asks for a meeting task after the handoff", with the real lookup.
{
  const filesRoot = newFilesRoot();
  const mirror = writeMirror(filesRoot, "th-meet", "meet-1@client.example");
  appendTaskThread(filesRoot, { ownerTaskId: TASK, threadIds: ["th-meet"] });
  const service = fakeService();
  assert.deepEqual(
    await openThreadHolder({ filesRoot, projectRoot, threadIds: ["th-meet"], service }),
    { taskId: TASK, board: "project-other" },
  );

  const seen = [];
  const result = await queueSchedulingMeetingTask({
    filesRoot,
    projectRoot,
    messageId: "in-th-meet",
    sourcePath: mirror,
    threadId: "th-meet",
    findThreadHolder: async (threadIds) => {
      seen.push(threadIds);
      return openThreadHolder({ filesRoot, projectRoot, threadIds, service });
    },
  });
  // The function returns before any Kanban bridge call, so board ea-scheduling gets no Kanban task.
  assert.deepEqual(result, { queued: false, reason: "held_by_task", taskId: TASK, board: "project-other" });
  assert.deepEqual(seen, [["th-meet"]]);
  assert.match(HELD_BY_TASK_NOTE, /no meeting task/i);
  assert.match(HELD_BY_TASK_NOTE, /mail_handoff_track_task/);
}

// Scenario "The other copy of the thread": the handoff was on the copy in the inbox of the
// companion, and the meeting task is asked for the other copy. The worker passes no threadId here,
// so the mail mirror gives the thread id.
{
  const filesRoot = newFilesRoot();
  const companionCopy = writeMirror(filesRoot, "th-a", "copy-1@client.example");
  const otherCopy = writeMirror(filesRoot, "th-b", "copy-1@client.example");
  await handoffMailToTrackTask(handoffOpts(filesRoot, TASK, companionCopy, "th-a"), fakeBridge(TASK, "owner").bridge);
  const service = fakeService();
  const result = await queueSchedulingMeetingTask({
    filesRoot,
    projectRoot,
    messageId: "in-th-b",
    sourcePath: otherCopy,
    findThreadHolder: (threadIds) => openThreadHolder({ filesRoot, projectRoot, threadIds, service }),
  });
  assert.equal(result.reason, "held_by_task");
  assert.equal(result.taskId, TASK);
}

// Scenario "The task is closed": a closed task is not a thread holder, so the check stops nothing.
{
  const filesRoot = newFilesRoot();
  appendTaskThread(filesRoot, { ownerTaskId: TASK, threadIds: ["th-closed"] });
  assert.equal(await openThreadHolder({ filesRoot, projectRoot, threadIds: ["th-closed"], service: fakeService([TASK]) }), null);
  // A task that the service does not find holds nothing either.
  const missing = { getTask: async () => ({ ok: false, status: 404, error: "no task" }) };
  assert.equal(await openThreadHolder({ filesRoot, projectRoot, threadIds: ["th-closed"], service: missing }), null);
  assert.equal(await openThreadHolder({ filesRoot, projectRoot, threadIds: ["th-none"], service: fakeService() }), null);
}

// ── Requirement "A later email on a held thread goes to the thread holder" ───────────────────────

const heldBodyChecks = (body) => {
  assert.match(body, new RegExp(`^handed_to_task: ${TASK}$`, "m"));
  assert.match(body, /^scheduling_eligible: false$/m);
  assert.match(body, /^allowed_actions: file$/m);
  assert.doesNotMatch(body, /owner_ok_needed/);
  assert.doesNotMatch(body, /owner-OK question/);
  assert.doesNotMatch(body, /handoff or scheduling_create_meeting_task/);
  assert.doesNotMatch(body, /file-only notice/);
  assert.equal(body.match(/handed_to_task:/g).length, 1, "the body names the task once");
};

// Scenario "Second reply after a handoff".
{
  const filesRoot = newFilesRoot();
  const mirror = writeMirror(filesRoot, "th-second", "second-1@client.example", "Also, Thursday works.");
  appendTaskThread(filesRoot, { ownerTaskId: TASK, threadIds: ["th-second"] });
  const input = ingressInput(filesRoot, "th-second", mirror);
  const service = fakeService();
  const handedTo = await handOutsiderReplyToOwnerTask(input, projectRoot, service);
  assert.equal(handedTo, TASK);
  assert.match(service.handed[0].text, /Thursday works/, "the task has the text of the second reply");
  heldBodyChecks(await buildMailIngressTaskBody(input, null, COMPANION, { threadHolderTaskId: handedTo }));

  // Without a thread holder the same email allows scheduling, as before this change.
  const free = await buildMailIngressTaskBody(input, null, COMPANION);
  assert.match(free, /^allowed_actions: file,schedule$/m);
  assert.match(free, /handoff or scheduling_create_meeting_task/);
  assert.doesNotMatch(free, /handed_to_task/);
}

// Scenario "Reply in the owner Gmail copy of a thread": the send line of the task has the thread id
// of the copy in the inbox of the companion, and the reply arrives in the other copy.
{
  const filesRoot = newFilesRoot();
  writeMirror(filesRoot, "th-sent", "gmail-1@client.example");
  const otherCopy = writeMirror(filesRoot, "th-owner-gmail", "gmail-1@client.example");
  appendOutsiderSend(filesRoot, { messageId: "out-task", threadId: "th-sent", recipients: [SAM], ownerTaskId: TASK });
  const input = ingressInput(filesRoot, "th-owner-gmail", otherCopy);
  const service = fakeService();
  assert.equal(await handOutsiderReplyToOwnerTask(input, projectRoot, service), null, "the copy alone finds no task");
  const scope = await resolveMailCoordinationScope({
    channel: "mail",
    filesRoot,
    threadId: "th-owner-gmail",
    sourcePath: otherCopy,
    projectRoot,
  });
  assert.deepEqual([...scope.threadIds].sort(), ["th-owner-gmail", "th-sent"]);
  const handedTo = await handOutsiderReplyToOwnerTask(input, projectRoot, service, scope.threadIds);
  assert.equal(handedTo, TASK);
  heldBodyChecks(await buildMailIngressTaskBody(input, null, COMPANION, { scope, threadHolderTaskId: handedTo }));
}

// Scenario "An outsider writes on a held thread that is not authorized".
{
  const filesRoot = newFilesRoot();
  const mirror = writeMirror(filesRoot, "th-outsider", "outsider-1@client.example", "Can we meet next week?");
  const input = ingressInput(filesRoot, "th-outsider", mirror, {
    scheduling_hint: false,
    authorization: { agent_authorized: false, scheduling_eligible: false, reason: "outsider_needs_owner_ok" },
  });
  // Without a thread holder the ingress task asks the owner.
  assert.match(await buildMailIngressTaskBody(input, null, COMPANION), /^allowed_actions: file,ask_owner$/m);

  appendTaskThread(filesRoot, { ownerTaskId: TASK, threadIds: ["th-outsider"] });
  const service = fakeService();
  const handedTo = await handOutsiderReplyToOwnerTask(input, projectRoot, service);
  assert.equal(handedTo, TASK);
  assert.match(service.handed[0].text, /Can we meet next week/, "the task has a comment with the text of the email");
  heldBodyChecks(await buildMailIngressTaskBody(input, null, COMPANION, { threadHolderTaskId: handedTo }));
}

// An open meeting task of the thread keeps its handoff line, also when a task holds the thread
// (design.md, non-goals). The registry of coordination scopes names the meeting task here.
{
  const filesRoot = newFilesRoot();
  const mirror = writeMirror(filesRoot, "th-both", "both-1@client.example");
  const input = ingressInput(filesRoot, "th-both", mirror);
  const scope = await resolveMailCoordinationScope({
    channel: "mail",
    filesRoot,
    threadId: "th-both",
    provider: "nylas",
    sourcePath: mirror,
    subject: input.subject,
    from: input.from,
    to: input.to,
    cc: input.cc,
    projectSlug: "other",
    projectRoot,
  });
  await registerCoordination({
    filesRoot,
    scopeId: scope.scopeId,
    capability: "meeting_negotiation",
    board: "ea-scheduling",
    task_id: "t_meeting01",
    channel: "mail",
  });
  const body = await buildMailIngressTaskBody(input, null, COMPANION, { scope, threadHolderTaskId: TASK });
  heldBodyChecks(body);
  assert.match(body, /scheduling_handoff_meeting_task only/);
  assert.match(body, /coordination_note: open meeting_negotiation/);
}

// The owner writes on a held thread: no file-only notice, the task has the email.
{
  const filesRoot = newFilesRoot();
  const mirror = writeMirror(filesRoot, "th-owner", "owner-1@example.com");
  fs.mkdirSync(path.join(projectRoot, ".joshu", "nylas"), { recursive: true });
  fs.writeFileSync(path.join(projectRoot, ".joshu", "nylas", "profile.json"), JSON.stringify({ primaryWorkEmail: OWNER }));
  const input = {
    ...ingressInput(filesRoot, "th-owner", mirror, {
      scheduling_hint: false,
      authorization: { agent_authorized: true, scheduling_eligible: false, reason: "owner_wrote" },
    }),
    from: `Maya <${OWNER}>`,
    accountEmail: OWNER,
  };
  heldBodyChecks(await buildMailIngressTaskBody(input, null, COMPANION, { threadHolderTaskId: TASK }));
}

// A closed task gets no email, and the ingress task is as before this change.
{
  const filesRoot = newFilesRoot();
  const mirror = writeMirror(filesRoot, "th-done", "done-1@client.example");
  appendTaskThread(filesRoot, { ownerTaskId: TASK, threadIds: ["th-done"] });
  const input = ingressInput(filesRoot, "th-done", mirror);
  assert.equal(await handOutsiderReplyToOwnerTask(input, projectRoot, fakeService([TASK])), null);
}

// The whole path of the fault of 2026-12-17, through queueMailIngressTask: the corrected email left
// from a chat turn, the first reply allowed scheduling, the mail worker handed it to the task, and
// from then on the thread has one worker.
{
  const filesRoot = newFilesRoot();
  const created = [];
  const ingressBridge = async (payload) => {
    if (payload.action === "create") {
      created.push(payload);
      return { success: true, task_id: `t_ingress${created.length}`, action_taken: "created" };
    }
    return { success: true };
  };
  const service = fakeService();
  const deps = { bridge: ingressBridge, ownerTasks: service };
  appendOutsiderSend(filesRoot, { messageId: "out-chat", threadId: "th-path", recipients: [SAM] });

  // The first reply: no task is known for the thread, so the ingress task allows scheduling.
  const mirror = writeMirror(filesRoot, "th-path", "path-1@client.example");
  const first = await queueMailIngressTask({ ...ingressInput(filesRoot, "th-path", mirror), messageId: "in-1" }, deps);
  assert.equal(first.queued, true);
  assert.equal(created[0].board, "ea-mail-ingress");
  assert.match(created[0].body, /^allowed_actions: file,schedule$/m);
  assert.doesNotMatch(created[0].body, /handed_to_task/);
  assert.equal(service.handed.length, 0);

  // The mail worker finds the task in the track list and hands the reply to it.
  const handed = await handoffMailToTrackTask(handoffOpts(filesRoot, TASK, mirror, "th-path"), fakeBridge(TASK, "owner").bridge);
  assert.equal(handed.thread_holder, true);

  // The same worker then asks for a meeting task, as on 2026-12-17: Joshu makes none.
  const meeting = await queueSchedulingMeetingTask({
    filesRoot,
    projectRoot,
    messageId: "in-1",
    sourcePath: mirror,
    threadId: "th-path",
    findThreadHolder: (threadIds) => openThreadHolder({ filesRoot, projectRoot, threadIds, service }),
  });
  assert.equal(meeting.reason, "held_by_task");
  assert.equal(meeting.taskId, TASK);

  // The second reply goes to the task, and its ingress task allows filing only.
  writeMirror(filesRoot, "th-path", "path-2@client.example", "Dana can do 14:00 too.");
  const second = await queueMailIngressTask({ ...ingressInput(filesRoot, "th-path", mirror), messageId: "in-2" }, deps);
  assert.equal(second.queued, true);
  assert.equal(service.handed.length, 1);
  assert.equal(service.handed[0].taskId, TASK);
  assert.match(service.handed[0].text, /Dana can do 14:00 too/);
  heldBodyChecks(created[1].body);
}

// The two tools of the mail worker say what the answers mean, and skill ea-mail-ingress has the rule.
{
  const src = fs.readFileSync(new URL("./joshu-connectors-mcp-http-server.mjs", import.meta.url), "utf8");
  const handoffText = toolDescription(src, "mail_handoff_track_task");
  assert.match(handoffText, /thread_holder: true/);
  assert.match(handoffText, /file the email only/);
  assert.match(handoffText, /no meeting task/);
  const meetingText = toolDescription(src, "scheduling_create_meeting_task");
  assert.match(meetingText, /held_by_task/);
  assert.match(meetingText, /make no meeting task/);
  assert.match(meetingText, /mail_handoff_track_task/);

  const skill = fs.readFileSync(
    new URL("../integrations/hermes/skills/executive-assistant/ea-mail-ingress/SKILL.md", import.meta.url),
    "utf8",
  );
  assert.match(skill, /thread_holder: true/);
  assert.match(skill, /held_by_task/);
  assert.match(skill, /handed_to_task/);
}

/** The description of one tool in the source of the connectors MCP. */
function toolDescription(src, name) {
  const at = src.indexOf(`name: "${name}",`);
  assert.ok(at > 0, `tool ${name} is in the connectors MCP`);
  const m = /description:\s*\n?\s*"((?:[^"\\]|\\.)*)"/.exec(src.slice(at));
  assert.ok(m, `tool ${name} has a description`);
  return m[1];
}

console.log("thread holder tests passed");
