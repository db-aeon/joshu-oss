/**
 * Mail authorization of the send route of the companion mailbox (spec mail-agent-authorization).
 *
 * - Mail to the owner only (for example an owner-OK question) is always allowed and never
 *   counts as a send to an outsider.
 * - A reply to an outsider (a send that names a thread with `replyToMessageId` or
 *   `sourcePath`) needs an authorized thread.
 * - After the send, the outsider send record remembers each send to an outsider, and each
 *   owner-OK question on a thread that is not authorized.
 * - An owner-OK question (`ownerOkQuestion`) is checked at send time: the ingress card that
 *   asked for it can be out of date, so the thread may be authorized by now, or another
 *   worker may have asked already. The send route then claims the question for the whole matter
 *   right before it sends (src/ea/ownerOkQuestionClaim.ts).
 */
import {
  readMailMirrorFrontmatter,
  resolveOutboundMailAuthorization,
  resolveOwnerEmails,
} from "../ea/agentAuthorization.js";
import {
  appendOutsiderSend,
  appendOwnerOkQuestion,
  ensureOutsiderSendRecordStarted,
  ownerOkQuestionSent,
  readOutsiderSendRecord,
} from "../ea/outsiderSendRecord.js";
import { OWNER_OK_ALREADY_SENT } from "../ea/ownerOkQuestionClaim.js";

/** Refusal of an owner-OK question that is no longer needed (spec mail-agent-authorization). */
export const OWNER_OK_NOT_NEEDED = "owner_ok_not_needed";

export type CompanionSendAuthorization =
  | {
      allowed: false;
      reason: string;
      /** Set when an owner-OK question was refused because it is no longer needed. */
      ownerOkNotNeeded?: true;
    }
  | {
      allowed: true;
      /** Recipients that are not addresses of the owner. Empty for mail to the owner only. */
      outsiderRecipients: string[];
      /** Thread id of an owner-OK question: owner-only mail on a thread that is not authorized. */
      ownerOkQuestionThreadId?: string;
      /** Set when the worker marked the email as an owner-OK question: the send needs a claim. */
      needsOwnerOkClaim?: true;
    };

export async function authorizeCompanionSend(input: {
  projectRoot: string;
  filesRoot: string | null;
  recipients: string[];
  replyToMessageId?: string;
  sourcePath?: string;
  /** The owner wrote the email in jMail; the owner needs no authorization. */
  ownerSentFromJmail: boolean;
  /** The ea-mail-ingress worker marks its owner-OK question so that it is checked at send time. */
  ownerOkQuestion?: boolean;
}): Promise<CompanionSendAuthorization> {
  const ownerEmails = resolveOwnerEmails(input.projectRoot);
  const outsiderRecipients = input.recipients
    .map((email) => email.trim().toLowerCase())
    .filter((email) => email && !ownerEmails.has(email));
  if (input.ownerSentFromJmail || (!input.replyToMessageId && !input.sourcePath)) {
    return { allowed: true, outsiderRecipients };
  }

  const auth = await resolveOutboundMailAuthorization({
    filesRoot: input.filesRoot,
    projectRoot: input.projectRoot,
    replyToMessageId: input.replyToMessageId,
    sourcePath: input.sourcePath,
  });
  const ownerOkQuestion = Boolean(input.ownerOkQuestion) && outsiderRecipients.length === 0;
  if (auth?.agent_authorized) {
    if (ownerOkQuestion) return { allowed: false, reason: auth.reason, ownerOkNotNeeded: true };
    return { allowed: true, outsiderRecipients };
  }
  if (outsiderRecipients.length > 0) {
    return { allowed: false, reason: auth?.reason ?? "not_copied_or_delegated" };
  }
  const ownerOkQuestionThreadId =
    input.sourcePath && input.filesRoot
      ? (await readMailMirrorFrontmatter(input.filesRoot, input.sourcePath))?.thread_id
      : undefined;
  if (ownerOkQuestion && ownerOkQuestionSent(readOutsiderSendRecord(input.filesRoot), ownerOkQuestionThreadId)) {
    return { allowed: false, reason: OWNER_OK_ALREADY_SENT, ownerOkNotNeeded: true };
  }
  return {
    allowed: true,
    outsiderRecipients,
    ...(ownerOkQuestionThreadId ? { ownerOkQuestionThreadId } : {}),
    ...(ownerOkQuestion && ownerOkQuestionThreadId ? { needsOwnerOkClaim: true as const } : {}),
  };
}

/** Write the outsider send record after a send. A failure is logged, never thrown. */
export async function recordCompanionSend(input: {
  filesRoot: string | null;
  sendAuth: CompanionSendAuthorization;
  messageId: string;
  replyToMessageId?: string;
  sourcePath?: string;
  subject: string;
  /** The task of the owner whose worker sent the email, when the sender is such a worker. */
  ownerTaskId?: string;
  /** Threads of the matter of a claimed owner-OK question. */
  matterThreadIds?: string[];
}): Promise<void> {
  const { filesRoot, sendAuth } = input;
  if (!filesRoot || !sendAuth.allowed) return;
  try {
    if (sendAuth.outsiderRecipients.length > 0) {
      const threadId = input.sourcePath
        ? (await readMailMirrorFrontmatter(filesRoot, input.sourcePath))?.thread_id
        : undefined;
      appendOutsiderSend(filesRoot, {
        messageId: input.messageId,
        threadId,
        replyToMessageId: input.replyToMessageId,
        subject: input.subject,
        recipients: sendAuth.outsiderRecipients,
        ...(input.ownerTaskId ? { ownerTaskId: input.ownerTaskId } : {}),
      });
    } else if (sendAuth.ownerOkQuestionThreadId) {
      appendOwnerOkQuestion(filesRoot, {
        threadId: sendAuth.ownerOkQuestionThreadId,
        sourcePath: input.sourcePath,
        matterThreadIds: input.matterThreadIds,
      });
    } else {
      ensureOutsiderSendRecordStarted(filesRoot);
    }
  } catch (err) {
    console.warn(`[nylas-send] outsider send record: ${(err as Error).message}`);
  }
}
