/**
 * Production senders of the outbox of tasks (switch JOSHU_OWNER_PROJECTS on): Twilio SMS to the
 * owner mobile with the delivery receipt, email from the companion mailbox, and Slack and Telegram
 * through `hermes send` with the credentials of the Hermes gateway.
 */
import { ownerEmailAvailable, sendOwnerEmail } from "../../ownerTextChannel.js";
import { ownerCallbackConfigured } from "../../realtimeGoals/voiceCallback.js";
import { reportFilesInText } from "../../research/reportLinks.js";
import { smsModelReplyPlaintext } from "../../smsModelReplyPlaintext.js";
import { fetchSmsStatus, ownerSmsPhone, sendSms, twilioSmsGatewayEnabled } from "../../twilioSmsSend.js";
import { readOwnerEmailThread, replySubject } from "./emailPlatform.js";
import { hermesSendMessage, type HermesSendOptions } from "./hermesSend.js";
import type { TaskOutboxSenders } from "./taskDispatcher.js";

export function createTaskOutboxSenders(
  projectRoot: string,
  callbacksWired: () => boolean,
  hermesOptions: HermesSendOptions = {},
): TaskOutboxSenders {
  return {
    capabilities: () => ({
      sms: twilioSmsGatewayEnabled(projectRoot) && Boolean(ownerSmsPhone(projectRoot)),
      email: ownerEmailAvailable(projectRoot),
      slack: true,
      telegram: true,
      callback: callbacksWired() && ownerCallbackConfigured(projectRoot),
    }),

    async sendText(route, address, text, _dedupeKey, subject) {
      if (route === "email") {
        // A task that the owner asked for by email answers in the thread of the request (change
        // owner-email-companion-turn): a reply to the latest email of the owner in that thread.
        const thread = address.threadId ? await readOwnerEmailThread(projectRoot, address.threadId) : null;
        const replyToMessageId = thread?.latestMessageId || address.messageId;
        const sent = replyToMessageId
          ? await sendOwnerEmail(projectRoot, replySubject(thread?.subject || subject || ""), text, { replyToMessageId })
          : await sendOwnerEmail(projectRoot, subject ?? "Update from your assistant", text);
        return { ok: true, providerId: sent.messageId };
      }
      if (route === "sms") {
        // Only the owner mobile gets texts about tasks.
        const to = ownerSmsPhone(projectRoot);
        if (!to) return { ok: false, error: "owner mobile not configured" };
        // A question is the block reason that the worker wrote, maybe with markdown: an SMS gets plain
        // text with the same words.
        const sids = await sendSms(to, smsModelReplyPlaintext(text));
        return sids.length > 0 ? { ok: true, pendingIds: sids } : { ok: false, error: "empty SMS" };
      }
      const sent = await hermesSendMessage(
        {
          platform: route,
          chatId: address.replyAddress ?? "",
          threadId: address.threadId,
          text,
          files: reportFilesInText(projectRoot, text),
        },
        hermesOptions,
      );
      return { ok: sent.ok, providerId: sent.providerId, error: sent.error };
    },

    smsStatus: (sid) => fetchSmsStatus(sid),
  };
}
