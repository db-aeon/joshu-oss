/**
 * Owner text channel (openspec/glossary.md): SMS when the box has the Twilio SMS
 * gateway, an owner mobile, and channel choice `sms`, otherwise email from the
 * companion mailbox. An undelivered SMS (the carrier rejected it) also falls
 * back to email. With channel choice `email` the box never starts an SMS here.
 * Nudges and owner reminders send through this helper. No LLM.
 * A delivered SMS goes on the owner's SMS session thread, so the router of the
 * realtime-goal broker knows what a reply answers.
 */
import { sendMessage } from "./nylas/client.js";
import { readAgentProfile } from "./nylas/profile.js";
import { readAgentGrant } from "./nylas/store.js";
import { DIRECT_CHANNELS, isDirectChannel, type DirectChannel } from "./ownerTasks/types.js";
import { SessionThreadStore } from "./realtimeGoals/sessionThread.js";
import { resolveOwnerChannelChoice } from "./telephoneSettings/resolve.js";
import type { OwnerChannelChoice } from "./telephoneSettings/store.js";
import {
  normalizePhone,
  ownerSmsPhone,
  SMS_RECEIPT_WAIT_MS,
  sendSmsWithReceipt,
  twilioSmsGatewayEnabled,
} from "./twilioSmsSend.js";

export type OwnerTextResult = {
  delivered: boolean;
  channel?: "sms" | "email";
  /**
   * When not delivered: `no_delivery_channel`, `sms_failed:<smsError>` (no
   * email channel), or `email_failed:<message>` (with `; sms_failed:<smsError>`
   * after a failed SMS).
   */
  error?: string;
  /**
   * Why the SMS failed when the email fallback was used or also failed: the
   * send error, or the delivery receipt (for example `twilio undelivered 30034`).
   */
  smsError?: string;
};

export type OwnerTextInput = {
  /** SMS text. */
  sms: string;
  /** Email subject and body for the fallback. */
  emailSubject: string;
  emailBody: string;
};

/** The owner mobile when the box may start an SMS to the owner, otherwise null. */
function smsRoute(projectRoot: string): string | null {
  if (!twilioSmsGatewayEnabled(projectRoot)) return null;
  if (resolveOwnerChannelChoice(projectRoot) === "email") return null;
  return ownerSmsPhone(projectRoot) || null;
}

/**
 * The box may start an SMS to the owner: the Twilio SMS gateway has an owner
 * mobile and the channel choice is `sms`. Approval requests and replies to an
 * SMS of the owner do not ask this (they always use SMS).
 */
export function ownerSmsAllowed(projectRoot: string): boolean {
  return smsRoute(projectRoot) !== null;
}

/** Same thread key as the SMS gateway (`sms:<E.164>`). A failed write never fails the send. */
async function recordSmsOnSessionThread(projectRoot: string, phone: string, text: string): Promise<void> {
  try {
    await new SessionThreadStore(projectRoot).recordBoxTurn(`sms:${normalizePhone(phone)}`, text, "delivery");
  } catch (err) {
    console.warn("[owner-text] session thread write failed:", err);
  }
}

/** The sender and recipient when the box can email the owner, otherwise null. */
function emailRoute(projectRoot: string) {
  const profile = readAgentProfile(projectRoot);
  const email = profile?.primaryWorkEmail?.trim();
  const grant = readAgentGrant(projectRoot);
  if (!email || !grant?.grantId || !grant.email) return null;
  return { to: email, name: profile?.ownerName?.trim() || undefined, grantId: grant.grantId, from: grant.email };
}

/** The box can email the owner from the companion mailbox. */
export function ownerEmailAvailable(projectRoot: string): boolean {
  return emailRoute(projectRoot) !== null;
}

/**
 * Email from the companion mailbox to the primary work email of the owner. With `replyToMessageId`,
 * the email is a reply to that message, in its thread (change owner-email-companion-turn). Throws
 * when the send fails.
 */
