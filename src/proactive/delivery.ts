import { ownerTextChannelFor, sendOwnerText } from "../ownerTextChannel.js";
import { composeProactiveMessage, proactiveEmailSubject } from "./composeMessage.js";
import { enqueueOwnerMessage, previewOwnerOutboxChannel } from "./ownerOutbox.js";
import type { ProactiveCandidate } from "./types.js";

export type ProactiveDeliveryResult = {
  delivered: boolean;
  channel?: "sms" | "email";
  error?: string;
  body?: string;
};

export type DeliverProactiveNudgeOpts = {
  candidate: ProactiveCandidate;
  projectRoot?: string;
  nudgeKind?: "nudge" | "stale_review";
};

/**
 * Composed in SOUL.md voice via Hermes; sent on the owner text channel (SMS, then email).
 * When the box has no route to the owner, returns `no_delivery_channel` without a Hermes call.
 */
export async function deliverProactiveNudge(
  opts: DeliverProactiveNudgeOpts | ProactiveCandidate,
  projectRootArg = process.cwd(),
): Promise<ProactiveDeliveryResult> {
  const projectRoot =
    opts && "candidate" in opts ? (opts.projectRoot ?? process.cwd()) : projectRootArg;
  const candidate = opts && "candidate" in opts ? opts.candidate : opts;
  const nudgeKind = opts && "candidate" in opts ? (opts.nudgeKind ?? "nudge") : "nudge";

  const channel = ownerTextChannelFor(projectRoot);
  if (!channel) return { delivered: false, error: "no_delivery_channel" };

  const body = await composeProactiveMessage({
    kind: nudgeKind,
    projectRoot,
    candidate,
    channel,
  });

  const sent = await sendOwnerText(projectRoot, {
    sms: body,
    emailSubject: proactiveEmailSubject(candidate, body),
    emailBody: body,
  });
  return sent.delivered
    ? { delivered: true, channel: sent.channel, body }
    : { delivered: false, error: sent.error, body };
}

/**
 * Nudge through the owner outbox (switch JOSHU_OWNER_PROJECTS on, spec owner-nudge). The compose
 * asks for the channel that the outbox will use; the nudge has no reference line and names no
 * reply word. The outbox routes, sends, and records it, and keeps an undelivered item for jChat.
 */
export async function deliverOwnerTaskNudge(opts: {
  candidate: ProactiveCandidate;
  projectRoot?: string;
}): Promise<ProactiveDeliveryResult & { routeChannel?: string; itemId?: string }> {
  const projectRoot = opts.projectRoot ?? process.cwd();
  const { candidate } = opts;
  const item = {
    kind: "nudge" as const,
    title: candidate.title,
    text: "",
    taskId: candidate.taskId,
    ...(candidate.projectSlug ? { project: candidate.projectSlug } : {}),
  };
  const routeChannel = await previewOwnerOutboxChannel(projectRoot, item);
  const composeChannel = routeChannel === "sms" || routeChannel === "email" ? routeChannel : "chat";
  const body = await composeProactiveMessage({
    kind: "nudge",
    projectRoot,
    candidate,
    channel: composeChannel,
    ownerProjects: true,
  });
  const sent = await enqueueOwnerMessage(projectRoot, { ...item, text: body });
  const channel = composeChannel === "chat" ? undefined : composeChannel;
  return sent.ok
    ? { delivered: true, ...(channel ? { channel } : {}), routeChannel: routeChannel ?? "outbox", body, ...(sent.itemId ? { itemId: sent.itemId } : {}) }
    : { delivered: false, error: sent.error ?? "outbox_failed", body };
}
