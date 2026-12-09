import { readFile } from "node:fs/promises";
import { gmailIngestSkipLabel, isGmailJunk } from "./gmailJunk.js";
import {
  isStaleForScheduling,
  resolveJoshuAgentEmails,
  shouldSkipTriageStub,
} from "./ingestFilters.js";
import {
  biasOwnerAgentInboxClassification,
  classifyInboundMail,
  normalizeForIngressRouting,
  readBodyPreviewForClassify,
  shouldActOnMailClassification,
} from "./classifier.js";
import {
  buildMailDedupKey,
  markMailDedupProcessed,
  prepareMailIngestDedup,
} from "./mailDedup.js";
import {
  bodyIndicatesSchedulingDelegation,
  resolveAgentAuthorizationForMirror,
  resolveAssistantNames,
  resolveOwnerEmails,
} from "./agentAuthorization.js";
import {
  isOwnerAgentInboxSender,
  isOwnerEmailToCompanionAlone,
  ownerAgentInboxMailClassification,
  ownerMailHasExternalRecipients,
  shouldForceTrackOwnerAgentInbox,
} from "./ownerAgentInboxMail.js";
import type { AfterMirrorThreadInput, InboundMailClassification } from "./triageTypes.js";
import { ownerOkQuestionSent, readOutsiderSendRecord } from "./outsiderSendRecord.js";
import { parseEmailAddress } from "./schedulingTypes.js";
import { isOwnerProjectsEnabled } from "../ownerTasks/switch.js";
import type { OwnerEmailMirrorRef } from "../ownerChannel/outbox/emailPlatform.js";
export type { AfterMirrorThreadInput, TriageProvider } from "./triageTypes.js";
export {
  archiveTriageStub,
  listActiveTriageStubRelativePaths,
  resolveActiveStubRelativePath,
  triageStubExists,
} from "./triageStubFiles.js";
export { reconcileLegacySchedulingStubs } from "./triageSchedulingBridge.js";
import {
  archiveTriageStub,
  ensureTriageDir,
  resolveActiveStubRelativePath,
  triageStubExists,
  triageStubFilename,
  writeNewTriageStub,
} from "./triageStubFiles.js";

