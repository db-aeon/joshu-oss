/**
 * The hand-off of an email of the owner to the companion alone to a companion turn on the Hermes
 * gateway (change owner-email-companion-turn, design decision 1). The mail sync calls it after the
 * stale check and the dedup check, before the classifier. A pure acknowledgement gets no turn and is
 * only written to the owner message record: Hermes runs a turn for every message it gets, so a skip
 * before the gateway is the only way to send no reply.
 */
import { isPureAckOrEmptyBody } from "../connectors/emailReplyQuotes.js";
import { readLatestMessageBody } from "../connectors/mirrorBodyPreview.js";
import { recordOwnerMessage } from "../ownerChannel/outbox/recordWriters.js";
import {
  forwardOwnerEmail,
  OWNER_EMAIL_BODY_MAX_CHARS,
  ownerEmailTurnText,
  type EmailPlatformDeps,
  type OwnerEmailInbound,
} from "../ownerChannel/outbox/emailPlatform.js";
import { readMailMirrorFrontmatter } from "./agentAuthorization.js";
import { ownerOkQuestionSent, readOutsiderSendRecord } from "./outsiderSendRecord.js";
import type { AfterMirrorThreadInput } from "./triageTypes.js";

const FORWARD_SUBJECT_RE = /^\s*(?:fwd?|fw)\s*:/i;

export type OwnerEmailTurnOutcome = "turn" | "acknowledgement";

/** The names of the attachments of the latest message of the mirror. */
async function latestAttachmentNames(input: AfterMirrorThreadInput): Promise<string[]> {
  const fm = await readMailMirrorFrontmatter(input.filesRoot, input.sourcePath);
  const messages = fm?.thread_messages ?? [];
  const latest = messages.find((m) => m.id === input.messageId) ?? messages[messages.length - 1];
  return (latest?.attachments ?? []).map((a) => a.filename).filter(Boolean);
}

/** Hand the email to platform joshu_email, or record it only when it is a pure acknowledgement. */
export async function handOwnerEmailToCompanionTurn(
  input: AfterMirrorThreadInput,
  latestMessageId: string,
  deps: EmailPlatformDeps = {},
): Promise<OwnerEmailTurnOutcome> {
  const projectRoot = input.projectRoot ?? process.cwd();
  const subject = input.subject?.trim() ?? "";
  const isForward = FORWARD_SUBJECT_RE.test(subject);
  const body = await readLatestMessageBody(input.filesRoot, input.sourcePath, {
    keepQuotes: isForward,
    maxChars: OWNER_EMAIL_BODY_MAX_CHARS,
  });
  const attachments = await latestAttachmentNames(input);
  const record = {
    channel: "email" as const,
    direction: "in" as const,
    chat: input.threadId,
    thread: input.threadId,
    text: body || subject || "(email)",
  };

  if (!isForward && attachments.length === 0 && isPureAckOrEmptyBody(body)) {
    await recordOwnerMessage(projectRoot, record);
    console.info(`[owner-email] acknowledgement ${input.provider}/${input.threadId}: no turn`);
    return "acknowledgement";
  }

  const message: OwnerEmailInbound = {
    threadId: input.threadId,
    messageId: latestMessageId,
    subject,
    text: ownerEmailTurnText({
      threadId: input.threadId,
      messageId: latestMessageId,
      provider: input.provider,
      sourcePath: input.sourcePath,
      subject,
      from: input.from,
      to: input.to,
      cc: input.cc,
      attachments,
      ownerOkQuestionOpen: ownerOkQuestionSent(readOutsiderSendRecord(input.filesRoot), input.threadId),
      body,
    }),
    mirror: {
      filesRoot: input.filesRoot,
      provider: input.provider,
      threadId: input.threadId,
      ...(input.accountKey ? { accountKey: input.accountKey } : {}),
      sourcePath: input.sourcePath,
      subject,
      from: input.from,
      to: input.to,
      cc: input.cc,
      bcc: input.bcc,
      accountEmail: input.accountEmail,
      receivedAt: input.receivedAt,
      messageId: latestMessageId,
      rfcMessageId: input.rfcMessageId,
    },
  };
  await recordOwnerMessage(projectRoot, record);
  const forwarded = await forwardOwnerEmail(message, projectRoot, deps);
  console.info(
    `[owner-email] ${input.provider}/${input.threadId} to joshu_email ` +
      `(${forwarded.duplicate ? "already pending" : forwarded.delivered ? "taken" : "waiting for the listener"})`,
  );
  return "turn";
}
