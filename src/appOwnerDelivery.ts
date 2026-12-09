/**
 * Notify box owner via SMS when Twilio owner gateway is configured, or by email
 * from the companion mailbox when the channel choice of the owner is `email`.
 */

import { ownerEmailAvailable, sendOwnerEmail } from "./ownerTextChannel.js";
import { resolveOwnerChannelChoice } from "./telephoneSettings/resolve.js";
import {
  ownerSmsPhone,
  SMS_RECEIPT_WAIT_MS,
  sendSmsWithReceipt,
  twilioSmsGatewayEnabled,
} from "./twilioSmsSend.js";

export type AppOwnerDeliveryInput = {
  appId: string;
  title: string;
  summary: string;
  link?: string;
};

/**
 * Send a short app event summary to the owner by SMS when configured, or by
 * email for channel choice `email`. An undelivered SMS is not delivered.
 */
export async function notifyOwnerAppEvent(
  input: AppOwnerDeliveryInput,
  projectRoot: string,
): Promise<{ delivered: boolean; channels: string[] }> {
  const body = input.link
    ? `${input.title}\n${input.summary}\n\n${input.link}`
    : `${input.title}\n${input.summary}`;

  if (resolveOwnerChannelChoice(projectRoot) === "email") {
    if (!ownerEmailAvailable(projectRoot)) return { delivered: false, channels: [] };
    try {
      await sendOwnerEmail(projectRoot, input.title, body);
      return { delivered: true, channels: ["email"] };
    } catch {
      return { delivered: false, channels: [] };
    }
  }

  if (!twilioSmsGatewayEnabled(projectRoot)) return { delivered: false, channels: [] };

  const phone = ownerSmsPhone(projectRoot);
  if (!phone) return { delivered: false, channels: [] };

  const receipt = await sendSmsWithReceipt(phone, body, SMS_RECEIPT_WAIT_MS);
  if (receipt.outcome === "undelivered") return { delivered: false, channels: [] };
  return { delivered: true, channels: ["sms"] };
}
