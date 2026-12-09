/**
 * A reply of the owner to an owner prompt (design.md, decision 5). One parser and one matcher for the
 * SMS ingress and for the reply route of Slack and Telegram.
 *
 * The parser came from src/actionGuard/approvalReply.ts and keeps its words and its rule for short
 * confirmations ("yes please"). It adds an optional number after the first word ("YES 2", "no #12").
 */
import {
  ambiguousReplyMessage,
  endedReplyMessage,
  resolvedReplyMessage,
  unknownIdReplyMessage,
} from "./text.js";
import type { OwnerPromptStore } from "./store.js";
import type { OwnerPrompt, OwnerPromptChoice } from "./types.js";

export type ParsedReply = { verb: "yes" | "no"; id?: number };

const APPROVE = new Set(["y", "yes", "approve", "approved", "ok", "okay"]);
const DENY = new Set(["n", "no", "deny", "denied", "reject", "rejected"]);
const NUMBER = /^#?(\d{1,9})$/;

/** Map a reply text to a yes or a no, with the number of an owner prompt when the reply has one. */
export function parseOwnerReply(text: string): ParsedReply | null {
  const normalized = text.trim().toLowerCase().replace(/[.!]+$/g, "");
  if (!normalized) return null;
  const words = normalized.split(/\s+/).filter(Boolean);
  const first = (words[0] ?? "").replace(/[,:]+$/, "");
  const verb = APPROVE.has(first) ? "yes" : DENY.has(first) ? "no" : null;
  if (!verb) return null;
  const number = NUMBER.exec(words[1] ?? "");
  if (words.length === 1) return { verb };
  if (number && words.length === 2) return { verb, id: Number(number[1]) };
  // First-word match only for short confirmations ("yes please", "ok 2 thanks"), not for
  // conversational text ("Ok on Nevada. Before I blocked it...").
  if (words.length > 4 || normalized.length > 40) return null;
  return number ? { verb, id: Number(number[1]) } : { verb };
}

/** The decision of src/actionGuard/approvalReply.ts, on top of parseOwnerReply. */
export function parseApprovalReply(text: string): "approved" | "denied" | null {
  const parsed = parseOwnerReply(text);
  return parsed ? (parsed.verb === "yes" ? "approved" : "denied") : null;
}

/** How long after its end an owner prompt still takes a bare YES or NO as a late reply. */
export const LATE_REPLY_MS = 30 * 60 * 1000;

export type ReplyMatch =
  | { kind: "resolve"; prompt: OwnerPrompt; choice: OwnerPromptChoice }
  | { kind: "ambiguous"; open: OwnerPrompt[] }
  | { kind: "ended"; prompt: OwnerPrompt }
  | { kind: "unknown_id"; id: number }
  | { kind: "none" };

/**
 * Match a parsed reply to the owner prompts that went to the chat of the reply (`candidates`, open
 * and ended). A YES approves once; only the jChat card offers session.
 */
export function matchReply(parsed: ParsedReply, candidates: OwnerPrompt[], now = Date.now()): ReplyMatch {
  const choice: OwnerPromptChoice = parsed.verb === "yes" ? "once" : "deny";
  if (parsed.id !== undefined) {
    const prompt = candidates.find((p) => p.id === parsed.id);
    if (!prompt) return { kind: "unknown_id", id: parsed.id };
    return prompt.state === "open" ? { kind: "resolve", prompt, choice } : { kind: "ended", prompt };
  }
  const open = candidates.filter((p) => p.state === "open").sort((a, b) => a.id - b.id);
  if (open.length === 1) return { kind: "resolve", prompt: open[0]!, choice };
  if (open.length > 1) return { kind: "ambiguous", open };
  const late = candidates
    // Only a request that ended without an answer: after an answer, a bare YES or NO is a new message
    // for the companion (for example the answer to its next question), not a second answer.
    .filter((p) => (p.state === "expired" || p.state === "cancelled") && p.endedAt && now - Date.parse(p.endedAt) <= LATE_REPLY_MS)
    .sort((a, b) => Date.parse(b.endedAt!) - Date.parse(a.endedAt!))[0];
  return late ? { kind: "ended", prompt: late } : { kind: "none" };
}

export type ReplyOutcome = {
  /** True when the reply was an answer to an owner prompt; then no companion turn runs for it. */
  handled: boolean;
  /** The text to send back to the owner in the same chat. */
  replyText?: string;
  prompt?: OwnerPrompt;
};

/**
 * Handle a reply of the owner in one chat. `isCandidate` selects the owner prompts that went to that
 * chat. A reply that is no answer, or that matches no owner prompt of the chat, is not handled and
 * goes to the companion.
 */
export async function handleOwnerReply(
  store: OwnerPromptStore,
  text: string,
  isCandidate: (prompt: OwnerPrompt) => boolean,
  now = Date.now(),
): Promise<ReplyOutcome> {
  const parsed = parseOwnerReply(text);
  if (!parsed) return { handled: false };
  const candidates = await store.list(isCandidate);
  const match = matchReply(parsed, candidates, now);
  switch (match.kind) {
    case "none":
      return { handled: false };
    case "unknown_id": {
      // The request may have gone to another chat and ended there, for example by a click on its card
      // in jChat. Then the owner learns that it ended. An open request of another chat stays unknown here.
      const other = await store.get(match.id);
      if (other && other.state !== "open") return { handled: true, replyText: endedReplyMessage(other), prompt: other };
      return { handled: true, replyText: unknownIdReplyMessage(match.id) };
    }
    case "ambiguous":
      return { handled: true, replyText: ambiguousReplyMessage(match.open, now) };
    case "ended":
      return { handled: true, replyText: endedReplyMessage(match.prompt), prompt: match.prompt };
    case "resolve": {
      const result = await store.resolve(match.prompt.id, match.choice, "reply");
      if (result.ok) return { handled: true, replyText: resolvedReplyMessage(result.prompt), prompt: result.prompt };
      const ended = result.prompt ?? match.prompt;
      return { handled: true, replyText: endedReplyMessage(ended), prompt: ended };
    }
  }
}
