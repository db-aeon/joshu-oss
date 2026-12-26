/**
 * Outsider send record: the box remembers each email that the companion sent to somebody
 * other than the owner, each owner-OK question it sent, and each mail thread that a mail worker
 * handed to a task of the owner. Mail authorization reads it to
 * know whether the companion already wrote to an outsider on a thread, because the text and
 * the metadata of a mail mirror do not tell who received an earlier message of the companion.
 *
 * File: `<files>/connectors/_state/outsider-sends.jsonl`, one JSON object per line. The first
 * line has `kind: "start"`; a message of the companion older than that line counts as proven
 * (migration rule for threads from before the record existed).
 */
import fs from "node:fs";
import path from "node:path";
import { connectorStatePath } from "../connectors/paths.js";
import type { MailThreadMessageMeta } from "../connectors/mirror.js";
import { normalizeMailSubjectForThreadCompare } from "../nylas/replySubject.js";
import { parseEmailAddress } from "./schedulingTypes.js";

export const OUTSIDER_SEND_RECORD_FILE = "outsider-sends.jsonl";

type StartLine = { kind: "start"; started_at: string };
type OutsiderSendLine = {
  kind: "outsider_send";
  at: string;
  message_id?: string;
  thread_id?: string;
  reply_to_message_id?: string;
  subject_key?: string;
  recipients: string[];
  /** The task of the owner whose worker sent the email (change owner-email-companion-turn). */
  owner_task_id?: string;
};
export type OwnerOkQuestionLine = {
  kind: "owner_ok_question";
  at: string;
  thread_id: string;
  /** Mail mirror of the thread; the claim reads from it whether the owner answered. */
  source_path?: string;
  /** Threads of the matter (ownerOkQuestionClaim.ts). Missing on an email that was not claimed. */
  matter_thread_ids?: string[];
};
/**
 * A mail worker handed an email of these threads to a task of the owner, so the task is the thread
 * holder (openspec/glossary.md). `thread_ids` has the thread id of each copy of the thread.
 */
export type TaskThreadLine = {
  kind: "task_thread";
  at: string;
  owner_task_id: string;
  thread_ids: string[];
};
type RecordLine = StartLine | OutsiderSendLine | OwnerOkQuestionLine | TaskThreadLine;

export type OutsiderSendRecord = {
  /** Epoch milliseconds of the start line; null when the box has sent nothing since the release. */
  startedAt: number | null;
  sends: OutsiderSendLine[];
  ownerOkThreads: Set<string>;
  ownerOkQuestions: OwnerOkQuestionLine[];
  /** The lines that name a task for a thread, in the order of the file: sends of a task and handed threads. */
  taskLines: Array<OutsiderSendLine | TaskThreadLine>;
};

export type MailThreadFacts = {
  threadId?: string;
  subject?: string;
  messages?: MailThreadMessageMeta[];
};

export function outsiderSendRecordPath(filesRoot: string): string {
  return connectorStatePath(filesRoot, OUTSIDER_SEND_RECORD_FILE);
}

export function readOutsiderSendRecord(filesRoot: string | null | undefined): OutsiderSendRecord {
  const record: OutsiderSendRecord = {
    startedAt: null,
    sends: [],
    ownerOkThreads: new Set(),
    ownerOkQuestions: [],
    taskLines: [],
  };
  if (!filesRoot) return record;
  let raw: string;
  try {
    raw = fs.readFileSync(outsiderSendRecordPath(filesRoot), "utf8");
  } catch {
    return record;
  }
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let parsed: RecordLine;
    try {
      parsed = JSON.parse(line) as RecordLine;
    } catch {
      continue;
    }
    if (parsed.kind === "start" && record.startedAt === null) {
      const t = Date.parse(parsed.started_at);
      if (Number.isFinite(t)) record.startedAt = t;
    } else if (parsed.kind === "outsider_send") {
      record.sends.push(parsed);
      if (parsed.owner_task_id) record.taskLines.push(parsed);
    } else if (parsed.kind === "task_thread") {
      if (parsed.owner_task_id && Array.isArray(parsed.thread_ids)) record.taskLines.push(parsed);
    } else if (parsed.kind === "owner_ok_question" && parsed.thread_id) {
      record.ownerOkThreads.add(parsed.thread_id);
      record.ownerOkQuestions.push(parsed);
    }
  }
  return record;
}

