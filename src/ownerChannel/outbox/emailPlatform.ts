/**
 * Owner emails to Hermes platform `joshu_email` (change owner-email-companion-turn, design decisions 1
 * to 3). The mail sync hands each email of the owner to the companion alone to the listener of plugin
 * joshu-owner-projects, as one companion turn in the owner email chat of its thread (chat id = the id
 * of the email thread). Before the post, the email goes to a small pending file, keyed by message id;
 * it leaves the file when the listener took it. An email that waits longer than
 * OWNER_EMAIL_FALLBACK_MS goes to mail ingress instead, so the owner gets the file-only notice.
 *
 * The thread file keeps, for each owner email chat, the latest email of the owner and the subject, so
 * the `send` of `joshu_email` replies to that email in the same thread.
 */
import path from "node:path";

import { ownerProjectsStateDir } from "../../ownerTasks/paths.js";
import {
  changePendingFile,
  postToOwnerListener,
  readPendingFile,
  type SmsPlatformDeps,
} from "./smsPlatform.js";

export const PLATFORM_EMAIL = "joshu_email";
/** An email that the listener did not take within this time goes to mail ingress (design, Risks). */
export const OWNER_EMAIL_FALLBACK_MS = 60 * 60_000;
/** The body of the email in the turn: the latest message without the quoted earlier messages. */
export const OWNER_EMAIL_BODY_MAX_CHARS = 8000;
/** The thread file keeps the latest threads only. */
const MAX_THREADS = 500;

/** What mail ingress needs to file the email when the turn cannot run (the fallback). */
export type OwnerEmailMirrorRef = {
  filesRoot: string;
  provider: string;
  threadId: string;
  accountKey?: string;
  sourcePath: string;
  subject?: string;
  from?: string;
  to?: string[];
  cc?: string[];
  bcc?: string[];
  accountEmail?: string;
  receivedAt?: string;
  messageId?: string;
  rfcMessageId?: string;
};

export type OwnerEmailInbound = {
  threadId: string;
  messageId: string;
  subject: string;
  /** The text of the turn: the thread block and the body of the email. */
  text: string;
  mirror: OwnerEmailMirrorRef;
};

type PendingEmail = OwnerEmailInbound & { receivedAt: string; tries: number };

export type OwnerEmailThread = {
  threadId: string;
  /** The provider message id of the latest email of the owner in the thread. */
  latestMessageId: string;
  subject: string;
  provider: string;
  sourcePath: string;
  at: string;
};

export type EmailPlatformDeps = SmsPlatformDeps & {
  threadFile?: string;
  now?: () => number;
  /** File an email that waited too long through mail ingress (production: triageStub). */
  fallback?: (mirror: OwnerEmailMirrorRef) => Promise<void>;
};

export function ownerEmailPendingPath(projectRoot = process.cwd()): string {
  return path.join(ownerProjectsStateDir(projectRoot), "email-inbound-pending.json");
}

export function ownerEmailThreadsPath(projectRoot = process.cwd()): string {
  return path.join(ownerProjectsStateDir(projectRoot), "email-threads.json");
}

/** The latest email of the owner in an owner email chat, or null when the box has none. */
export async function readOwnerEmailThread(
  projectRoot: string,
  threadId: string,
  deps: Pick<EmailPlatformDeps, "threadFile"> = {},
): Promise<OwnerEmailThread | null> {
  const id = threadId.trim();
  if (!id) return null;
  const threads = await readPendingFile<OwnerEmailThread>(deps.threadFile ?? ownerEmailThreadsPath(projectRoot));
  return threads.find((t) => t.threadId === id) ?? null;
}

