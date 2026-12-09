/**
 * Delivery of an owner prompt of Hermes by SMS (change owner-prompt-store, task 4.3): for an SMS turn
 * and for every origin that is not interactive and not email (a Kanban task, a phone call). The text
 * goes to the owner mobile on every channel choice, as each approval request does, and the owner
 * message record keeps it. The action guard sends its own owner prompts with a delivery receipt
 * (src/ownerChannel/notify.ts).
 */
import { OwnerMessageRecord } from "../ownerChannel/messageRecord.js";
import { ownerSmsPhone, sendSms, twilioSmsGatewayEnabled } from "../twilioSmsSend.js";

export type OwnerPromptSmsResult = { ok: true } | { ok: false; error: string };

export async function sendOwnerPromptSms(text: string, projectRoot = process.cwd()): Promise<OwnerPromptSmsResult> {
  if (!twilioSmsGatewayEnabled(projectRoot)) return { ok: false, error: "owner SMS is not set up" };
  const phone = ownerSmsPhone(projectRoot);
  if (!phone) return { ok: false, error: "owner mobile is not set" };
  try {
    await sendSms(phone, text);
  } catch (error) {
    return { ok: false, error: `SMS send failed: ${(error as Error).message}` };
  }
  try {
    await OwnerMessageRecord.forProject(projectRoot).append({ channel: "sms", direction: "out", text, delivered: true });
  } catch (error) {
    console.warn(`[owner-prompts] owner message record failed: ${(error as Error).message}`);
  }
  return { ok: true };
}