function yamlQuote(value: string): string {
  if (!/[:#\n"']/.test(value)) return value;
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function latestMessageChanged(input: AfterMirrorThreadInput): boolean {
  const prior = input.priorLatestMessageId?.trim();
  const latest = input.messageId?.trim();
  if (!prior || !latest) return true;
  return prior !== latest;
}

function buildMinimalStubLines(input: AfterMirrorThreadInput, state: string): string[] {
  const received = input.receivedAt ?? new Date().toISOString();
  return [
    "---",
    `state: ${state}`,
    `provider: ${input.provider}`,
    ...(input.accountKey ? [`account_key: ${input.accountKey}`] : []),
    `thread_id: ${input.threadId}`,
    `source_path: ${input.sourcePath}`,
    `subject: ${yamlQuote(input.subject ?? "")}`,
    `from: ${yamlQuote(input.from ?? "")}`,
    `received_at: ${received}`,
    ...(input.messageId ? [`message_id: ${input.messageId}`] : []),
    "---",
    "",
    "# Triage",
    "",
    "Read body at `source_path` (under JOSHU_FILES_ROOT). Policy flags live on the ea-mail-ingress Kanban task.",
    "",
  ];
}

async function writeInfoStubAndArchive(input: AfterMirrorThreadInput): Promise<void> {
  const { filesRoot, provider, threadId, accountKey } = input;
  if (await triageStubExists(filesRoot, provider, threadId, accountKey)) {
    const rel = await resolveActiveStubRelativePath(filesRoot, provider, threadId, accountKey);
    if (rel) await archiveTriageStub(filesRoot, rel).catch(() => {});
    return;
  }
  await ensureTriageDir(filesRoot);
  const filename = triageStubFilename(provider, threadId, accountKey);
  await writeNewTriageStub(
    filesRoot,
    filename,
    buildMinimalStubLines(input, "done").join("\n"),
  );
  await archiveTriageStub(filesRoot, `Triage/${filename}`).catch(() => {});
}

async function routeMailByClassification(
  input: AfterMirrorThreadInput,
  classification: InboundMailClassification,
  latestMessageId: string,
  dedupKey: string,
): Promise<boolean> {
  const { filesRoot, provider, threadId, accountKey, subject, from, rfcMessageId } = input;

  if (classification.disposition === "noise") {
    console.info(`[triage] noise skip ${provider}/${threadId}: ${classification.reason}`);
    await markMailDedupProcessed({
      filesRoot,
      dedupKey,
      provider,
      threadId,
      subject,
      rfcMessageId,
      classification,
    }).catch(() => {});
    return true;
  }

  if (classification.disposition === "info") {
    await writeInfoStubAndArchive(input);
    await markMailDedupProcessed({
      filesRoot,
      dedupKey,
      provider,
      threadId,
      subject,
      rfcMessageId,
      messageId: latestMessageId,
      classification,
    }).catch(() => {});
    return true;
  }

  if (classification.disposition === "track" && shouldActOnMailClassification(classification)) {
    const projectRoot = input.projectRoot;
    const authorization = await resolveAgentAuthorizationForMirror({
      filesRoot,
      sourcePath: input.sourcePath,
      provider,
      from: input.from,
      to: input.to,
      cc: input.cc,
      bcc: input.bcc,
      accountEmail: input.accountEmail,
      category: classification.category,
      projectRoot,
    });
    const schedulingHint =
      classification.category === "scheduling" && authorization.scheduling_eligible;

    if (!authorization.agent_authorized && classification.category === "scheduling") {
      console.info(
        `[triage] scheduling mail file-only ${provider}/${threadId} (${authorization.reason})`,
      );
    }

    if (!(await triageStubExists(filesRoot, provider, threadId, accountKey))) {
      await ensureTriageDir(filesRoot);
      const filename = triageStubFilename(provider, threadId, accountKey);
      await writeNewTriageStub(
        filesRoot,
        filename,
        buildMinimalStubLines(input, "new").join("\n"),
      );
    }
    const { forwardTrackMail } = await import("./mailIngress.js");
    await forwardTrackMail({
      ...input,
      messageId: latestMessageId,
      classification: {
        category: classification.category,
        project_slug: classification.project_slug,
        is_new_track: classification.is_new_track,
        reason: classification.reason,
        scheduling_hint: schedulingHint,
        authorization,
      },
    });
    await markMailDedupProcessed({
      filesRoot,
      dedupKey,
      provider,
      threadId,
      subject,
      rfcMessageId,
      messageId: latestMessageId,
      classification,
      authorization,
    }).catch(() => {});
    return true;
  }

  return false;
}

export async function createTriageStubAfterMirror(input: AfterMirrorThreadInput): Promise<void> {
  const {
    filesRoot,
    provider,
    threadId,
    accountKey,
    sourcePath,
    subject,
    from,
    receivedAt,
    labels,
    classify = true,
    skipTriageStubs = false,
    projectRoot,
    messageId,
    rfcMessageId,
  } = input;

  if (shouldSkipTriageStub({ from, projectRoot })) {
    console.info(
      `[triage] skip stub for agent-sent thread ${provider}/${threadId} (from joshu)`,
    );
    return;
  }

  if (provider === "gmail" && isGmailJunk(labels)) {
    const skipLabel = gmailIngestSkipLabel(labels);
    console.info(
      `[triage] skip stub for gmail thread ${threadId}${skipLabel ? ` (label: ${skipLabel})` : ""}`,
    );
    return;
  }

  if (skipTriageStubs) {
    return;
  }

  // Email Q&A lane: scoped share-chat auto-reply before EA classifier/ingress.
  if (provider === "nylas" && projectRoot) {
    const { tryShareChatEmailIngress } = await import("../shareChat/emailIngress.js");
    const handled = await tryShareChatEmailIngress(input, projectRoot).catch((err) => {
      console.warn(`[share-chat/email] ingress: ${(err as Error).message}`);
      return false;
    });
    if (handled) return;
  }

  // Stale mail (a backfill or a long history catch-up): the mail mirror is enough, no stub.
  if (isStaleForScheduling(receivedAt)) {
    console.info(`[triage] skip stub for stale mail ${provider}/${threadId} (received ${receivedAt})`);
    return;
  }

  const latestMessageId = messageId?.trim() || `${threadId}-${receivedAt ?? "unknown"}`;

  // A bounce of an email that the owner outbox sent to the owner (change owner-direct-channels,
  // design decision 6): the item goes out on the next channel, and the notice makes no task.
  if (projectRoot && isOwnerProjectsEnabled() && sourcePath) {
    const { isDeliveryStatusNotice } = await import("../ownerChannel/outbox/emailBounce.js");
    if (isDeliveryStatusNotice({ from, subject })) {
      const { handleOwnerEmailBounce } = await import("../ownerChannel/outbox/index.js");
      const body = await readBodyPreviewForClassify(filesRoot, sourcePath);
      const itemId = await handleOwnerEmailBounce(projectRoot, {
        body,
        receivedAt: Date.parse(receivedAt ?? "") || Date.now(),
        ownerEmails: resolveOwnerEmails(projectRoot, input.accountEmail),
      }).catch((error: Error) => {
        console.warn(`[triage] bounce check failed for ${provider}/${threadId}: ${error.message}`);
        return null;
      });
      if (itemId) {
        console.info(`[triage] email to the owner bounced: outbox item=${itemId} goes to the next channel (${provider}/${threadId})`);
        return;
      }
    }
  }

  const runClassifier =
    classify &&
    !process.env.JOSHU_EA_CLASSIFIER_DISABLED?.trim() &&
    latestMessageChanged(input);

  let bodyPreview = "";
  let dedupKey = "";
  if (runClassifier) {
    // Quote-stripped latest-only — full-thread previews let companion FYI swamp short owner asks.
    bodyPreview = await readBodyPreviewForClassify(filesRoot, sourcePath);
    dedupKey = buildMailDedupKey({ subject, receivedAt, bodyPreview, rfcMessageId });
    const dedup = await prepareMailIngestDedup({
      filesRoot,
      provider,
      threadId,
      subject,
      receivedAt,
      bodyPreview,
      rfcMessageId,
    });
    if (dedup.action === "skip_duplicate") {
      const via = dedup.primary.rfc_message_id ? `rfc:${dedup.primary.rfc_message_id}` : dedup.dedupKey;
      console.info(
        `[triage] skip duplicate mail ${provider}/${threadId} (${via}; primary ${dedup.primary.provider}/${dedup.primary.thread_id})`,
      );
      return;
    }
    dedupKey = dedup.dedupKey;
  }

  if (runClassifier) {
    let classification: InboundMailClassification;
    const ownerEmails = projectRoot ? resolveOwnerEmails(projectRoot, input.accountEmail) : new Set<string>();
    const agentEmails = projectRoot ? resolveJoshuAgentEmails(projectRoot) : new Set<string>();
    const recipients = { to: input.to, cc: input.cc, bcc: input.bcc };
    const fromAddr = parseEmailAddress(from);
    if (
      projectRoot &&
      isOwnerProjectsEnabled() &&
      isOwnerEmailToCompanionAlone({ from, ...recipients, ownerEmails, agentEmails })
    ) {
      // An email of the owner to the companion alone is one companion turn on the gateway (change
      // owner-email-companion-turn): no classifier, no triage stub, no ingress task. An answer to an
      // owner-OK question is such an email; the turn gives the OK with the scheduling tool.
      const { handOwnerEmailToCompanionTurn } = await import("./ownerEmailTurn.js");
      await handOwnerEmailToCompanionTurn(input, latestMessageId);
      await markMailDedupProcessed({
        filesRoot,
        dedupKey,
        provider,
        threadId,
        subject,
        rfcMessageId,
        messageId: latestMessageId,
      }).catch(() => {});
      return;
    }
    if (
      fromAddr &&
      ownerEmails.has(fromAddr) &&
      ownerOkQuestionSent(readOutsiderSendRecord(filesRoot), threadId)
    ) {
      // The owner answered the owner-OK question of this thread. Route it to the scheduling
      // gate, so the ingress worker reads the answer; a short "yes" must not end as an ack.
      classification = normalizeForIngressRouting({
        disposition: "track",
        confidence: 0.95,
        category: "scheduling",
        project_slug: null,
        is_new_track: false,
        reason: "Owner answered the owner-OK question of an outsider",
      });
      console.info(`[triage] owner-OK answer ${provider}/${threadId}`);
    } else if (
      projectRoot &&
      shouldForceTrackOwnerAgentInbox({ provider, from, bodyPreview, ownerEmails, agentEmails, ...recipients })
    ) {
      classification = ownerAgentInboxMailClassification();
      console.info(`[triage] owner agent inbox mail ${provider}/${threadId}`);
    } else if (
      projectRoot &&
      isOwnerAgentInboxSender({ provider, from, ownerEmails }) &&
      ownerMailHasExternalRecipients({ ...recipients, ownerEmails, agentEmails }) &&
      bodyIndicatesSchedulingDelegation(bodyPreview, resolveAssistantNames(projectRoot))
    ) {
      // Owner reply-all to a counterparty handing scheduling to the companion ("Clara can help schedule").
      classification = normalizeForIngressRouting({
        disposition: "track",
        confidence: 0.95,
        category: "scheduling",
        project_slug: null,
        is_new_track: false,
        reason: "Owner delegated scheduling to companion on counterparty thread",
      });
      console.info(`[triage] owner scheduling delegation ${provider}/${threadId}`);
    } else {
      classification = await classifyInboundMail({ subject, from, bodyPreview });
      if (projectRoot) {
        classification = biasOwnerAgentInboxClassification({
          classification,
          provider,
          from,
          ownerEmails,
          classifierBodyPreview: bodyPreview,
        });
      }
    }
    if (await routeMailByClassification(input, classification, latestMessageId, dedupKey)) {
      return;
    }
  }

  if (await triageStubExists(filesRoot, provider, threadId, accountKey)) {
    return;
  }

  await ensureTriageDir(filesRoot);
  const filename = triageStubFilename(provider, threadId, accountKey);
  await writeNewTriageStub(
    filesRoot,
    filename,
    buildMinimalStubLines(input, "new").join("\n"),
  );
}

/**
 * File an email of the owner to the companion alone through mail ingress, when platform joshu_email
 * did not take it in time (change owner-email-companion-turn, design, Risks). The ingress task allows
 * only filing, so the owner gets the file-only notice instead of silence.
 */
export async function fileOwnerEmailThroughIngress(mirror: OwnerEmailMirrorRef, projectRoot: string): Promise<void> {
  const input: AfterMirrorThreadInput = {
    ...mirror,
    provider: mirror.provider as AfterMirrorThreadInput["provider"],
    projectRoot,
  };
  const latestMessageId = mirror.messageId?.trim() || `${mirror.threadId}-${mirror.receivedAt ?? "unknown"}`;
  await routeMailByClassification(
    input,
    ownerAgentInboxMailClassification("Owner email that the companion turn did not take in time"),
    latestMessageId,
    "",
  );
}

/** @deprecated Scheduling no longer uses triage stubs — kept for legacy stub reads. */
export async function readStubSchedulingFields(
  filesRoot: string,
  stubRelativePath: string,
): Promise<{ scheduling_case_id?: string; scheduling_queued?: boolean }> {
  try {
    const raw = await readFile(`${filesRoot}/${stubRelativePath}`.replace(/\/+/g, "/"), "utf8");
    const match = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(raw);
    if (!match) return {};
    const block = match[1]!;
    const caseMatch = /^scheduling_case_id:\s*(.+)$/m.exec(block);
    const queuedMatch = /^scheduling_queued:\s*(true|false)$/m.exec(block);
    return {
      ...(caseMatch ? { scheduling_case_id: caseMatch[1]!.trim().replace(/^"|"$/g, "") } : {}),
      ...(queuedMatch ? { scheduling_queued: queuedMatch[1] === "true" } : {}),
    };
  } catch {
    return {};
  }
}

export { reconcileLegacySchedulingStubs as reconcileTerminalSchedulingStubs } from "./triageSchedulingBridge.js";
