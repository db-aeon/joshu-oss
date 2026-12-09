/**
 * Route of an outbox item about a task (change owner-direct-channels, design decision 1), a pure
 * function so that it can be tested as a table. The order:
 *
 * 1. The named channel: `preferChannel` of the item, then the named channel of the task.
 * 2. The live phone call of the owner.
 * 3. The origin channel of the task, when it is a direct channel or jChat (design decision 2): a
 *    callback for a task from a phone call, SMS for a text, a reply in the thread for an email of
 *    the owner, the direct message for a Slack or Telegram direct message, jChat for jChat.
 * 4. Each direct channel of the channel order of the owner.
 *
 * A route that is not usable is skipped: its channel is not set up, it failed for this item, or a
 * callback falls outside the call window. When no route is usable, the item waits in jChat
 * (requirement "An outbox item that no route delivers waits in jChat"). jChat is never a route for
 * a task that the owner did not start in jChat.
 */
import type { OwnerMessage } from "../messageRecord.js";
import type { DirectChannel, OwnerChannel } from "../../ownerTasks/types.js";
import { chatRouteFailing, smsUndelivered, type TextRoute } from "./outboxPolicy.js";
import type { OwnerOutboxItem, RealtimeGoalOrigin } from "./types.js";

/** How far back the owner message record is read for a Slack or Telegram direct message id. */
export const DIRECT_CHAT_LOOKBACK_MS = 30 * 24 * 60 * 60_000;
/** After this many failed sends on email, the item takes the next route. */
export const MAX_EMAIL_FAILURES = 2;

export type TaskDeliveryCapabilities = {
  /** The box can text the owner mobile. */
  sms: boolean;
  /** The companion mailbox can email the owner. */
  email: boolean;
  /** Slack and Telegram go through `hermes send`; true when the Hermes CLI is there. */
  slack: boolean;
  telegram: boolean;
  /** The box can place a callback to the owner. */
  callback: boolean;
};

export type TaskDeliveryInput = {
  now: number;
  item: OwnerOutboxItem;
  /** The owner message record, oldest first. */
  messages: OwnerMessage[];
  /** Call SID of the live call of the owner, or null. */
  liveCallSid: string | null;
  /** The named channel of the task of the item, or null. */
  namedChannel: DirectChannel | null;
  /** The channel order of the owner (glossary term "Channel order"). */
  channelOrder: readonly DirectChannel[];
  /** A callback for this item is inside the call window now. */
  callWindowOpen: boolean;
  capabilities: TaskDeliveryCapabilities;
};

export type TaskDeliveryPlan =
  | { type: "voice_live"; callSid: string; reason: string }
  | { type: "callback"; reason: string }
  | { type: "text"; route: TextRoute; address: RealtimeGoalOrigin; reason: string }
  | { type: "jchat"; reason: string };

function at(m: OwnerMessage): number {
  const parsed = Date.parse(m.at);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

/** A Slack direct message channel id starts with D; a Telegram private chat id is positive. */
export function isDirectChat(channel: OwnerChannel, chat: string): boolean {
  if (channel === "slack") return /^D/.test(chat);
  if (channel === "telegram") return /^\d+$/.test(chat);
  return true;
}

/** The newest direct message chat of the owner on Slack or Telegram, or null when none is known. */
function directChatFor(channel: "slack" | "telegram", messages: OwnerMessage[], now: number): string | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m || m.direction !== "in" || m.channel !== channel || !m.chat) continue;
    const t = at(m);
    if (!Number.isFinite(t) || now - t > DIRECT_CHAT_LOOKBACK_MS) continue;
    if (isDirectChat(channel, m.chat)) return m.chat;
  }
  return null;
}

/** An owner channel as a direct channel, or null (jChat, team, system). */
export function directChannelOf(channel: OwnerChannel | undefined): DirectChannel | null {
  if (channel === "voice") return "call";
  if (channel === "sms" || channel === "email" || channel === "slack" || channel === "telegram") return channel;
  return null;
}

type Candidate =
  | { kind: "voice_live"; reason: string }
  | { kind: "callback"; reason: string }
  | { kind: "jchat"; reason: string }
  | { kind: "text"; route: TextRoute; chat: string; thread: string; reason: string };

/** The candidate of one direct channel, with the direct message chat for Slack and Telegram. */
function directCandidate(channel: DirectChannel, reason: string, input: TaskDeliveryInput): Candidate | null {
  if (channel === "call") return { kind: "callback", reason };
  if (channel === "sms" || channel === "email") return { kind: "text", route: channel, chat: "", thread: "", reason };
  const chat = directChatFor(channel, input.messages, input.now);
  return chat ? { kind: "text", route: channel, chat, thread: "", reason } : null;
}

