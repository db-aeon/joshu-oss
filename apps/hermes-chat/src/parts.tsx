/**
 * The parts of a jChat message: markdown text with long content as cards, reasoning, step cards, and
 * question cards (change jchat-full-chat, D7, D8, D10), in the box UI design language (change jchat-box-ui).
 */
import React, { useMemo, useState } from "react";
import { Streamdown } from "streamdown";
import { code } from "@streamdown/code";
import { math } from "@streamdown/math";
import { mermaid } from "@streamdown/mermaid";
import { useAuiState } from "@assistant-ui/react";
import { glyphKindForTool, type ToolGlyphKind } from "@joshu/jchat-ui";
import { ChevronRight, CircleAlert, Code, Cog, Download, FileText, Folder, Globe, Pencil, Sparkles, SquareTerminal, Wrench, type LucideIcon } from "lucide-react";

import { splitArtifacts, type Artifact } from "./artifacts";
import type { ClarifyPart, StepPart } from "./chatStore";
import { Badge } from "./components/ui/badge";
import { Button } from "./components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./components/ui/collapsible";
import { Spinner } from "./components/ui/spinner";
import { useJChatUi } from "./jchatContext";
import { splitMediaLines, type MediaFile } from "./mediaLines";
import { cn } from "./lib/utils";

const PLUGINS = { code, math, mermaid };
// Copy on code blocks only, as before the box UI look: the table and diagram tools stay off.
const CONTROLS = { table: false, code: { copy: true, download: false }, mermaid: false, image: false } as const;

const TOOL_ICONS: Record<ToolGlyphKind, LucideIcon> = {
  gear: Cog,
  globe: Globe,
  folder: Folder,
  terminal: SquareTerminal,
  wrench: Wrench,
  pencil: Pencil,
};

export function Markdown({ text, streaming }: { text: string; streaming?: boolean }) {
  return (
    <Streamdown className="jc-md" plugins={PLUGINS} controls={CONTROLS} isAnimating={Boolean(streaming)} mode={streaming ? "streaming" : "static"}>
      {text}
    </Streamdown>
  );
}

function ArtifactCard({ artifact }: { artifact: Artifact }) {
  const ui = useJChatUi();
  const Icon = artifact.kind === "code" ? Code : FileText;
  return (
    <button
      type="button"
      className="flex w-full max-w-[420px] cursor-pointer items-center gap-3 rounded-lg bg-surface p-2.5 pr-3 text-left shadow-sm hover:bg-hover"
      onClick={() => ui.openArtifact(artifact)}
    >
      <span className="grid size-9 shrink-0 place-items-center rounded-md bg-sunken text-ink-2" aria-hidden>
        <Icon className="size-4" />
      </span>
      <span className="flex min-w-0 flex-col">
        <span className="truncate text-md font-medium">{artifact.title}</span>
        <span className="text-sm text-muted-foreground">
          {artifact.lines} lines · Click to open
        </span>
      </span>
    </button>
  );
}

/** A file of an answer (a `MEDIA:` line): the picture, or a player, with the name and a download link. */
function MediaPreview({ file }: { file: MediaFile }) {
  return (
    <figure className="my-2 flex w-full max-w-[420px] flex-col gap-2 rounded-lg bg-surface p-2 shadow-sm">
      {file.url && file.kind === "image" ? (
        <a href={file.url} target="_blank" rel="noreferrer noopener">
          <img src={file.url} alt={file.name} loading="lazy" className="max-h-80 w-full rounded-md bg-sunken object-contain" />
        </a>
      ) : null}
      {file.url && file.kind === "video" ? (
        <video src={file.url} controls playsInline preload="metadata" className="max-h-80 w-full rounded-md bg-sunken" />
      ) : null}
      {file.url && file.kind === "audio" ? <audio src={file.url} controls preload="metadata" className="w-full" /> : null}
      <figcaption className="flex min-w-0 items-center gap-2 px-1 text-sm text-muted-foreground">
        <span className="min-w-0 truncate" title={file.path}>
          {file.name}
        </span>
        {file.url ? (
          <a className="ml-auto inline-flex shrink-0 items-center gap-1 text-brand hover:underline" href={file.url} download={file.name}>
            <Download className="size-3.5" aria-hidden />
            Download
          </a>
        ) : null}
      </figcaption>
    </figure>
  );
}

/** Markdown with each `MEDIA:` line shown as the file. */
function MarkdownWithMedia({ text, streaming }: { text: string; streaming: boolean }) {
  const parts = useMemo(() => splitMediaLines(text, streaming), [text, streaming]);
  return (
    <>
      {parts.map((part, index) =>
        part.kind === "media" ? (
          <MediaPreview key={index} file={part.file} />
        ) : part.text.trim() ? (
          <Markdown key={index} text={part.text} streaming={streaming} />
        ) : null,
      )}
    </>
  );
}

