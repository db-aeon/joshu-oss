import { composeProactiveNudge } from "./composeMessage.js";
import { withoutExpiredHandoffLinks } from "./handoffLinks.js";
import { enqueueOwnerMessage, previewOwnerOutboxChannel } from "./ownerOutbox.js";
import type { ProactiveCandidate } from "./types.js";

export type ProactiveDeliveryResult = {
  delivered: boolean;
  /** The channel that the owner outbox will likely use. */
  routeChannel?: string;
  itemId?: string;
  error?: string;
  body?: string;
  /** The reason of a declined nudge (openspec/glossary.md). Nothing was sent. */
  declined?: string;
};

/**
 * Nudge through the owner outbox (spec owner-nudge). The compose
 * asks for the channel that the outbox will use; the nudge has no reference line and names no
 * reply word. The outbox routes, sends, and records it, and keeps an undelivered item for jChat.
 */
export async function deliverOwnerTaskNudge(opts: {
  candidate: ProactiveCandidate;
  projectRoot?: string;
}): Promise<ProactiveDeliveryResult> {
  const projectRoot = opts.projectRoot ?? process.cwd();
  const { candidate, linkExpired } = withoutExpiredHandoffLinks(projectRoot, opts.candidate);
  const item = {
    kind: "nudge" as const,
    title: candidate.title,
    text: "",
    taskId: candidate.taskId,
    ...(candidate.projectSlug ? { project: candidate.projectSlug } : {}),
  };
  const routeChannel = await previewOwnerOutboxChannel(projectRoot, item);
  const composeChannel = routeChannel === "sms" || routeChannel === "email" ? routeChannel : "chat";
  const composed = await composeProactiveNudge({ projectRoot, candidate, channel: composeChannel, linkExpired });
  if ("declined" in composed) return { delivered: false, declined: composed.declined };
  const body = composed.text;
  const sent = await enqueueOwnerMessage(projectRoot, { ...item, text: body });
  return sent.ok
    ? { delivered: true, routeChannel: routeChannel ?? "outbox", body, ...(sent.itemId ? { itemId: sent.itemId } : {}) }
    : { delivered: false, error: sent.error ?? "outbox_failed", body };
}