function appendLine(filesRoot: string, line: RecordLine): void {
  const file = outsiderSendRecordPath(filesRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(line)}\n`, { mode: 0o600 });
}

/** Write the start line once. The send route calls this before each send. */
export function ensureOutsiderSendRecordStarted(filesRoot: string, now = new Date()): void {
  if (fs.existsSync(outsiderSendRecordPath(filesRoot))) return;
  appendLine(filesRoot, { kind: "start", started_at: now.toISOString() });
}

export function subjectKey(subject: string | undefined): string | undefined {
  const key = normalizeMailSubjectForThreadCompare(subject ?? "").toLowerCase();
  return key || undefined;
}

export function appendOutsiderSend(
  filesRoot: string,
  input: {
    messageId?: string;
    threadId?: string;
    replyToMessageId?: string;
    subject?: string;
    recipients: string[];
    ownerTaskId?: string;
  },
  now = new Date(),
): void {
  ensureOutsiderSendRecordStarted(filesRoot, now);
  appendLine(filesRoot, {
    kind: "outsider_send",
    at: now.toISOString(),
    ...(input.messageId ? { message_id: input.messageId } : {}),
    ...(input.threadId ? { thread_id: input.threadId } : {}),
    ...(input.replyToMessageId ? { reply_to_message_id: input.replyToMessageId } : {}),
    ...(subjectKey(input.subject) ? { subject_key: subjectKey(input.subject) } : {}),
    recipients: input.recipients.map((r) => r.toLowerCase()),
    ...(input.ownerTaskId ? { owner_task_id: input.ownerTaskId } : {}),
  });
}

/**
 * The task that the record names for a mail thread, or null. The caller asks the owner-tasks service
 * whether that task is open: only an open task is the thread holder (openspec/glossary.md).
 *
 * A send of a task counts when its thread id is one of the thread ids, or when its message id or the
 * message it replied to is a message of the thread (a send without a mail mirror has no thread id
 * when it leaves). A handed thread counts when one of its thread ids is one of the thread ids. Pass
 * the thread id of each copy of the thread: the copy in owner Gmail and the copy in the inbox of the
 * companion have different ids. The latest such line wins.
 */
export function threadHolder(
  record: OutsiderSendRecord,
  thread: { threadIds?: Array<string | undefined>; messageIds?: string[] },
): string | null {
  const threadIds = new Set((thread.threadIds ?? []).map((id) => id?.trim()).filter(Boolean) as string[]);
  const messageIds = new Set((thread.messageIds ?? []).filter(Boolean));
  for (let i = record.taskLines.length - 1; i >= 0; i -= 1) {
    const line = record.taskLines[i]!;
    if (!line.owner_task_id) continue;
    if (line.kind === "task_thread") {
      if (line.thread_ids.some((id) => threadIds.has(id))) return line.owner_task_id;
      continue;
    }
    const sameThread = Boolean(line.thread_id && threadIds.has(line.thread_id));
    const ownMessage = Boolean(line.message_id && messageIds.has(line.message_id));
    const repliedTo = Boolean(line.reply_to_message_id && messageIds.has(line.reply_to_message_id));
    if (sameThread || ownMessage || repliedTo) return line.owner_task_id;
  }
  return null;
}

/**
 * Record that a mail worker handed an email of these threads to a task of the owner. Writes nothing
 * when the record already names this task for each of the thread ids.
 */
export function appendTaskThread(
  filesRoot: string,
  input: { ownerTaskId: string; threadIds: Array<string | undefined> },
  now = new Date(),
): boolean {
  const ownerTaskId = input.ownerTaskId.trim();
  const threadIds = [...new Set(input.threadIds.map((id) => id?.trim()).filter(Boolean) as string[])];
  if (!ownerTaskId || threadIds.length === 0) return false;
  const record = readOutsiderSendRecord(filesRoot);
  if (threadIds.every((id) => threadHolder(record, { threadIds: [id] }) === ownerTaskId)) return false;
  ensureOutsiderSendRecordStarted(filesRoot, now);
  appendLine(filesRoot, { kind: "task_thread", at: now.toISOString(), owner_task_id: ownerTaskId, thread_ids: threadIds });
  return true;
}

export function appendOwnerOkQuestion(
  filesRoot: string,
  input: { threadId: string; sourcePath?: string; matterThreadIds?: string[] },
  now = new Date(),
): void {
  ensureOutsiderSendRecordStarted(filesRoot, now);
  appendLine(filesRoot, {
    kind: "owner_ok_question",
    at: now.toISOString(),
    thread_id: input.threadId,
    ...(input.sourcePath ? { source_path: input.sourcePath } : {}),
    ...(input.matterThreadIds ? { matter_thread_ids: input.matterThreadIds } : {}),
  });
}

export function ownerOkQuestionSent(record: OutsiderSendRecord, threadId: string | undefined): boolean {
  return Boolean(threadId && record.ownerOkThreads.has(threadId));
}

/**
 * True when the record proves that the companion already sent an email on this thread to
 * somebody other than the owner. Proof: a recorded send whose message id is in the thread,
 * whose source thread id is this thread, or whose subject matches and whose recipients
 * include the sender of the triggering email (the owner Gmail copy of a thread has other
 * message ids than the companion mailbox). A message of the companion older than the start
 * line also counts.
 */
export function companionWroteToOutsider(input: {
  record: OutsiderSendRecord;
  thread: MailThreadFacts;
  triggerFrom?: string;
  isCompanion: (from: string | undefined) => boolean;
}): boolean {
  const { record, thread } = input;
  const messages = thread.messages ?? [];
  const messageIds = new Set(messages.map((m) => m.id).filter(Boolean));
  const triggerAddr = parseEmailAddress(input.triggerFrom);
  const threadSubject = subjectKey(thread.subject);
  for (const send of record.sends) {
    if (send.message_id && messageIds.has(send.message_id)) return true;
    if (send.reply_to_message_id && messageIds.has(send.reply_to_message_id)) return true;
    if (send.thread_id && thread.threadId && send.thread_id === thread.threadId) return true;
    if (
      triggerAddr &&
      threadSubject &&
      send.subject_key === threadSubject &&
      send.recipients.includes(triggerAddr)
    ) {
      return true;
    }
  }
  for (const m of messages) {
    if (!input.isCompanion(m.from)) continue;
    if (record.startedAt === null) return true;
    const t = m.date ? Date.parse(m.date) : Number.NaN;
    if (Number.isFinite(t) && t < record.startedAt) return true;
  }
  return false;
}
