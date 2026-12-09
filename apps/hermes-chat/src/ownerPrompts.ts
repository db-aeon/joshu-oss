/**
 * The owner prompts of the open chat as jChat cards (change owner-prompt-store, design.md, decision 8).
 *
 * The jChat relay sends event `prompt` for each change of an owner prompt of the chat, and `open` gives
 * the open owner prompts again. A card keeps its end state until the owner opens another chat. Pure
 * functions only, so tests can check each state.
 */

export type OwnerPromptChoice = "once" | "session" | "deny";
export type OwnerPromptState = "open" | "approved" | "denied" | "expired" | "cancelled";

/** An owner prompt as the relay sends it (`JChatOwnerPrompt` in src/jchat/relay.ts). */
export type RelayOwnerPrompt = {
  id: number;
  step: string;
  choices: OwnerPromptChoice[];
  state: OwnerPromptState;
  choice?: OwnerPromptChoice;
  endedBy?: string;
  expiresInMs: number;
};

export type OwnerPromptCard = {
  id: number;
  step: string;
  choices: OwnerPromptChoice[];
  state: OwnerPromptState;
  choice?: OwnerPromptChoice;
  endedBy?: string;
  /** The expiry on the clock of the browser. */
  deadline: number;
};

/** The button labels. docs/user-manual/07-safety-and-approvals.md names them too. */
export const CHOICE_LABELS: Record<OwnerPromptChoice, string> = {
  once: "Allow once",
  session: "Allow for this chat",
  deny: "Deny",
};

const STATES: readonly OwnerPromptState[] = ["open", "approved", "denied", "expired", "cancelled"];
const CHOICES: readonly OwnerPromptChoice[] = ["once", "session", "deny"];

function parse(raw: unknown): RelayOwnerPrompt | null {
  if (!raw || typeof raw !== "object") return null;
  const p = raw as Record<string, unknown>;
  const id = Number(p.id);
  const state = p.state as OwnerPromptState;
  if (!Number.isInteger(id) || id <= 0 || !STATES.includes(state)) return null;
  return {
    id,
    step: typeof p.step === "string" ? p.step : "",
    choices: Array.isArray(p.choices) ? (p.choices.filter((c) => CHOICES.includes(c as OwnerPromptChoice)) as OwnerPromptChoice[]) : [],
    state,
    ...(CHOICES.includes(p.choice as OwnerPromptChoice) ? { choice: p.choice as OwnerPromptChoice } : {}),
    ...(typeof p.endedBy === "string" ? { endedBy: p.endedBy } : {}),
    expiresInMs: typeof p.expiresInMs === "number" && p.expiresInMs > 0 ? p.expiresInMs : 0,
  };
}

/**
 * Apply one owner prompt from the relay. A new open owner prompt gets a card; an ended one updates its
 * card. An ended owner prompt with no card stays out, and an ended card never opens again.
 */
export function applyOwnerPrompt(cards: OwnerPromptCard[], raw: unknown, now = Date.now()): OwnerPromptCard[] {
  const prompt = parse(raw);
  if (!prompt) return cards;
  const index = cards.findIndex((card) => card.id === prompt.id);
  if (index < 0) {
    if (prompt.state !== "open") return cards;
    const { expiresInMs, ...rest } = prompt;
    return [...cards, { ...rest, deadline: now + expiresInMs }];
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
 * did not hear it, so it shows that the request ended.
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

export type OwnerPromptView = {
  badge: string;
  badgeVariant: "warn" | "ok" | "err" | "default";
  /** The time left for an open card, or the end state in words. */
  note: string;
  buttons: Array<{ choice: OwnerPromptChoice; label: string }>;
};

/** What the card shows at time `now`. */
export function ownerPromptView(card: OwnerPromptCard, now = Date.now()): OwnerPromptView {
  switch (card.state) {
    case "open":
      if (card.deadline <= now) return { badge: "Expired", badgeVariant: "default", note: "Nobody answered in time. The step did not run.", buttons: [] };
      return {
        badge: "Waits on you",
        badgeVariant: "warn",
        note: timeLeftText(card.deadline - now),
        buttons: card.choices.map((choice) => ({ choice, label: CHOICE_LABELS[choice] })),
      };
    case "approved":
      return card.choice === "session"
        ? { badge: "Allowed for this chat", badgeVariant: "ok", note: "You allowed this kind of step for the rest of this chat.", buttons: [] }
        : { badge: "Allowed once", badgeVariant: "ok", note: "You allowed this step once.", buttons: [] };
    case "denied":
      return { badge: "Denied", badgeVariant: "err", note: "You denied this step. It did not run.", buttons: [] };
    case "expired":
      return { badge: "Expired", badgeVariant: "default", note: "Nobody answered in time. The step did not run.", buttons: [] };
    case "cancelled":
      return { badge: "Ended", badgeVariant: "default", note: "This request ended before an answer. The step did not run.", buttons: [] };
  }
}
