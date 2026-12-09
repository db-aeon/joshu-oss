/**
 * Production senders for the owner outbox dispatcher: Twilio SMS, email from
 * the companion mailbox, Slack, Telegram, browser surface events, and batched
 * PSTN callbacks.
 */
import { randomUUID } from "node:crypto";

import { Temporal } from "@js-temporal/polyfill";

import { readAgentProfile, type NylasAgentProfile } from "../../nylas/profile.js";
import { ownerEmailAvailable, sendOwnerEmail } from "../../ownerTextChannel.js";
import { resolveOwnerChannelChoice } from "../../telephoneSettings/resolve.js";
import { resolveOwnerTimezone } from "../../ownerLocalTime.js";
import { readProactiveState } from "../../proactive/state.js";
import type { ProactivePreferences } from "../../proactive/types.js";
import {
  fetchSmsStatus,
  normalizePhone,
  ownerSmsPhone,
  sendSms,
  twilioSmsGatewayEnabled,
} from "../../twilioSmsSend.js";
import type { RealtimeGoalBroker } from "../../realtimeGoals/broker.js";
import {
  nextRealtimeGoalCallbackWindow,
  realtimeGoalCallbackWindow,
  withinCivilHours,
} from "../../realtimeGoals/callbackWindow.js";
import { reportFilesInText } from "../../research/reportLinks.js";
import { mediaFilesInText } from "../../whiteboardMediaLinks.js";
import { postSlackMessage, sendTelegramMessage } from "./delivery.js";
import type { OwnerOutboxSenders } from "./outboxDispatcher.js";
import type { RealtimeGoalDeliveryKind } from "../../realtimeGoals/types.js";
import type { OwnerOutboxItem } from "./types.js";
import { ownerCallbackConfigured, startOwnerCallback } from "../../realtimeGoals/voiceCallback.js";

/** Profile + proactive preferences change rarely; one read per dispatch pass is plenty. */
const OWNER_CONTEXT_TTL_MS = 5_000;

let ownerContextCache: { projectRoot: string; at: number; profile: NylasAgentProfile; preferences: ProactivePreferences } | undefined;

/** The profile and the proactive preferences of the owner, for the call window. */
export function ownerCallbackContext(projectRoot: string): { profile: NylasAgentProfile; preferences: ProactivePreferences } {
  const now = Date.now();
  if (ownerContextCache && ownerContextCache.projectRoot === projectRoot && now - ownerContextCache.at < OWNER_CONTEXT_TTL_MS) {
    return ownerContextCache;
  }
  const profile = {
    ...(readAgentProfile(projectRoot) ?? {}),
    timezone: resolveOwnerTimezone(projectRoot),
  } as NylasAgentProfile;
  const preferences = readProactiveState(projectRoot, profile.timezone).preferences;
  ownerContextCache = { projectRoot, at: now, profile, preferences };
  return ownerContextCache;
}

/**
 * A callback for an outbox item of a task is inside the call window now (change
 * owner-direct-channels, design decision 5). The creation time of the item counts as the time of
 * the request of the owner, as for the callbacks of realtime goals.
 */
export function taskCallWindowOpen(projectRoot: string, item: Pick<OwnerOutboxItem, "createdAt">, now: number): boolean {
  const { profile, preferences } = ownerCallbackContext(projectRoot);
  const goal = { ownerInteractedAt: item.createdAt, createdAt: item.createdAt };
  return realtimeGoalCallbackWindow(goal, profile, preferences, Temporal.Instant.fromEpochMilliseconds(now)).ok;
}

