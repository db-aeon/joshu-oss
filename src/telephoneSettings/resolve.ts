/**
 * Resolve PSTN phone number, think passphrase, and owner mobile for Telephone / Twilio.
 * Precedence: `.joshu/telephone/settings.json` → `/etc/joshu/instance.env` → process.env.
 */
import { provisionEnvTrim } from "../provisionInstanceEnv.js";
import { isDirectChannel, type DirectChannel } from "../ownerTasks/types.js";
import { readTelephoneSettingsFile, type OwnerChannelChoice, type TelephoneSettings } from "./store.js";

function stripWrappingQuotes(raw: string): string {
  return raw.replace(/^["']|["']$/g, "").trim();
}

/** Normalize to digits + leading + for display / comparison. */
export function normalizeE164(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const hasPlus = trimmed.startsWith("+");
  const digits = trimmed.replace(/\D/g, "");
  if (!digits) return "";
  return hasPlus || digits.length > 10 ? `+${digits}` : digits;
}

export function formatPhoneDisplay(e164: string): string {
  const n = normalizeE164(e164);
  // US/CA: +1 NXX NXX XXXX
  const m = n.match(/^\+1(\d{3})(\d{3})(\d{4})$/);
  if (m) return `+1 (${m[1]}) ${m[2]}-${m[3]}`;
  return n || e164.trim();
}

export function resolveThinkPassword(projectRoot = process.cwd()): string {
  const fromFile = readTelephoneSettingsFile(projectRoot).thinkPassword;
  if (fromFile) return stripWrappingQuotes(fromFile);
  const fromProvision = provisionEnvTrim("TWILIO_THINK_PASSWORD");
  if (fromProvision) return stripWrappingQuotes(fromProvision);
  return stripWrappingQuotes(process.env.TWILIO_THINK_PASSWORD?.trim() ?? "");
}

export function resolvePhoneNumber(projectRoot = process.cwd()): string {
  const fromFile = readTelephoneSettingsFile(projectRoot).phoneNumber;
  if (fromFile) return normalizeE164(fromFile);
  for (const key of ["TWILIO_PHONE_NUMBER", "TWILIO_CALLER_ID", "JOSHU_PHONE_NUMBER"] as const) {
    const v = provisionEnvTrim(key) || process.env[key]?.trim();
    if (v) return normalizeE164(v);
  }
  return "";
}

/**
 * Owner mobile as E.164. 10-digit US numbers get +1.
 * Empty string if the input cannot be a plausible mobile.
 */
export function normalizeOwnerMobile(raw: string): string {
  const digits = raw.replace(/\D/g, "");
  if (!digits) return "";
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  if (digits.length >= 11) return `+${digits}`;
  return "";
}

/** Owner cell for SMS allowlist + voice owner vs guest greeting. */
export function resolveOwnerCaller(projectRoot = process.cwd()): string {
  const fromFile = readTelephoneSettingsFile(projectRoot).ownerCaller;
  if (fromFile) return normalizeOwnerMobile(fromFile);
  const fromProvision = provisionEnvTrim("TWILIO_OWNER_CALLER");
  if (fromProvision) return normalizeOwnerMobile(fromProvision);
  return normalizeOwnerMobile(process.env.TWILIO_OWNER_CALLER?.trim() ?? "");
}

/** The channel order of a box without a saved order (change owner-direct-channels, decision 4). */
export const DEFAULT_OWNER_CHANNEL_ORDER: readonly DirectChannel[] = ["sms", "email", "slack", "telegram"];

/**
 * The channel order of the owner from the Telephone settings: the saved order with unknown and
 * repeated channels dropped, or the default order, with `email` first when the saved channel choice
 * is `email`. A channel that is not set up stays in the order; the owner outbox skips it.
 */
export function channelOrderOf(settings: Pick<TelephoneSettings, "ownerChannelOrder" | "ownerChannelChoice">): DirectChannel[] {
  const saved = Array.isArray(settings.ownerChannelOrder) ? settings.ownerChannelOrder.filter(isDirectChannel) : [];
  const unique = [...new Set(saved)];
  if (unique.length) return unique;
  const order = [...DEFAULT_OWNER_CHANNEL_ORDER];
  return settings.ownerChannelChoice === "email" ? ["email", ...order.filter((c) => c !== "email")] : order;
}

export function resolveOwnerChannelOrder(projectRoot = process.cwd()): DirectChannel[] {
  return channelOrderOf(readTelephoneSettingsFile(projectRoot));
}

/** The channel choice of an order: the first of `sms` and `email` in it (`sms` when neither is in it). */
export function channelChoiceOf(order: readonly DirectChannel[]): OwnerChannelChoice {
  const first = order.find((c) => c === "sms" || c === "email");
  return first === "email" ? "email" : "sms";
}

/** Channel choice of the owner: the first of `sms` and `email` in the channel order. */
export function resolveOwnerChannelChoice(projectRoot = process.cwd()): OwnerChannelChoice {
  return channelChoiceOf(resolveOwnerChannelOrder(projectRoot));
}

export type TelephoneStatus = {
  phoneNumber: string;
  phoneNumberDisplay: string;
  thinkPassword: string;
  thinkPasswordConfigured: boolean;
  ownerCaller: string;
  ownerCallerDisplay: string;
  ownerCallerConfigured: boolean;
  pstnEnabled: boolean;
  /** Keypad PIN set for the call gate (the PIN itself is never returned). */
  pinConfigured: boolean;
  pinLength: number;
  trustVerifiedCallerId: boolean;
  /** Channel choice of the owner: the first of `sms` and `email` in the channel order. */
  ownerChannelChoice: OwnerChannelChoice;
  /** Channel order of the owner, with the default when none is saved. */
  ownerChannelOrder: DirectChannel[];
  sources: {
    phoneNumber: "settings-file" | "env" | "unset";
    thinkPassword: "settings-file" | "env" | "unset";
    ownerCaller: "settings-file" | "env" | "unset";
  };
};

export function readTelephoneStatus(projectRoot = process.cwd()): TelephoneStatus {
  const file = readTelephoneSettingsFile(projectRoot);
  const phoneNumber = resolvePhoneNumber(projectRoot);
  const thinkPassword = resolveThinkPassword(projectRoot);
  const ownerCaller = resolveOwnerCaller(projectRoot);
  const phoneSource: TelephoneStatus["sources"]["phoneNumber"] = file.phoneNumber
    ? "settings-file"
    : phoneNumber
      ? "env"
      : "unset";
  const passSource: TelephoneStatus["sources"]["thinkPassword"] = file.thinkPassword
    ? "settings-file"
    : thinkPassword
      ? "env"
      : "unset";
  const ownerSource: TelephoneStatus["sources"]["ownerCaller"] = file.ownerCaller
    ? "settings-file"
    : ownerCaller
      ? "env"
      : "unset";

  const auth = (provisionEnvTrim("TWILIO_AUTH_TOKEN") || process.env.TWILIO_AUTH_TOKEN?.trim() || "").length > 0;
  const media = (
    provisionEnvTrim("TWILIO_MEDIA_STREAM_SECRET") ||
    process.env.TWILIO_MEDIA_STREAM_SECRET?.trim() ||
    ""
  ).length > 0;
  const webhook = (
    provisionEnvTrim("TWILIO_VOICE_WEBHOOK_URL") ||
    process.env.TWILIO_VOICE_WEBHOOK_URL?.trim() ||
    ""
  ).length > 0;

  return {
    phoneNumber,
    phoneNumberDisplay: phoneNumber ? formatPhoneDisplay(phoneNumber) : "",
    thinkPassword,
    thinkPasswordConfigured: Boolean(thinkPassword),
    ownerCaller,
    ownerCallerDisplay: ownerCaller ? formatPhoneDisplay(ownerCaller) : "",
    ownerCallerConfigured: Boolean(ownerCaller),
    pstnEnabled: Boolean(auth && media && webhook && thinkPassword),
    pinConfigured: Boolean(file.pinHash),
    pinLength: file.pinHash ? file.pinLength ?? 0 : 0,
    trustVerifiedCallerId: file.trustVerifiedCallerId === true,
    ownerChannelChoice: channelChoiceOf(channelOrderOf(file)),
    ownerChannelOrder: channelOrderOf(file),
    sources: { phoneNumber: phoneSource, thinkPassword: passSource, ownerCaller: ownerSource },
  };
}
