/**
 * Whether a direct channel is set up on the box (change owner-direct-channels, task 1.1). The
 * owner tasks refuse a named channel that is not set up. The checks are the same ones that the
 * outbox of tasks uses for its capabilities (`createTaskOutboxSenders` in
 * src/ownerChannel/outbox/taskSenders.ts), so a named channel that passes here is one that the
 * outbox can use.
 */
import { resolveMessagingBotToken } from "../hermesMessagingEnv.js";
import { ownerEmailAvailable } from "../ownerTextChannel.js";
import { ownerCallbackConfigured } from "../realtimeGoals/voiceCallback.js";
import { ownerSmsPhone, twilioSmsGatewayEnabled } from "../twilioSmsSend.js";
import type { DirectChannel } from "./types.js";

/**
 * - sms: the Twilio SMS gateway is on and the box knows the owner mobile.
 * - email: the companion mailbox can email the owner.
 * - call: callbacks are configured (the owner mobile and Twilio voice).
 * - slack, telegram: the box has a bot token for that connection, also when the token is only in
 *   the file of the Hermes gateway.
 */
export function directChannelSetUp(projectRoot: string, channel: DirectChannel): boolean {
  switch (channel) {
    case "sms":
      return twilioSmsGatewayEnabled(projectRoot) && Boolean(ownerSmsPhone(projectRoot));
    case "email":
      return ownerEmailAvailable(projectRoot);
    case "call":
      return ownerCallbackConfigured(projectRoot);
    case "slack":
      return Boolean(resolveMessagingBotToken("SLACK_BOT_TOKEN", projectRoot));
    case "telegram":
      return Boolean(resolveMessagingBotToken("TELEGRAM_BOT_TOKEN", projectRoot));
    default:
      return false;
  }
}
