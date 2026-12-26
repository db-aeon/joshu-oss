/**
 * The texts that the owner gets about owner prompts (spec owner-prompts, requirement "The text of an
 * owner prompt names the step, the number, and the time"). The time comes from the expiry.
 */
import type { OwnerPrompt } from "./types.js";

const STEP_MAX = 180;

function short(text: string, max = STEP_MAX): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** The time left before the expiry, in whole minutes (at least 1) or seconds under a minute. */
export function timeLeft(prompt: OwnerPrompt, now = Date.now()): string {
  const ms = Math.max(0, Date.parse(prompt.expiresAt) - now);
  if (ms < 60_000) {
    const seconds = Math.max(1, Math.round(ms / 1000));
    return `${seconds} second${seconds === 1 ? "" : "s"}`;
  }
  const minutes = Math.round(ms / 60_000);
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
}

/**
 * The message of an owner prompt on SMS, Slack, or Telegram. `details` go between the step and the
 * reply line, for example the recipients and the full text of an email of the action guard.
 */
export function ownerPromptMessage(prompt: OwnerPrompt, now = Date.now(), details: string[] = []): string {
  const from = prompt.requestLabel ? ` (from ${prompt.requestLabel})` : "";
  if (prompt.kind === "public_app_publish") {
    return [
      `Your companion asks for your OK${from}:`,
      short(prompt.step),
      ...(prompt.detail ? [prompt.detail] : []),
      ...details,
      `Reply YES ${prompt.id} to put it online or NO ${prompt.id} to leave it as it is. If you don't answer in ${timeLeft(prompt, now)}, it stays as it is.`,
    ].join("\n");
  }
  return [
    `Your companion asks for your OK${from}:`,
    short(prompt.step),
    ...(prompt.detail ? [prompt.detail] : []),
    ...details,
    `Reply YES ${prompt.id} to allow it or NO ${prompt.id} to deny it. If you don't answer in ${timeLeft(prompt, now)}, it won't run.`,
  ].join("\n");
}

/** The answer to a bare YES or NO while more than one owner prompt of the chat is open. */
export function ambiguousReplyMessage(open: OwnerPrompt[], now = Date.now()): string {
  const lines = open.map((p) => `${p.id}: ${short(p.step, 120)} (${timeLeft(p, now)} left)`);
  const first = open[0]?.id ?? 1;
  return [`More than one request is open. Reply with the number, for example YES ${first} or NO ${first}.`, ...lines].join("\n");
}

const END_WORDS: Record<Exclude<OwnerPrompt["state"], "open">, string> = {
  approved: "was already approved",
  denied: "was already denied",
  expired: "ended because the time ran out",
  cancelled: "ended before you answered",
};

/** The answer to a reply to an owner prompt that has ended. */
export function endedReplyMessage(prompt: OwnerPrompt): string {
  const state = prompt.state === "open" ? "expired" : prompt.state;
  return `Request ${prompt.id} ${END_WORDS[state]}. Nothing changed.`;
}

/** The answer to a reply with a number that is not open in this chat. */
export function unknownIdReplyMessage(id: number): string {
  return `No open request ${id} was sent here. Nothing changed.`;
}

/** The confirmation after a reply resolved an owner prompt. */
export function resolvedReplyMessage(prompt: OwnerPrompt): string {
  return prompt.state === "approved" ? `OK, request ${prompt.id} is approved.` : `OK, request ${prompt.id} is denied.`;
}
