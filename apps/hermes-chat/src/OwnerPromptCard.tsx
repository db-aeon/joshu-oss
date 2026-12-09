/**
 * The card of an owner prompt in jChat (change owner-prompt-store, design.md, decision 8): the step, the
 * time left, and one button for each choice; the end state without buttons once the owner prompt ends.
 */
import React, { useEffect, useState } from "react";
import { ShieldAlert } from "lucide-react";

import { Badge } from "./components/ui/badge";
import { Button } from "./components/ui/button";
import { cn } from "./lib/utils";
import { ownerPromptView, type OwnerPromptCard as Card, type OwnerPromptChoice } from "./ownerPrompts";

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
  const open = view.buttons.length > 0;
  return (
    <div className={cn("grid gap-3 rounded-lg bg-surface p-4", open ? "shadow-md" : "shadow-sm")} data-owner-prompt={card.id} data-state={card.state}>
      <div className="flex flex-wrap items-center gap-2">
        <ShieldAlert className="size-4 text-warn" aria-hidden />
        <div className="text-base font-semibold">Your companion asks for your OK</div>
        <Badge variant={view.badgeVariant}>{view.badge}</Badge>
      </div>
      <div className="text-md whitespace-pre-wrap">{card.step}</div>
      {open ? (
        <div className="flex flex-wrap gap-2">
          {view.buttons.map((button) => (
            <Button
              key={button.choice}
              variant={button.choice === "deny" ? "outline" : "default"}
              className="h-auto min-h-8 py-1 whitespace-normal"
              disabled={busy}
              onClick={() => void choose(button.choice)}
            >
              {button.label}
            </Button>
          ))}
        </div>
      ) : null}
      <div className="text-sm text-muted-foreground" role={open ? "timer" : "status"}>
        {view.note}
      </div>
      {error ? <div className="text-sm text-err">{error}</div> : null}
    </div>
  );
}

/** The cards of the open chat, under its messages. A clock ticks each second while a card is open. */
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
  if (cards.length === 0) return null;
  // `now` is from the last tick, or from the first render when no card was open. A new card reads
  // the clock at once, so it does not show more time than it has.
  const shownNow = Math.max(now, Date.now());
  return (
    <div className="flex flex-col gap-2 py-2">
      {cards.map((card) => (
        <OwnerPromptCard key={card.id} card={card} now={shownNow} onChoose={onChoose} />
      ))}
    </div>
  );
}
