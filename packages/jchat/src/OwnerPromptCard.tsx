/**
 * An owner prompt in jChat (changes owner-prompt-store, decision 8, and plain-approvals, decision 5):
 * a card with the question, the files that it is about, the time left, and the buttons while the owner
 * prompt is open, and one line at the step that asked after it ends.
 */
import React, { useEffect, useState } from "react";
import { ShieldAlert } from "lucide-react";

import { Button } from "./components/ui/button";
import { cn } from "./lib/utils";
import { endedOwnerPromptLine, openOwnerPrompts, ownerPromptView, type OwnerPromptCard as Card, type OwnerPromptChoice } from "./ownerPrompts";

export function OwnerPromptCard({
  card,
  now,
  onChoose,
}: {
  card: Card;
  now: number;
  onChoose: (card: Card, choice: OwnerPromptChoice) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const view = ownerPromptView(card, now);
  const choose = async (choice: OwnerPromptChoice) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await onChoose(card, choice);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={cn("grid gap-3 rounded-lg bg-surface p-4 shadow-md", card.arrived && "jc-arrives")} data-owner-prompt={card.id}>
      <div className="flex items-start gap-2">
        <ShieldAlert className="mt-0.5 size-4 shrink-0 text-warn" aria-hidden />
        <div className="grid min-w-0 gap-1">
          <div className="text-md font-semibold break-words">{card.step}</div>
          {card.detail ? <div className="text-md break-words text-muted-foreground">{card.detail}</div> : null}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {view.buttons.map((button) => (
          <Button
            key={button.choice}
            variant={button.choice === "deny" ? "outline" : "default"}
            disabled={busy}
            onClick={() => void choose(button.choice)}
          >
            {button.label}
          </Button>
        ))}
        <div className="text-sm text-muted-foreground" role="timer">
          {view.timeLeft}
        </div>
      </div>
      {error ? <div className="text-sm text-err">{error}</div> : null}
    </div>
  );
}

/** The open owner prompts of the chat, under its messages. A clock ticks each second while one is open. */
export function OwnerPromptCards({
  cards,
  onChoose,
}: {
  cards: Card[];
  onChoose: (card: Card, choice: OwnerPromptChoice) => Promise<void>;
}) {
  const [now, setNow] = useState(() => Date.now());
  const anyOpen = cards.some((card) => card.state === "open");
  useEffect(() => {
    if (!anyOpen) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [anyOpen]);
  // `now` is from the last tick, or from the first render when no card was open. A new card reads
  // the clock at once, so it does not show more time than it has.
  const shownNow = Math.max(now, Date.now());
  const open = openOwnerPrompts(cards, shownNow);
  if (open.length === 0) return null;
  return (
    <div className="flex flex-col gap-2 py-2">
      {open.map((card) => (
        <OwnerPromptCard key={card.id} card={card} now={shownNow} onChoose={onChoose} />
      ))}
    </div>
  );
}

/** One line for each ended owner prompt of a step, under the card of the step. */
export function EndedOwnerPrompts({ cards, stepId }: { cards: Card[]; stepId: string }) {
  return (
    <>
      {cards
        .filter((card) => card.stepId === stepId && card.state !== "open")
        .map((card) => (
          <div key={card.id} className="px-2 text-sm break-words text-muted-foreground" role="status">
            {endedOwnerPromptLine(card)}
          </div>
        ))}
    </>
  );
}
