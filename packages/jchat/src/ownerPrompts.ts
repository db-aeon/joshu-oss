/**
 * The owner prompts of the open chat in jChat (changes owner-prompt-store, decision 8, and
 * plain-approvals, decision 5).
 *
 * The jChat relay sends event `prompt` for each change of an owner prompt of the chat, and `open` gives
 * the open owner prompts again. An open owner prompt is a card. An ended one is a line at the step that
 * asked, until the owner opens another chat. Pure functions only, so tests can check each state.
 */

export type OwnerPromptChoice = "once" | "deny";
export type OwnerPromptState = "open" | "approved" | "denied" | "expired" | "cancelled";

/** What the step does; it names the yes button. */
export type OwnerPromptEffect = "delete" | "send" | "protected" | "publish";

/** An owner prompt as the relay sends it (`JChatOwnerPrompt` in src/jchat/relay.ts). */
export type RelayOwnerPrompt = {
  id: number;
  step: string;
  detail?: string;
  effect?: OwnerPromptEffect;
  choices: OwnerPromptChoice[];
  state: OwnerPromptState;
  choice?: OwnerPromptChoice;
  endedBy?: string;
  expiresInMs: number;
};

export type OwnerPromptCard = {
  id: number;
  step: string;
  detail?: string;
  effect?: OwnerPromptEffect;
  choices: OwnerPromptChoice[];
  state: OwnerPromptState;
  choice?: OwnerPromptChoice;
  endedBy?: string;
  /** The expiry on the clock of the browser. */
  deadline: number;
  /** The step of the chat that asked. Without it, jChat shows no line after the end. */
  stepId?: string;
  /** The owner prompt came while the chat was open, so its card moves into its place (change jchat-motion). */
  arrived?: boolean;
};

/** The button labels. docs/user-manual/07-safety-and-approvals.md names them too. */
const YES_LABELS: Record<OwnerPromptEffect, string> = { delete: "Yes, delete", send: "Yes, send", protected: "Yes, go ahead", publish: "Put online" };

function choiceLabel(choice: OwnerPromptChoice, effect?: OwnerPromptEffect): string {
  // The request to put a public app online (change public-apps) is no step that runs, so "No" would read wrong.
  if (choice === "deny") return effect === "publish" ? "Not now" : "No";
  return effect ? YES_LABELS[effect] : "Yes, go ahead";
}

const STATES: readonly OwnerPromptState[] = ["open", "approved", "denied", "expired", "cancelled"];
const CHOICES: readonly OwnerPromptChoice[] = ["once", "deny"];

function parse(raw: unknown): RelayOwnerPrompt | null {
  if (!raw || typeof raw !== "object") return null;
  const p = raw as Record<string, unknown>;
  const id = Number(p.id);
  const state = p.state as OwnerPromptState;
  if (!Number.isInteger(id) || id <= 0 || !STATES.includes(state)) return null;
  return {
    id,
    step: typeof p.step === "string" ? p.step : "",
    ...(typeof p.detail === "string" && p.detail ? { detail: p.detail } : {}),
    ...(typeof p.effect === "string" && Object.hasOwn(YES_LABELS, p.effect) ? { effect: p.effect as OwnerPromptEffect } : {}),
    choices: Array.isArray(p.choices) ? (p.choices.filter((c) => CHOICES.includes(c as OwnerPromptChoice)) as OwnerPromptChoice[]) : [],
    state,
    ...(CHOICES.includes(p.choice as OwnerPromptChoice) ? { choice: p.choice as OwnerPromptChoice } : {}),
    ...(typeof p.endedBy === "string" ? { endedBy: p.endedBy } : {}),
    expiresInMs: typeof p.expiresInMs === "number" && p.expiresInMs > 0 ? p.expiresInMs : 0,
  };
}

/**
 * Apply one owner prompt from the relay. A new open owner prompt gets a card with the step that runs
 * (`stepId`), and `arrived` when a live event brought it; an ended one updates its card. An ended owner
 * prompt with no card stays out, and an ended card never opens again.
 */
export function applyOwnerPrompt(cards: OwnerPromptCard[], raw: unknown, now = Date.now(), stepId?: string, arrived = false): OwnerPromptCard[] {
  const prompt = parse(raw);
  if (!prompt) return cards;
  const index = cards.findIndex((card) => card.id === prompt.id);
  if (index < 0) {
    if (prompt.state !== "open") return cards;
    const { expiresInMs, ...rest } = prompt;
    return [...cards, { ...rest, deadline: now + expiresInMs, ...(stepId ? { stepId } : {}), ...(arrived ? { arrived } : {}) }];
  }
  const card = cards[index];
  if (card.state !== "open") return cards;
  const next = [...cards];
  const { expiresInMs, ...rest } = prompt;
  next[index] = { ...card, ...rest, deadline: prompt.state === "open" ? now + expiresInMs : card.deadline };
  return next;
}

/**
 * The open owner prompts that `open` gave. An open card that is not in the list ended while this window
 * did not hear it, so nobody knows here how it ended: state `cancelled` with no `endedBy`.
 */
export function syncOpenOwnerPrompts(cards: OwnerPromptCard[], open: unknown, now = Date.now()): OwnerPromptCard[] {
  const list = Array.isArray(open) ? open : [];
  const ids = new Set(list.map((raw) => parse(raw)?.id).filter((id): id is number => typeof id === "number"));
  let next = cards.map((card) => (card.state === "open" && !ids.has(card.id) ? { ...card, state: "cancelled" as const, endedBy: undefined } : card));
  for (const raw of list) next = applyOwnerPrompt(next, raw, now);
  return next;
}

function timeLeftText(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  if (seconds >= 120) return `${Math.ceil(seconds / 60)} minutes left`;
  if (seconds >= 60) return "1 minute left";
  return seconds === 1 ? "1 second left" : `${seconds} seconds left`;
}

/** The cards to show: an owner prompt whose time is up has no card, also before its end event comes. */
export function openOwnerPrompts(cards: OwnerPromptCard[], now = Date.now()): OwnerPromptCard[] {
  return cards.filter((card) => card.state === "open" && card.deadline > now);
}

export type OwnerPromptView = {
  timeLeft: string;
  buttons: Array<{ choice: OwnerPromptChoice; label: string }>;
};

/** What the card of an open owner prompt shows at time `now`. */
export function ownerPromptView(card: OwnerPromptCard, now = Date.now()): OwnerPromptView {
  return {
    timeLeft: timeLeftText(card.deadline - now),
    buttons: card.choices.map((choice) => ({ choice, label: choiceLabel(choice, card.effect) })),
  };
}

/** The line at the step after the owner prompt ended, or null while it is open. */
export function endedOwnerPromptLine(card: OwnerPromptCard): string | null {
  const action = card.step.replace(/\?$/, "");
  switch (card.state) {
    case "open":
      return null;
    case "approved":
      return `You said yes: ${action}`;
    case "denied":
      return `You said no: ${action}`;
    case "expired":
      return `No answer in time, so this did not run: ${action}`;
    case "cancelled":
      return card.endedBy ? `Stopped before you answered: ${action}` : `This request ended: ${action}`;
  }
}