/** The candidate of the origin channel of the task (design decision 2), or null. */
function originCandidate(input: TaskDeliveryInput): Candidate | null {
  const origin = input.item.task?.origin;
  if (!origin) return null;
  switch (origin.channel) {
    case "voice":
      return { kind: "callback", reason: "origin_call" };
    case "jchat":
    case "jchat_voice":
      return { kind: "jchat", reason: "origin_jchat" };
    case "sms":
    case "email":
      return { kind: "text", route: origin.channel, chat: "", thread: "", reason: "origin_channel" };
    case "slack":
    case "telegram": {
      const chat = (origin.chatId || "").trim();
      if (!chat || !isDirectChat(origin.channel, chat)) return null;
      return { kind: "text", route: origin.channel, chat, thread: origin.threadId || "", reason: "origin_channel" };
    }
    default:
      return null;
  }
}

function usable(candidate: Candidate, input: TaskDeliveryInput): boolean {
  const { item, capabilities } = input;
  if (candidate.kind === "jchat") return true;
  if (candidate.kind === "voice_live") return Boolean(input.liveCallSid);
  if (candidate.kind === "callback") {
    // Only a callback that did not reach the owner (`settleHandoffs` records it as `failed`) blocks
    // the next one. An item that a live call offered but the owner did not hear (`not_heard`, the
    // owner hung up first) still gets its callback.
    const failed = item.attempts.some((a) => a.route === "voice" && a.outcome === "failed");
    return capabilities.callback && input.callWindowOpen && !failed;
  }
  switch (candidate.route) {
    case "sms":
      return capabilities.sms && !smsUndelivered(item) &&
        item.attempts.filter((a) => a.route === "sms" && a.outcome === "failed").length < MAX_EMAIL_FAILURES;
    case "email":
      return capabilities.email &&
        !item.attempts.some((a) => a.route === "email" && a.outcome === "undelivered") &&
        item.attempts.filter((a) => a.route === "email" && a.outcome === "failed").length < MAX_EMAIL_FAILURES;
    case "slack":
    case "telegram":
      return capabilities[candidate.route] && Boolean(candidate.chat) && !chatRouteFailing(item, candidate.route);
  }
}

/** The ordered routes of design decision 1 for one item (unusable ones included; `planTaskDelivery` filters). */
export function taskRouteCandidates(input: TaskDeliveryInput): Candidate[] {
  const out: Candidate[] = [];
  const push = (c: Candidate | null) => {
    if (c) out.push(c);
  };

  // 1. The named channel: of the item, then of the task.
  const itemNamed = directChannelOf(input.item.task?.preferChannel);
  if (itemNamed) push(directCandidate(itemNamed, "named_channel", input));
  if (input.namedChannel) push(directCandidate(input.namedChannel, "named_channel", input));

  // 2. The live call.
  if (input.liveCallSid) out.push({ kind: "voice_live", reason: "owner_on_call" });

  // 3. The origin channel.
  push(originCandidate(input));

  // 4. The channel order.
  for (const channel of input.channelOrder) push(directCandidate(channel, "channel_order", input));

  out.push({ kind: "jchat", reason: "no_route" });
  return out;
}

function addressFor(route: TextRoute, chat: string, thread: string): RealtimeGoalOrigin {
  if (route === "sms") return { channel: "sms", sessionKey: `sms:${chat || "owner"}`, ...(chat ? { replyAddress: chat } : {}) };
  if (route === "email") return { channel: "jchat", sessionKey: "owner-projects:email" };
  return {
    channel: route,
    sessionKey: `${route}:${chat}`,
    replyAddress: chat,
    ...(thread ? { threadId: thread } : {}),
  };
}

/**
 * The address of an email to the owner: a reply in the thread of the request when the owner asked for
 * the task by email (change owner-email-companion-turn, design decision 6), else a new email.
 */
function emailAddressFor(origin: { channel?: string; chatId?: string; threadId?: string; messageId?: string } | null | undefined): RealtimeGoalOrigin {
  const thread = origin?.channel === "email" ? (origin.threadId || origin.chatId || "").trim() : "";
  if (!thread) return addressFor("email", "", "");
  return {
    channel: "jchat",
    sessionKey: `owner-projects:email:${thread}`,
    threadId: thread,
    ...(origin?.messageId ? { messageId: origin.messageId } : {}),
  };
}

/** Decide the route of one open item now. */
export function planTaskDelivery(input: TaskDeliveryInput): TaskDeliveryPlan {
  for (const candidate of taskRouteCandidates(input)) {
    if (!usable(candidate, input)) continue;
    if (candidate.kind === "voice_live") return { type: "voice_live", callSid: input.liveCallSid!, reason: candidate.reason };
    if (candidate.kind === "callback") return { type: "callback", reason: candidate.reason };
    if (candidate.kind === "jchat") return { type: "jchat", reason: candidate.reason };
    return {
      type: "text",
      route: candidate.route,
      address: candidate.route === "email"
        ? emailAddressFor(input.item.task?.origin)
        : addressFor(candidate.route, candidate.chat, candidate.thread),
      reason: candidate.reason,
    };
  }
  return { type: "jchat", reason: "no_route" };
}