export function createOwnerOutboxSenders(
  projectRoot: string,
  broker: RealtimeGoalBroker,
): OwnerOutboxSenders {
  const ownerContext = () => ownerCallbackContext(projectRoot);

  return {
    capabilities: () => ({
      voice: ownerCallbackConfigured(projectRoot),
      sms: twilioSmsGatewayEnabled(projectRoot) && Boolean(ownerSmsPhone(projectRoot)),
      email: ownerEmailAvailable(projectRoot),
      channelChoice: resolveOwnerChannelChoice(projectRoot),
    }),

    async callWindow(item: OwnerOutboxItem, now: number) {
      const goal = item.goalId ? await broker.store.get(item.goalId) : undefined;
      const callbackGoal = {
        ownerInteractedAt: goal?.ownerInteractedAt ?? item.createdAt,
        createdAt: goal?.createdAt ?? item.createdAt,
      };
      const { profile, preferences } = ownerContext();
      const instant = Temporal.Instant.fromEpochMilliseconds(now);
      const window = realtimeGoalCallbackWindow(callbackGoal, profile, preferences, instant);
      const next = window.ok
        ? undefined
        : Date.parse(nextRealtimeGoalCallbackWindow(callbackGoal, profile, preferences, now) ?? "");
      return {
        ok: window.ok,
        ownerRequested: window.ownerRequested,
        civilHours: withinCivilHours(profile, instant),
        ...(next !== undefined && Number.isFinite(next) ? { nextAt: next } : {}),
      };
    },

    async sendText(route, address, text, dedupeKey, subject) {
      if (route === "email") {
        const sent = await sendOwnerEmail(projectRoot, subject ?? "Update from your assistant", text);
        return { ok: true, providerId: sent.messageId };
      }
      if (route === "sms") {
        const to =
          address.channel === "sms" && address.replyAddress?.trim()
            ? address.replyAddress.trim()
            : ownerSmsPhone(projectRoot);
        if (!to) return { ok: false, error: "owner mobile not configured" };
        // Twilio accepted the parts; the dispatcher waits for the delivery receipt.
        const sids = await sendSms(to, text);
        return sids.length > 0 ? { ok: true, pendingIds: sids } : { ok: false, error: "empty SMS" };
      }
      // The PDF of each report link, and the media file of each media card link, go with the text.
      const files = [...reportFilesInText(projectRoot, text), ...(await mediaFilesInText(text))];
      const sent =
        route === "slack"
          ? await postSlackMessage(projectRoot, {
              channel: address.replyAddress,
              threadTs: address.threadId,
              text,
              dedupeKey,
              files,
            })
          : await sendTelegramMessage(projectRoot, {
              chatId: address.replyAddress,
              threadId: address.threadId,
              text,
              files,
            });
      return { ok: sent.delivered, providerId: sent.providerId, error: sent.error };
    },

    smsStatus: (sid) => fetchSmsStatus(sid),

    async enqueueSurface(item) {
      if (!item.goalId) return { ok: false, error: "surface delivery needs a goal session" };
      const kind: RealtimeGoalDeliveryKind =
        item.kind === "blocked" ? "blocked" : item.kind === "failed" ? "failed" : "completed";
      const updated = await broker.store.update(item.goalId, (goal) => {
        const queued = goal.surfaceEvents?.some(
          (event) => event.kind === kind && event.text === item.text && !event.consumedAt,
        );
        if (queued) return;
        goal.surfaceEvents ??= [];
        goal.surfaceEvents.push({ id: randomUUID(), kind, text: item.text, createdAt: new Date().toISOString() });
      });
      return updated ? { ok: true } : { ok: false, error: "goal not found" };
    },

    placeCallback: (batch) => startOwnerCallback(projectRoot, batch),

    onTextDelivered: async (item, route, address, text) => {
      // An email has no session thread; a reply goes through mail ingress.
      if (route === "email") return;
      // The SMS gateway keys the owner's thread as sms:<E.164>; use the same key so
      // a reply to a texted question binds to its goal.
      if (route === "sms") {
        const to = address.replyAddress?.trim() || ownerSmsPhone(projectRoot);
        const smsOrigin = { channel: "sms" as const, sessionKey: `sms:${normalizePhone(to)}`, replyAddress: to };
        return broker.recordOutboxTextDelivered(item, smsOrigin, text);
      }
      return broker.recordOutboxTextDelivered(item, address, text);
    },
  };
}
