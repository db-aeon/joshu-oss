/**
 * Owner confirmed handoff completion out-of-band (SMS / chat) — no handoff-page button required.
 */

import { completeHandoff, listPendingHandoffs, type BrowserHandoffRecord } from "./store.js";

/** Normalize owner text for optional completion-intent matching (agent helper fallback). */
function normalizeOwnerConfirmText(body: string): string {
  return body.trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * Optional phrase match for agent-initiated complete when no session key is available.
 * SMS uses session-based auto-complete instead (see tryCompletePendingHandoffForOwnerSession).
 */
export function looksLikeOwnerHandoffComplete(body: string): boolean {
  const text = normalizeOwnerConfirmText(body);
  if (!text) return false;
  if (text.length > 240) return false;

  const patterns = [
    /\b(i'?m|i am|yeah i'?m|yes i'?m)\s+done\b/,
    /\bdone\s+with\b/,
    /\bfinished\s+with\b/,
    /\b(i'?m|i am)\s+finished\b/,
    /\ball\s+set\b/,
    /\bgood\s+to\s+go\b/,
    /\bthat\s+worked\b/,
    /\bhandoff\s+done\b/,
    /\bcompleted\s+(the\s+)?(login|sign[\s-]?in|handoff)\b/,
    /^done[.!]?$/,
    /^finished[.!]?$/,
  ];
  return patterns.some((re) => re.test(text));
}

/** Match sms:+1… session keys across idle rotation (epoch suffix may differ). */
export function smsSessionKeysCompatible(handoffKey: string, inboundKey: string): boolean {
  if (handoffKey === inboundKey) return true;
  if (!handoffKey.startsWith("sms:") || !inboundKey.startsWith("sms:")) return false;
  const handoffPhone = handoffKey.slice(4).split(":")[0]?.trim();
  const inboundPhone = inboundKey.slice(4).split(":")[0]?.trim();
  return Boolean(handoffPhone && inboundPhone && handoffPhone === inboundPhone);
}

function pendingMatchesSession(
  pending: BrowserHandoffRecord,
  hermesSessionKey?: string,
): boolean {
  const bound = pending.hermesSessionKey?.trim();
  if (!bound) return true;
  const inbound = hermesSessionKey?.trim();
  if (!inbound) return false;
  if (bound === inbound) return true;
  return smsSessionKeysCompatible(bound, inbound);
}

export type OwnerHandoffConfirmInput = {
  body: string;
  hermesSessionKey?: string;
};

/**
 * Complete the pending handoff when the owner confirms done in chat (phrase match).
 * Prefer tryCompletePendingHandoffForOwnerSession for owner SMS.
 */
export function tryCompletePendingHandoffFromOwnerConfirm(
  projectRoot: string,
  input: OwnerHandoffConfirmInput,
): BrowserHandoffRecord | null {
  if (!looksLikeOwnerHandoffComplete(input.body)) return null;
  return tryCompletePendingHandoffForOwnerSession(projectRoot, input.hermesSessionKey);
}

/**
 * Complete the pending handoff for this owner session — any inbound message counts as moving on.
 * Used on owner SMS preflight so the browser unlocks before the agent's turn.
 */
export function tryCompletePendingHandoffForOwnerSession(
  projectRoot: string,
  hermesSessionKey?: string,
): BrowserHandoffRecord | null {
  const pending = findPendingHandoffForOwnerSession(projectRoot, hermesSessionKey);
  if (!pending) return null;
  return completeHandoff(projectRoot, pending.id);
}

/** The pending handoff of this owner session. Two browsers can each have a pending handoff. */
export function findPendingHandoffForOwnerSession(
  projectRoot: string,
  hermesSessionKey?: string,
): BrowserHandoffRecord | null {
  return listPendingHandoffs(projectRoot).find((record) => pendingMatchesSession(record, hermesSessionKey)) ?? null;
}

export type OwnerSignCheck = { ok: true } | { ok: false; error: "owner_not_confirmed"; message: string };

export const OWNER_NOT_CONFIRMED_MESSAGE =
  "The owner has not written to you since you made this browser handoff, so Joshu keeps it open. " +
  "Only the owner ends a browser handoff: the owner taps I'm done on the handoff page, or writes to you " +
  "that they are done. Do not send the link again, and wait for the owner. If the owner already wrote that " +
  "they are done, ask them once to tap I'm done on the handoff page. If the handoff shows the wrong page, " +
  "call browser_handoff_cancel, stage the page again, and make a new handoff.";

/**
 * The companion marks a handoff done for the owner (change handoff-owner-sign). It may do so only
 * on a sign from the owner: a turn that a message of the owner started after the handoff was made.
 * `ownerTurnAt` is the start of that turn. Plugin joshu-browser-handoff reads it from the
 * pre_llm_call hook of Hermes, and it is empty when the turn did not start with a message of the
 * owner (a cron job, a Kanban worker, a subagent). The handoff page "I'm done" and the owner SMS
 * preflight do not go through this check: they are signs of the owner themselves.
 */
export function checkOwnerSign(record: BrowserHandoffRecord, ownerTurnAt: string | undefined): OwnerSignCheck {
  const turnMs = Date.parse(ownerTurnAt ?? "");
  const createdMs = Date.parse(record.createdAt);
  if (Number.isFinite(turnMs) && Number.isFinite(createdMs) && turnMs > createdMs) return { ok: true };
  return { ok: false, error: "owner_not_confirmed", message: OWNER_NOT_CONFIRMED_MESSAGE };
}