async function rememberThread(projectRoot: string, message: OwnerEmailInbound, deps: EmailPlatformDeps): Promise<void> {
  const file = deps.threadFile ?? ownerEmailThreadsPath(projectRoot);
  const at = new Date((deps.now ?? Date.now)()).toISOString();
  await changePendingFile<OwnerEmailThread>(file, (threads) => {
    const rest = threads.filter((t) => t.threadId !== message.threadId);
    const entry: OwnerEmailThread = {
      threadId: message.threadId,
      latestMessageId: message.messageId,
      subject: message.subject,
      provider: message.mirror.provider,
      sourcePath: message.mirror.sourcePath,
      at,
    };
    return [...rest, entry].slice(-MAX_THREADS);
  });
}

/** The subject of a reply in a thread: "Re: " once. */
export function replySubject(subject: string): string {
  const s = subject.trim() || "Your email";
  return /^re:/i.test(s) ? s : `Re: ${s}`;
}

/**
 * The thread block of an owner email chat (glossary term "Thread block"), in front of the body of the
 * email. It holds what the companion needs to file, to start a task with the right origin, and to
 * start the meeting steps.
 */
export function ownerEmailTurnText(input: {
  threadId: string;
  messageId: string;
  provider: string;
  sourcePath: string;
  subject: string;
  from?: string;
  to?: string[];
  cc?: string[];
  attachments?: string[];
  ownerOkQuestionOpen?: boolean;
  body: string;
}): string {
  const lines = [
    "[Email from the owner to you alone. Your reply goes to the owner as a reply in this email thread.]",
    `Subject: ${input.subject || "(no subject)"}`,
    ...(input.from ? [`From: ${input.from}`] : []),
    ...(input.to?.length ? [`To: ${input.to.join(", ")}`] : []),
    ...(input.cc?.length ? [`CC: ${input.cc.join(", ")}`] : []),
    `Thread id: ${input.threadId}`,
    `Message id: ${input.messageId}`,
    `Provider: ${input.provider}`,
    `Mail mirror: ${input.sourcePath}`,
  ];
  if (input.attachments?.length) {
    lines.push(`Attachments: ${input.attachments.join(", ")} (read them through the mail mirror)`);
  }
  if (input.ownerOkQuestionOpen) {
    lines.push(
      "Open owner-OK question: you asked the owner on this thread whether to set up a meeting that another " +
        "person asked for. When this email says yes, call scheduling_create_meeting_task with this message id, " +
        "thread id, provider, and mail mirror.",
    );
  }
  lines.push("[End of the email facts]", "", input.body.trim());
  return lines.join("\n");
}

function listenerPayload(item: OwnerEmailInbound): Record<string, string> {
  return {
    platform: PLATFORM_EMAIL,
    chat_id: item.threadId,
    user_id: "owner",
    text: item.text,
    message_id: item.messageId,
  };
}

let flushChain: Promise<unknown> = Promise.resolve();

/**
 * Post every pending email in order; stop at the first that the listener does not take. An email
 * that waited longer than OWNER_EMAIL_FALLBACK_MS goes to the fallback and leaves the file.
 */
export function flushOwnerEmailPending(
  projectRoot = process.cwd(),
  deps: EmailPlatformDeps = {},
): Promise<{ posted: number; fellBack: number; remaining: number; left: PendingEmail[] }> {
  const run = flushChain.then(() => flushUnlocked(projectRoot, deps));
  flushChain = run.catch(() => undefined);
  return run;
}

async function flushUnlocked(
  projectRoot: string,
  deps: EmailPlatformDeps,
): Promise<{ posted: number; fellBack: number; remaining: number; left: PendingEmail[] }> {
  const file = deps.pendingFile ?? ownerEmailPendingPath(projectRoot);
  const now = (deps.now ?? Date.now)();
  const items = await readPendingFile<PendingEmail>(file);
  const done = new Set<string>();
  let posted = 0;
  let fellBack = 0;
  let blocked = false;
  for (const item of items) {
    const waited = now - Date.parse(item.receivedAt);
    if (!blocked && (await postToOwnerListener(listenerPayload(item), deps))) {
      done.add(item.messageId);
      posted += 1;
      continue;
    }
    blocked = true;
    if (waited >= OWNER_EMAIL_FALLBACK_MS && deps.fallback) {
      try {
        await deps.fallback(item.mirror);
        done.add(item.messageId);
        fellBack += 1;
        console.warn(`[owner-email] joshu_email did not take thread=${item.threadId} in time; filed through mail ingress`);
      } catch (error) {
        console.warn(`[owner-email] fallback failed for thread=${item.threadId}: ${(error as Error).message}`);
      }
    }
  }
  const left = await changePendingFile<PendingEmail>(file, (current) =>
    current
      .filter((item) => !done.has(item.messageId))
      .map((item) => (items.some((i) => i.messageId === item.messageId) ? { ...item, tries: item.tries + 1 } : item)),
  );
  if (posted > 0) console.info(`[owner-email] posted ${posted} owner email(s) to joshu_email`);
  return { posted, fellBack, remaining: left.length, left };
}

