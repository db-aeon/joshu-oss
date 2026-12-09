/**
 * Telephone settings the gate reads, straight from the owner's
 * `.joshu/telephone/settings.json` (written by Joshu's Telephone app) — re-read
 * per request so changes apply to the next call without a restart.
 */
import fs from "node:fs";

import { joshuUserPath } from "../arozUserPaths.js";
import { resolveTwilioThinkPassword } from "../thinkPassword.js";

export type GateSettings = {
  passphrase: string;
  /** scrypt hash of the keypad PIN, when one is set. */
  pinHash?: string;
  pinLength?: number;
  /** Owner opted in to skipping the passphrase from their carrier-verified number. */
  trustVerifiedCallerId: boolean;
  /** Owner mobile, digits and leading + only. */
  ownerCaller: string;
  /**
   * Channel order of the owner (Joshu `ownerChannelOrder`): the direct channels in the order
   * that the owner wants the box to try them. See ownerChannelOrderOf.
   */
  ownerChannelOrder: DirectChannel[];
  /**
   * Channel choice of the owner: where Joshu sends texts that the box starts. It is the first
   * of `sms` and `email` in the channel order.
   */
  channelChoice: "sms" | "email";
};

/** A direct channel of the channel order (Joshu `DirectChannel` in src/ownerTasks/types.ts). */
export type DirectChannel = "sms" | "email" | "call" | "slack" | "telegram";

const DIRECT_CHANNELS: readonly DirectChannel[] = ["sms", "email", "call", "slack", "telegram"];

/** The channel order of a box without a saved order. */
export const DEFAULT_OWNER_CHANNEL_ORDER: readonly DirectChannel[] = ["sms", "email", "slack", "telegram"];

/**
 * The channel order from the fields of the Telephone settings file. This package does not import
 * the Joshu source, so this is a copy of `channelOrderOf` in src/telephoneSettings/resolve.ts,
 * which owns the rule. Keep the two the same; scripts/test-owner-channel-order.mjs checks that
 * they give the same result.
 *
 * The rule: the saved order with unknown and repeated channels dropped. When nothing is left,
 * the default order, with `email` first when the saved channel choice is `email`.
 */
export function ownerChannelOrderOf(file: { ownerChannelOrder?: unknown; ownerChannelChoice?: unknown }): DirectChannel[] {
  const saved = Array.isArray(file.ownerChannelOrder)
    ? file.ownerChannelOrder.filter((c): c is DirectChannel => DIRECT_CHANNELS.includes(c as DirectChannel))
    : [];
  const unique = [...new Set(saved)];
  if (unique.length) return unique;
  const order = [...DEFAULT_OWNER_CHANNEL_ORDER];
  return file.ownerChannelChoice === "email" ? ["email", ...order.filter((c) => c !== "email")] : order;
}

/** The channel choice of an order: the first of `sms` and `email` in it (`sms` when neither is in it). */
export function channelChoiceOfOrder(order: readonly DirectChannel[]): "sms" | "email" {
  return order.find((c) => c === "sms" || c === "email") === "email" ? "email" : "sms";
}

/** Channel order of the owner, re-read on each call. */
export function readOwnerChannelOrder(): DirectChannel[] {
  return ownerChannelOrderOf(readSettingsFile());
}

/** Channel choice of the owner, re-read on each call: the first of `sms` and `email` in the order. */
export function readOwnerChannelChoice(): "sms" | "email" {
  return channelChoiceOfOrder(readOwnerChannelOrder());
}

/** The verb for a text that Joshu sends the owner: "text" or "email". */
export function ownerTextVerb(choice: "sms" | "email" = readOwnerChannelChoice()): "text" | "email" {
  return choice === "email" ? "email" : "text";
}

export function normalizePhone(raw: string | undefined): string {
  return (raw ?? "").replace(/[^\d+]/g, "");
}

/** Same number, tolerant of a missing +1 on US numbers. */
export function samePhone(a: string | undefined, b: string | undefined): boolean {
  const canon = (raw: string | undefined) => {
    const digits = (raw ?? "").replace(/\D/g, "");
    return digits.length === 10 ? `1${digits}` : digits;
  };
  const ca = canon(a);
  return ca.length >= 8 && ca === canon(b);
}

function readSettingsFile(): Record<string, unknown> {
  const file = joshuUserPath("telephone", "settings.json");
  if (!file || !fs.existsSync(file)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function readGateSettings(): GateSettings {
  const file = readSettingsFile();
  const pinHash = typeof file.pinHash === "string" && file.pinHash.startsWith("scrypt$") ? file.pinHash : undefined;
  const pinLength =
    typeof file.pinLength === "number" && file.pinLength >= 4 && file.pinLength <= 8 ? file.pinLength : undefined;
  const ownerRaw =
    typeof file.ownerCaller === "string" && file.ownerCaller.trim()
      ? file.ownerCaller
      : process.env.TWILIO_OWNER_CALLER ?? "";
  const ownerChannelOrder = ownerChannelOrderOf(file);
  return {
    passphrase: resolveTwilioThinkPassword(),
    ...(pinHash && pinLength ? { pinHash, pinLength } : {}),
    trustVerifiedCallerId: file.trustVerifiedCallerId === true,
    ownerCaller: normalizePhone(ownerRaw),
    ownerChannelOrder,
    channelChoice: channelChoiceOfOrder(ownerChannelOrder),
  };
}
