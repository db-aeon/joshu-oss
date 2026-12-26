import React from "react";
import { ChevronDown } from "lucide-react";
import { Button, cn, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@joshu/jchat";

import type { BridgeSuggestion, ChangeSetting } from "./officeBridge.js";
import type { OfficePanelSession, PanelView } from "./officePanelSession.js";

const STATE_TEXT: Record<BridgeSuggestion["state"], string> = {
  open: "",
  approved: "Approved",
  denied: "Denied",
  refused: "Not changed",
  withdrawn: "",
  undone: "Undone",
};

/** Old and new result of the suggested formulas, for example "$36,000 becomes $50,000". */
function resultText(s: BridgeSuggestion, results: string[] | undefined): string {
  const cells = s.target.cells;
  if (!cells || !results?.length) return "";
  return results
    .map((next, i) => {
      const was = cells[i]!.shown;
      const line = !was ? next : was === next ? `${next}, as before` : `${was} becomes ${next}`;
      return cells.length > 1 ? `${cells[i]!.at}: ${line}` : line;
    })
    .join("\n");
}

/** One line of a card: what is there now, or what the companion suggests. */
function TextLine({ label, mono, children }: { label: string; mono: boolean; children: React.ReactElement }): React.ReactElement {
  return (
    <span className="mt-1 grid grid-cols-[3.2rem_minmax(0,1fr)] items-baseline">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className={mono ? "font-mono text-xs" : undefined}>{children}</span>
    </span>
  );
}

/** A format in words, with a sample in front of each color code. */
function FormatText({ text }: { text: string }): React.ReactElement {
  return (
    <>
      {text.split(/(#[0-9A-F]{6})/i).map((part, i) =>
        i % 2 ? (
          <span key={i} className="whitespace-nowrap">
            <span className="mr-1 inline-block size-2.5 rounded-[2px] border border-border align-baseline" style={{ background: part }} />
            {part}
          </span>
        ) : (
          part
        ),
      )}
    </>
  );
}

function Content({ s }: { s: BridgeSuggestion }): React.ReactElement {
  const mono = s.old.startsWith("=") || s.new.startsWith("=") || (s.target.cells?.length ?? 0) > 1;
  return (
    <span className="block max-h-56 overflow-y-auto break-words whitespace-pre-wrap">
      {s.old ? (
        <TextLine label={s.new ? "Old" : "Remove"} mono={mono}>
          <del className="text-err">{s.old}</del>
        </TextLine>
      ) : null}
      {s.new ? (
        <TextLine label={s.old ? "New" : "Add"} mono={mono}>
          <ins className="text-ok no-underline">{s.new}</ins>
        </TextLine>
      ) : null}
      {s.format && !s.new ? (
        <>
          <TextLine label="Old" mono={false}>
            <span className="text-muted-foreground">
              <FormatText text={s.format.old} />
            </span>
          </TextLine>
          <TextLine label="New" mono={false}>
            <span>
              <FormatText text={s.format.new} />
            </span>
          </TextLine>
        </>
      ) : s.format ? (
        <TextLine label="Format" mono={false}>
          <span>
            <FormatText text={s.format.new} />
          </span>
        </TextLine>
      ) : null}
    </span>
  );
}

/** Approve or Deny, with a menu for the owner who does not want to decide each time. */
function DecideButton({
  s,
  decision,
  disabled,
  view,
  session,
}: {
  s: BridgeSuggestion;
  decision: "approved" | "denied";
  disabled: boolean;
  view: PanelView;
  session: OfficePanelSession;
}): React.ReactElement {
  const label = decision === "approved" ? "Approve" : "Deny";
  const setting: ChangeSetting = decision === "approved" ? "apply" : "off";
  const variant = decision === "approved" ? "default" : "outline";
  const decide = (): void => session.decide(s, decision);
  if (view.setting === setting) {
    return (
      <Button variant={variant} size="sm" disabled={disabled} onClick={decide}>
        {label}
      </Button>
    );
  }
  return (
    <div className="flex">
      <Button variant={variant} size="sm" className="rounded-r-none" disabled={disabled} onClick={decide}>
        {label}
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant={variant}
            size="sm"
            className={cn("w-6 rounded-l-none px-0", decision === "approved" ? "border-l border-l-primary-foreground/30" : "border-l-0")}
            disabled={disabled}
            aria-label={`More choices for ${label}`}
          >
            <ChevronDown />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuItem
            onSelect={() => {
              void session.chooseSetting(setting);
              decide();
            }}
          >
            {label} and don't ask again
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

function Card({
  s,
  view,
  session,
  canAsk,
  onAskAgain,
}: {
  s: BridgeSuggestion;
  view: PanelView;
  session: OfficePanelSession;
  canAsk: boolean;
  onAskAgain: (s: BridgeSuggestion) => void;
}): React.ReactElement {
  const working = view.working.has(s.id);
  const result = resultText(s, view.results.get(s.id));
  const problem = s.state === "refused" ? s.note : view.problems.get(s.id);
  return (
    <li className="overflow-hidden rounded-lg border border-border bg-surface" data-state={s.state}>
      <button
        type="button"
        className="block w-full cursor-pointer px-3 pt-2 pb-1.5 text-left hover:bg-hover"
        onClick={() => session.show(s)}
        title="Show the place in the file"
      >
        {s.place ? <strong className="font-semibold">{s.place}</strong> : null}
        <Content s={s} />
        {result ? <span className="mt-1 block font-semibold whitespace-pre-wrap">{result}</span> : null}
        {s.reason ? <span className="mt-1 block text-muted-foreground">{s.reason}</span> : null}
      </button>
      {problem ? (
        <p className="bg-warn-tint px-3 py-1.5 text-warn" role="status">
          {problem}
        </p>
      ) : null}
      <div className="flex gap-1.5 px-3 pt-1 pb-2.5">
        {s.state === "refused" ? (
          <Button variant="outline" size="sm" disabled={!canAsk} onClick={() => onAskAgain(s)}>
            Ask again
          </Button>
        ) : (
          <>
            <DecideButton s={s} decision="approved" disabled={working} view={view} session={session} />
            <DecideButton s={s} decision="denied" disabled={working} view={view} session={session} />
          </>
        )}
      </div>
    </li>
  );
}

/** One line for a suggestion that needs no click: decided, or on its way into the file. */
function DecidedRow({ s, view, session }: { s: BridgeSuggestion; view: PanelView; session: OfficePanelSession }): React.ReactElement {
  const text = (s.new || s.format?.new || s.old).replace(/\s+/g, " ");
  const label = s.state === "open" ? "Changing" : s.state === "approved" && s.auto ? "Changed" : STATE_TEXT[s.state];
  const problem = s.state === "approved" ? view.problems.get(s.id) : undefined;
  return (
    <li className="text-muted-foreground">
      <div className="flex items-center gap-1">
        <button
          type="button"
          className="flex min-w-0 flex-1 cursor-pointer gap-2 rounded-sm px-1 py-0.5 text-left hover:bg-hover"
          data-state={s.state}
          onClick={() => session.show(s)}
          title={s.format && !s.new ? `${s.format.old} becomes ${s.format.new}` : `${s.old || "(nothing)"} becomes ${s.new || "(nothing)"}`}
        >
          <span className={cn("shrink-0 font-semibold", s.state === "approved" && "text-ok")}>{label}</span>
          <span className="truncate">{s.place ? `${s.place}: ${text}` : text}</span>
        </button>
        {s.state === "approved" && s.undo ? (
          <Button
            variant="ghost"
            size="sm"
            className="h-6 shrink-0 px-2 font-medium"
            disabled={view.working.has(s.id)}
            aria-label={`Undo the change${s.place ? ` at ${s.place}` : ""}`}
            onClick={() => session.undo(s)}
          >
            Undo
          </Button>
        ) : null}
      </div>
      {problem ? (
        <p className="px-1 pb-1 text-warn" role="status">
          {problem}
        </p>
      ) : null}
    </li>
  );
}

export function SuggestionCards({
  view,
  session,
  askedAgain,
  canAsk,
  onAskAgain,
}: {
  view: PanelView;
  session: OfficePanelSession;
  askedAgain: ReadonlySet<string>;
  /** False while the companion works, because a new request then has to wait. */
  canAsk: boolean;
  onAskAgain: (s: BridgeSuggestion) => void;
}): React.ReactElement | null {
  // A change that the owner gets without being asked has a card only when it did not work.
  const making = (s: BridgeSuggestion) => s.state === "open" && s.auto === session.file.panel && !view.problems.has(s.id);
  const open = view.suggestions.filter((s) => s.state === "open" && !making(s));
  const refused = (s: BridgeSuggestion) => s.state === "refused" && view.recent.has(s.id) && !askedAgain.has(s.id);
  const cards = view.suggestions.filter((s) => open.includes(s) || refused(s));
  const decided = view.suggestions.filter((s) => !cards.includes(s) && s.state !== "withdrawn");
  const isRecent = (s: BridgeSuggestion) => view.recent.has(s.id) || making(s);
  const recent = decided.filter(isRecent);
  const earlier = decided.filter((s) => !isRecent(s)).reverse();
  if (cards.length === 0 && decided.length === 0) return null;
  const busy = open.every((s) => view.working.has(s.id));
  return (
    <section className="max-h-[45vh] w-full overflow-y-auto border-t border-hairline py-2 text-sm" aria-label="Suggestions">
      {open.length > 0 ? (
        <header className="mb-1.5 flex items-center justify-between gap-2">
          <h2 className="font-semibold">{open.length === 1 ? "1 suggestion" : `${open.length} suggestions`}</h2>
          {open.length > 1 ? (
            <div className="flex gap-1.5">
              <Button size="sm" disabled={busy} onClick={() => session.decideAll("approved")}>
                Approve all
              </Button>
              <Button variant="outline" size="sm" disabled={busy} onClick={() => session.decideAll("denied")}>
                Deny all
              </Button>
            </div>
          ) : null}
        </header>
      ) : null}
      <ul className="grid grid-cols-1 gap-1.5">
        {cards.map((s) => (
          <Card key={s.id} s={s} view={view} session={session} canAsk={canAsk} onAskAgain={onAskAgain} />
        ))}
        {recent.map((s) => (
          <DecidedRow key={s.id} s={s} view={view} session={session} />
        ))}
      </ul>
      {earlier.length > 0 ? (
        <details className="mt-1.5 text-muted-foreground">
          <summary className="cursor-pointer">Earlier suggestions ({earlier.length})</summary>
          <ul>
            {earlier.map((s) => (
              <DecidedRow key={s.id} s={s} view={view} session={session} />
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  );
}