/** Text of an answer: markdown, with long code or writing as a card that opens the side panel. */
export function TextPart({ text }: { text: string }) {
  const messageId = useAuiState((s) => s.message.id);
  const streaming = useAuiState((s) => s.message.status?.type === "running");
  const segments = useMemo(() => splitArtifacts(text, messageId), [text, messageId]);
  return (
    <>
      {segments.map((segment, index) =>
        segment.kind === "markdown" ? (
          segment.text.trim() ? <MarkdownWithMedia key={index} text={segment.text} streaming={Boolean(streaming)} /> : null
        ) : (
          <ArtifactCard key={segment.artifact.id} artifact={segment.artifact} />
        ),
      )}
    </>
  );
}

export function UserTextPart({ text }: { text: string }) {
  return <div className="whitespace-pre-wrap [overflow-wrap:anywhere]">{text}</div>;
}

/** The row of a step or of the reasoning: an icon, words, and a chevron; it opens to the details below it. */
const ROW_TRIGGER =
  "group/row flex h-8 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-1.5 text-left text-md hover:bg-hover";
const ROW_CHEVRON = "size-3.5 shrink-0 text-faint group-data-[state=open]/row:rotate-90";
const ROW_DETAILS = "mb-1 ml-[13px] flex flex-col gap-2.5 border-l border-hairline py-1 pl-3.5";

export function ReasoningPart({ text }: { text: string }) {
  const streaming = useAuiState((s) => s.message.status?.type === "running");
  if (!text.trim()) return null;
  return (
    <Collapsible>
      <CollapsibleTrigger className={ROW_TRIGGER}>
        <span className="grid size-4 shrink-0 place-items-center text-faint">{streaming ? <Spinner className="text-info" /> : <Sparkles className="size-3.5" aria-hidden />}</span>
        <span className="text-muted-foreground">{streaming ? "Thinking…" : "Reasoning"}</span>
        <ChevronRight className={ROW_CHEVRON} aria-hidden />
      </CollapsibleTrigger>
      <CollapsibleContent className={ROW_DETAILS}>
        <div className="text-md whitespace-pre-wrap text-muted-foreground">{text}</div>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** Words for a step, from the tool name; the owner never sees a raw tool name alone. */
const STEP_LABELS: Record<string, [running: string, done: string]> = {
  web_search: ["Searching the web", "Searched the web"],
  web_extract: ["Reading a page", "Read a page"],
  browser_exec: ["Using the browser", "Used the browser"],
  read_file: ["Reading a file", "Read a file"],
  write_file: ["Writing a file", "Wrote a file"],
  patch: ["Editing a file", "Edited a file"],
  search_files: ["Searching files", "Searched files"],
  terminal: ["Running a command", "Ran a command"],
  execute_code: ["Running code", "Ran code"],
  vision_analyze: ["Looking at the image", "Looked at the image"],
  clarify: ["Asking you", "Asked you"],
  memory: ["Checking memory", "Checked memory"],
  skill_view: ["Reading a skill", "Read a skill"],
  delegate_task: ["Handing off a task", "Handed off a task"],
  desktop_open: ["Opening on your desktop", "Opened on your desktop"],
  todo: ["Updating the plan", "Updated the plan"],
};

function stepLabel(step: StepPart): string {
  const name = step.name.replace(/^.*\./, "");
  const pair = STEP_LABELS[name];
  if (pair) return step.status === "running" ? pair[0] : pair[1];
  if (/^mcp_/.test(name)) {
    const words = name.replace(/^mcp_/, "").replace(/_/g, " ");
    return step.status === "running" ? `Using ${words}` : `Used ${words}`;
  }
  const words = name.replace(/_/g, " ");
  return step.status === "running" ? `Running ${words}` : `Ran ${words}`;
}

function formatValue(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") {
    const trimmed = value.trim();
    if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
      try {
        return JSON.stringify(JSON.parse(trimmed), null, 2);
      } catch {
        return value;
      }
    }
    return value;
  }
  return JSON.stringify(value, null, 2);
}

const MAX_SHOWN = 6000;

type SearchHit = { url: string; title: string; description?: string };

/** The hits of a web search result, when the result has them. */
function searchHits(value: unknown): SearchHit[] | null {
  let data: unknown = value;
  if (typeof data === "string") {
    try {
      data = JSON.parse(data);
    } catch {
      return null;
    }
  }
  const web = (data as { data?: { web?: unknown } } | null)?.data?.web;
  if (!Array.isArray(web)) return null;
  const hits = web
    .map((hit) => hit as Partial<SearchHit>)
    .filter((hit): hit is SearchHit => typeof hit.url === "string")
    .map((hit) => ({ url: hit.url, title: String(hit.title || hit.url), description: hit.description }));
  return hits.length ? hits : null;
}

function SearchHits({ hits }: { hits: SearchHit[] }) {
  return (
    <ol className="m-0 flex list-decimal flex-col gap-1.5 pl-5 text-md">
      {hits.map((hit) => (
        <li key={hit.url}>
          <a className="text-brand underline-offset-2 hover:underline" href={hit.url} target="_blank" rel="noreferrer noopener">
            {hit.title}
          </a>
          <span className="block text-xs text-muted-foreground">{hit.url.replace(/^https?:\/\/(www\.)?/, "").slice(0, 70)}</span>
        </li>
      ))}
    </ol>
  );
}

