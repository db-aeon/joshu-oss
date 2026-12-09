import { handleOwnerReply, parseOwnerReply } from "../ownerPrompts/reply.js";
import { ownerPromptStore } from "../ownerPrompts/store.js";
import { ownerSmsPhone, phonesMatch, sendSms } from "../twilioSmsSend.js";

/**
 * Handle an inbound owner SMS as a reply to an owner prompt (change owner-prompt-store, task 4.2).
 * The SMS gateway calls it after the carrier keywords STOP, START, and HELP, and before a companion
 * turn. Every owner prompt that went by SMS is a candidate: approval requests of the action guard and
 * Hermes approval prompts of SMS turns and of other origins.
 *
 * Returns true when the text was an answer to an owner prompt: it resolved one, or the owner got the
 * list of open owner prompts (a bare YES or NO with more than one open), the answer that the request
 * already ended, or the answer that no such request is open. Otherwise returns false, and the text
 * goes to a companion turn ("yes" with no owner prompt, or a question).
 */
export async function handleSmsApprovalIngress(
  from: string,
  body: string,
  projectRoot = process.cwd(),
  deps: { sendSms?: (to: string, text: string) => Promise<unknown> } = {},
): Promise<boolean> {
  if (!parseOwnerReply(body)) return false;
  if (!phonesMatch(from, ownerSmsPhone())) return false;

  const outcome = await handleOwnerReply(ownerPromptStore(projectRoot), body, (prompt) => prompt.route === "sms");
  if (!outcome.handled) return false;
  if (outcome.replyText) await (deps.sendSms ?? sendSms)(from, outcome.replyText);
  if (outcome.prompt) console.log(`[owner-prompts] SMS reply for owner prompt ${outcome.prompt.id}: ${outcome.prompt.state}`);
  return true;
}
