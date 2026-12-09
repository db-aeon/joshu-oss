import { ActionGuardUnavailableError } from "../actionGuard/errors.js";
import { formatApprovalMessage } from "../actionGuard/approvalMessage.js";
import type { OwnerPrompt } from "../ownerPrompts/types.js";
import {
  ownerSmsPhone,
  SMS_RECEIPT_WAIT_MS,
  sendSmsWithReceipt,
  twilioSmsGatewayEnabled,
} from "../twilioSmsSend.js";

/** The companion reads these reasons and tells the owner, so they say what happened and the fix. */
const NO_APPROVAL =
  "Approvals are on, but the box cannot ask the owner, so this action did not run.";
const OWNER_FIX =
  "Tell the owner to set up the owner mobile and Twilio texting in the Telephone app, or to turn approvals off in the Safety app.";

/**
 * Text the owner prompt of an approval request to the owner, on every channel choice. Throws
 * ActionGuardUnavailableError when the SMS send fails or the SMS is undelivered: the owner cannot
 * answer an approval request that never reached the phone.
 */
export async function notifyOwnerForApproval(
  prompt: OwnerPrompt,
  actionId: string,
  summary: Record<string, unknown>,
  projectRoot = process.cwd(),
): Promise<"sms"> {
  if (!twilioSmsGatewayEnabled(projectRoot)) {
    throw new ActionGuardUnavailableError(
      "owner_channel_sms_not_configured",
      `${NO_APPROVAL} The box has no Twilio texting with an owner mobile. ${OWNER_FIX}`,
    );
  }

  const ownerPhone = ownerSmsPhone(projectRoot);
  if (!ownerPhone) {
    throw new ActionGuardUnavailableError(
      "owner_channel_not_linked",
      `${NO_APPROVAL} The owner mobile is not set. ${OWNER_FIX}`,
    );
  }

  const text = formatApprovalMessage(prompt, actionId, summary);
  try {
    const receipt = await sendSmsWithReceipt(ownerPhone, text, SMS_RECEIPT_WAIT_MS);
    if (receipt.outcome === "undelivered") throw new Error(`SMS undelivered (${receipt.detail})`);
    return "sms";
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new ActionGuardUnavailableError(
      "owner_channel_sms_delivery_failed",
      `SMS approval notification failed: ${detail}. The approval text did not reach the owner, so this action did not run. ${OWNER_FIX}`,
    );
  }
}