function Clipped({ text }: { text: string }) {
  const [all, setAll] = useState(false);
  const long = text.length > MAX_SHOWN;
  return (
    <>
      <pre className="m-0 max-h-80 overflow-auto rounded-md bg-sunken px-2.5 py-2 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere] text-ink-2">
        {all || !long ? text : `${text.slice(0, MAX_SHOWN)}…`}
      </pre>
      {long ? (
        <Button variant="link" size="sm" className="self-start" onClick={() => setAll((v) => !v)}>
          {all ? "Show less" : `Show all (${Math.round(text.length / 1000)}k characters)`}
        </Button>
      ) : null}
    </>
  );
}

function StepSection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="text-xs font-medium text-muted-foreground">{title}</div>
      {children}
    </div>
  );
}

/**
 * One step of the companion: a small card of one row that opens to the inputs and the result (spec A1). The row
 * follows the tool call rows of the Beautiful UI component Tool Chips (MIT, https://www.beautifului.dev): an icon,
 * the words of the step, and its context as a chip, with the details under a line on the left when the card opens.
 */
export function StepCard({ step }: { step: StepPart }) {
  const [open, setOpen] = useState(false);
  const args = formatValue(step.args);
  const result = formatValue(step.result);
  const hits = step.status === "done" ? searchHits(step.result) : null;
  const Icon = TOOL_ICONS[glyphKindForTool(step.name)];
  return (
    <Collapsible open={open} onOpenChange={setOpen} data-status={step.status}>
      <CollapsibleTrigger className={cn(ROW_TRIGGER, "bg-surface shadow-sm")}>
        <span className="grid size-4 shrink-0 place-items-center" aria-hidden>
          {step.status === "running" ? (
            <Spinner className="text-info" />
          ) : step.status === "failed" ? (
            <CircleAlert className="size-3.5 text-err" />
          ) : (
            <Icon className="size-3.5 text-faint" />
          )}
        </span>
        <span className="shrink-0 font-medium text-ink">{stepLabel(step)}</span>
        {step.context ? (
          <span className="inline-flex h-[22px] min-w-0 items-center truncate rounded-sm bg-sunken px-1.5 text-sm text-ink-2">
            <span className="truncate">{step.context}</span>
          </span>
        ) : null}
        <span className="ml-auto shrink-0 pl-1 text-sm whitespace-nowrap text-muted-foreground tabular-nums">
          {step.status === "running" ? (
            step.progress || "…"
          ) : step.status === "failed" ? (
            <Badge variant="err">Failed</Badge>
          ) : typeof step.durationS === "number" ? (
            `${step.durationS < 10 ? step.durationS.toFixed(1) : Math.round(step.durationS)} s`
          ) : (
            ""
          )}
        </span>
        <ChevronRight className={ROW_CHEVRON} aria-hidden />
      </CollapsibleTrigger>
      <CollapsibleContent className={ROW_DETAILS}>
        <StepSection title="What went in">
          {args ? <Clipped text={args} /> : <p className="text-md text-muted-foreground">No inputs.</p>}
        </StepSection>
        <StepSection title={step.status === "failed" ? "What went wrong" : "What came back"}>
          {step.status === "running" ? (
            <p className="text-md text-muted-foreground">Still working…</p>
          ) : step.hasResult ? (
            hits ? <SearchHits hits={hits} /> : <Clipped text={result} />
          ) : (
            <p className="text-md text-muted-foreground">This chat did not keep the result of this step.</p>
          )}
        </StepSection>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** A question with choices from the companion (spec A6). */
export function ClarifyCard({ part }: { part: ClarifyPart }) {
  const ui = useJChatUi();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [picked, setPicked] = useState<string | null>(part.answer ?? null);
  const answer = async (choice: string) => {
    if (busy || part.settled) return;
    setBusy(true);
    setError("");
    setPicked(choice);
    try {
      await ui.answerClarify(part, choice.replace(/\s*\(Recommended\)\s*$/i, ""));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setPicked(null);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={cn("grid gap-3 rounded-lg bg-surface p-4", part.settled ? "shadow-sm" : "shadow-md")}>
      <div className="flex flex-wrap items-center gap-2">
        {!part.settled ? <Badge variant="warn">Waits on you</Badge> : null}
        <div className="text-base font-semibold">{part.question}</div>
      </div>
      {part.choices.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          {part.choices.map((choice) => (
            <Button
              key={choice}
              variant="outline"
              aria-pressed={picked === choice}
              className="h-auto min-h-8 py-1 whitespace-normal aria-pressed:border-transparent aria-pressed:bg-brand-tint aria-pressed:text-brand disabled:aria-pressed:bg-brand-tint disabled:aria-pressed:text-brand"
              disabled={busy || part.settled}
              onClick={() => void answer(choice)}
            >
              {choice}
            </Button>
          ))}
        </div>
      ) : null}
      {!part.settled ? <div className="text-sm text-muted-foreground">Or type your answer below.</div> : null}
      {error ? <div className="text-sm text-err">{error}</div> : null}
    </div>
  );
}