export async function sendOwnerEmail(
  projectRoot: string,
  subject: string,
  body: string,
  opts: { replyToMessageId?: string } = {},
): Promise<{ messageId?: string }> {
  const route = emailRoute(projectRoot);
  if (!route) throw new Error("no_delivery_channel");
  const replyToMessageId = opts.replyToMessageId?.trim();
  const sent = await sendMessage(route.grantId, {
    to: [{ email: route.to, name: route.name }],
    subject,
    body,
    from: route.from,
    ...(replyToMessageId ? { replyToMessageId } : {}),
  });
  return sent ? { messageId: sent } : {};
}

/**
 * Check a new channel choice: `sms` needs an owner mobile with the Twilio SMS
 * gateway, and `email` needs the companion mailbox and a primary work email.
 * Returns an error for the owner, or null when the choice can be saved.
 */
export function validateOwnerChannelChoice(projectRoot: string, choice: OwnerChannelChoice): string | null {
  if (choice === "sms" && !(twilioSmsGatewayEnabled(projectRoot) && ownerSmsPhone(projectRoot))) {
    return "The box has no owner mobile for SMS. Add the mobile in the Telephone app or in Welcome first.";
  }
  if (choice === "email" && !ownerEmailAvailable(projectRoot)) {
    return "The box cannot email the owner: the companion mailbox or the work email of the owner is missing.";
  }
  return null;
}

/**
 * Check a new channel order (change owner-direct-channels): a list of direct
 * channels (`sms`, `email`, `call`, `slack`, `telegram`) with at least one
 * channel. Repeated channels are dropped. A channel that is not set up on the
 * box is allowed: the owner outbox skips it. Throws an error for the owner when
 * the order cannot be saved.
 */
export function validateOwnerChannelOrder(raw: unknown): DirectChannel[] {
  if (!Array.isArray(raw)) {
    throw new Error(`The channel order must be a list of channels: ${DIRECT_CHANNELS.join(", ")}.`);
  }
  const unknown = raw.filter((value) => !isDirectChannel(value));
  if (unknown.length) {
    throw new Error(
      `Unknown channel ${unknown.map((value) => JSON.stringify(value)).join(", ")}. Use ${DIRECT_CHANNELS.join(", ")}.`,
    );
  }
  const order = [...new Set(raw as DirectChannel[])];
  if (!order.length) throw new Error("The channel order needs at least one channel.");
  return order;
}

/**
 * The channel that sendOwnerText tries first, or null when the box has no
 * owner mobile with the Twilio SMS gateway and no email route. Callers check
 * this before they spend an LLM call on the text. An SMS that fails can still
 * go out by email.
 */
export function ownerTextChannelFor(projectRoot: string): "sms" | "email" | null {
  if (smsRoute(projectRoot)) return "sms";
  if (emailRoute(projectRoot)) return "email";
  return null;
}

/**
 * SMS first; email from the companion mailbox when SMS is not available, the
 * send fails, or the SMS is undelivered. An SMS without a delivery receipt
 * after SMS_RECEIPT_WAIT_MS counts as delivered (Twilio accepted it).
 */
export async function sendOwnerText(projectRoot: string, input: OwnerTextInput): Promise<OwnerTextResult> {
  let smsError: string | undefined;
  const phone = smsRoute(projectRoot);
  if (phone) {
    try {
      const receipt = await sendSmsWithReceipt(phone, input.sms, SMS_RECEIPT_WAIT_MS);
      if (receipt.outcome !== "undelivered") {
        await recordSmsOnSessionThread(projectRoot, phone, input.sms);
        return { delivered: true, channel: "sms" };
      }
      smsError = receipt.detail;
      console.warn(`[owner-text] SMS undelivered (${receipt.detail}); trying email`);
    } catch (err) {
      smsError = err instanceof Error ? err.message : String(err);
      console.warn("[owner-text] SMS send failed:", err);
    }
  }

  if (ownerEmailAvailable(projectRoot)) {
    try {
      await sendOwnerEmail(projectRoot, input.emailSubject, input.emailBody);
      return { delivered: true, channel: "email", ...(smsError ? { smsError } : {}) };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return smsError
        ? { delivered: false, error: `email_failed:${msg}; sms_failed:${smsError}`, smsError }
        : { delivered: false, error: `email_failed:${msg}` };
    }
  }

  return smsError
    ? { delivered: false, error: `sms_failed:${smsError}`, smsError }
    : { delivered: false, error: "no_delivery_channel" };
}