/**
 * File every waiting owner email through mail ingress (the rollback: switch JOSHU_OWNER_PROJECTS
 * turned off while emails waited for joshu_email). An email whose filing fails stays in the file.
 */
export async function drainOwnerEmailPending(
  projectRoot = process.cwd(),
  deps: EmailPlatformDeps = {},
): Promise<{ filed: number; remaining: number }> {
  const file = deps.pendingFile ?? ownerEmailPendingPath(projectRoot);
  const items = await readPendingFile<PendingEmail>(file);
  if (items.length === 0 || !deps.fallback) return { filed: 0, remaining: items.length };
  const done = new Set<string>();
  for (const item of items) {
    try {
      await deps.fallback(item.mirror);
      done.add(item.messageId);
    } catch (error) {
      console.warn(`[owner-email] rollback filing failed for thread=${item.threadId}: ${(error as Error).message}`);
    }
  }
  const left = await changePendingFile<PendingEmail>(file, (current) => current.filter((item) => !done.has(item.messageId)));
  if (done.size > 0) console.info(`[owner-email] switch off: filed ${done.size} waiting owner email(s) through mail ingress`);
  return { filed: done.size, remaining: left.length };
}

/**
 * Hand one owner email to joshu_email. The email waits in the pending file until the listener took it;
 * a second sync of the same message adds nothing. Returns whether the listener took it now.
 */
export async function forwardOwnerEmail(
  message: OwnerEmailInbound,
  projectRoot = process.cwd(),
  deps: EmailPlatformDeps = {},
): Promise<{ delivered: boolean; duplicate: boolean }> {
  const file = deps.pendingFile ?? ownerEmailPendingPath(projectRoot);
  const receivedAt = new Date((deps.now ?? Date.now)()).toISOString();
  // The thread file keeps the latest email of each thread that the box handed on: the same message
  // from a second sync (or the Gmail copy of the email) starts no second turn.
  const known = await readOwnerEmailThread(projectRoot, message.threadId, deps);
  if (known?.latestMessageId === message.messageId) {
    const pending = await readPendingFile<PendingEmail>(file);
    return { delivered: !pending.some((item) => item.messageId === message.messageId), duplicate: true };
  }
  let duplicate = false;
  await changePendingFile<PendingEmail>(file, (items) => {
    if (items.some((item) => item.messageId === message.messageId)) {
      duplicate = true;
      return items;
    }
    return [...items, { ...message, receivedAt, tries: 0 }];
  });
  if (!duplicate) await rememberThread(projectRoot, message, deps);
  const flushed = await flushOwnerEmailPending(projectRoot, deps);
  const delivered = !flushed.left.some((item) => item.messageId === message.messageId);
  if (!delivered) console.warn(`[owner-email] joshu_email listener did not take thread=${message.threadId}; kept for a retry`);
  return { delivered, duplicate };
}

/** Plain text of a companion turn as the HTML body of an email: escaped, with line breaks kept. */
export function plainTextEmailHtml(text: string): string {
  const escaped = text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  return escaped
    .split(/\n{2,}/)
    .map((paragraph) => `<p>${paragraph.replace(/\n/g, "<br>")}</p>`)
    .join("\n");
}
