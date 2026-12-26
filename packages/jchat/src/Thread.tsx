/**
 * The jChat thread and composer on assistant-ui primitives (change jchat-full-chat, D7), in the box UI design
 * language (change jchat-box-ui). The assistant-ui primitives have no styles, so each one gets Tailwind classes
 * on the box UI tokens.
 */
import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  ActionBarPrimitive,
  AttachmentPrimitive,
  AuiIf,
  ComposerPrimitive,
  MessagePrimitive,
  ThreadPrimitive,
  groupPartByType,
  useAuiState,
} from "@assistant-ui/react";
import { ArrowDown, ArrowUp, Check, CircleAlert, Copy, File as FileIcon, FileArchive, FileText, Image as ImageIcon, Paperclip, Pencil, Square, X, type LucideIcon } from "lucide-react";

import type { ChatAttachment, ChatMessage, ClarifyPart, StepPart } from "./chatStore";
import { Alert, AlertDescription } from "./components/ui/alert";
import { Avatar, AvatarFallback, AvatarImage } from "./components/ui/avatar";
import { Badge } from "./components/ui/badge";
import { buttonVariants } from "./components/ui/button";
import { Spinner } from "./components/ui/spinner";
import { ChatLoading, OlderMessages, OlderMessagesEnd } from "./historyParts";
import { useJChatUi } from "./jchatContext";
import { cn } from "./lib/utils";
import { ClarifyCard, ReasoningPart, StepCard, StepRun, TextPart, UserTextPart } from "./parts";
import { EndedOwnerPrompts, OwnerPromptCards } from "./OwnerPromptCard";

function Step({ step, working, alone }: { step: StepPart; working?: boolean; alone?: boolean }) {
  const ui = useJChatUi();
  return (
    <>
      <StepCard step={step} working={working} alone={alone} />
      <EndedOwnerPrompts cards={ui.ownerPrompts} stepId={step.id} />
    </>
  );
}

/** Steps and reasoning with no text between them are one run. */
const STEP_RUNS = groupPartByType({ "tool-call": ["group-steps"], reasoning: ["group-steps"] });

/** The parts of an answer, in order, with each run of steps in one line that opens to the steps. */
function AssistantParts({ message }: { message?: ChatMessage }) {
  const ui = useJChatUi();
  return (
    <MessagePrimitive.GroupedParts groupBy={STEP_RUNS} indicator="never">
      {({ part, children }) => {
        switch (part.type) {
          case "group-steps": {
            // The list shows the parts of the message one for one, so a place in the list is a place in the message.
            const run = part.indices.flatMap((index) => message?.parts[index] ?? []);
            if (!message || run.length === 0) return children;
            const atEnd = part.indices[part.indices.length - 1] === message.parts.length - 1;
            const steps = run.filter((p): p is StepPart => p.type === "step");
            const working = message.status === "running" && (atEnd || steps.some((step) => step.status === "running"));
            if (run.length === 1) return steps[0] ? <Step step={steps[0]} working={working} alone /> : children;
            return (
              <StepRun
                parts={run}
                working={working}
                below={steps.map((step) => (
                  <EndedOwnerPrompts key={step.id} cards={ui.ownerPrompts} stepId={step.id} />
                ))}
              >
                {children}
              </StepRun>
            );
          }
          case "text":
            return <TextPart text={part.text} />;
          case "reasoning":
            return <ReasoningPart text={part.text} streaming={part.status.type === "running"} />;
          case "tool-call":
            return part.artifact ? <Step step={part.artifact as StepPart} /> : <></>;
          case "data":
            return part.name === "clarify" ? <ClarifyCard part={part.data as ClarifyPart} /> : <></>;
          default:
            return <></>;
        }
      }}
    </MessagePrimitive.GroupedParts>
  );
}

/**
 * Each message ends with an empty strip, and its actions are in this strip (change jchat-actions-below). So no text
 * moves when they show or go away, and the pointer goes from the text to them without leaving the message. A finger
 * needs more room than a pointer.
 */
const ACTIONS_STRIP = "pb-6 pointer-coarse:pb-7";

/** The message that the owner tapped. A phone has no pointer that can be on a message, so a tap shows the actions. */
const TappedMessage = createContext<string | null>(null);

/** For a finger, the button is wider than its icon, and `before:` makes it 40 pixels high without a higher strip. */
const ACTION = cn(
  buttonVariants({ variant: "ghost", size: "icon-sm" }),
  "group/action relative size-6 text-muted-foreground disabled:hidden max-[760px]:size-6",
  "pointer-coarse:h-7 pointer-coarse:w-11 pointer-coarse:before:absolute pointer-coarse:before:inset-x-0 pointer-coarse:before:-top-3 pointer-coarse:before:bottom-0",
);

/**
 * The actions of a message, one row below all of its parts. The row of the newest message always shows. Another row
 * shows while the pointer is on the message, after a tap on it, or when the keyboard goes to it.
 */
function MessageActions({ className, children }: { className: string; children: ReactNode }) {
  const shown = useAuiState((s) => s.message.isLast);
  const id = useAuiState((s) => s.message.id);
  const tapped = useContext(TappedMessage) === id;
  return (
    <ActionBarPrimitive.Root
      data-message-actions
      className={cn(
        "absolute top-full flex",
        !shown &&
          "pointer-events-none opacity-0 group-hover/message:pointer-events-auto group-hover/message:opacity-100 has-focus-visible:pointer-events-auto has-focus-visible:opacity-100",
        tapped && "pointer-coarse:pointer-events-auto pointer-coarse:opacity-100",
        className,
      )}
      hideWhenRunning
    >
      {children}
    </ActionBarPrimitive.Root>
  );
}

function CopyAction() {
  return (
    <ActionBarPrimitive.Copy className={ACTION} title="Copy">
      <Copy className="size-3.5 group-data-[copied]/action:hidden" aria-hidden />
      <Check className="hidden size-3.5 group-data-[copied]/action:block" aria-hidden />
      <span className="sr-only">Copy</span>
    </ActionBarPrimitive.Copy>
  );
}

function CompanionAvatar() {
  const ui = useJChatUi();
  return (
    <Avatar className="mt-0.5">
      {ui.portraitUrl ? <AvatarImage src={ui.portraitUrl} alt="" /> : null}
      <AvatarFallback>{ui.companionName.slice(0, 1)}</AvatarFallback>
    </Avatar>
  );
}

/** An error answer always tells the owner what to do next (chapter: "type continue"). */
function errorWithHint(error?: string): string {
  const text = (error || "").trim() || "Your companion could not finish.";
  return /continue/i.test(text) ? text : `${text} Type continue to go on.`;
}

/** The icon of a file chip, from the type of the file. */
function fileIcon(file: ChatAttachment): LucideIcon {
  const name = file.name.toLowerCase();
  if (file.mime.startsWith("image/")) return ImageIcon;
  if (/zip|tar|gzip|compressed|7z|rar/.test(file.mime) || /\.(zip|tar|gz|tgz|7z|rar)$/.test(name)) return FileArchive;
  if (file.mime === "application/pdf" || file.mime.startsWith("text/") || /\.(pdf|txt|md|docx?|rtf)$/.test(name)) return FileText;
  return FileIcon;
}

/**
 * One file of an owner message (change jchat-history-attachments): a preview for an image, else a chip with an
 * icon and the name. A click opens the file on the box; a file that is gone shows only its name.
 */
function FileChip({ file }: { file: ChatAttachment }) {
  const gone = file.available === false;
  const link = gone ? undefined : file.url;
  if (file.previewUrl && !gone) {
    const image = <img className="max-h-44 max-w-56 rounded-md object-cover" src={file.previewUrl} alt={file.name} />;
    return link ? (
      <a href={link} target="_blank" rel="noopener noreferrer" title={file.name}>
        {image}
      </a>
    ) : (
      image
    );
  }
  const Icon = fileIcon(file);
  const chip = (
    <Badge variant="outline" className={cn("max-w-60 bg-surface", gone && "text-muted-foreground", link && "hover:bg-hover")}>
      <Icon aria-hidden />
      <span className="truncate">{file.name}</span>
    </Badge>
  );
  if (!link) return <span title={gone ? `${file.name} is no longer on the box.` : file.name}>{chip}</span>;
  return (
    <a href={link} target="_blank" rel="noopener noreferrer" title={`Open ${file.name}`} className="rounded-md focus-visible:outline-2 focus-visible:outline-brand">
      {chip}
    </a>
  );
}

function UserMessage() {
  const ui = useJChatUi();
  const id = useAuiState((s) => s.message.id);
  const message = ui.messageById(id);
  const canEdit = Boolean(message?.rowId) && !ui.running;
  return (
    <MessagePrimitive.Root className={cn("group/message flex justify-end", ACTIONS_STRIP)}>
      <div className="relative max-w-[min(80%,640px)]">
        <div className="rounded-xl bg-sunken px-3.5 py-2 text-md">
          <MessagePrimitive.Parts components={{ Text: UserTextPart }} />
          {message?.attachments?.length ? (
            <div className="mt-1.5 flex flex-wrap gap-1.5 first:mt-0">
              {message.attachments.map((file) => (
                <FileChip key={file.id} file={file} />
              ))}
            </div>
          ) : null}
        </div>
        <MessageActions className="right-0 -mr-1.5 pointer-coarse:-mr-3">
          <CopyAction />
          {canEdit ? (
            <ActionBarPrimitive.Edit className={ACTION} title="Edit and send again">
              <Pencil className="size-3.5" aria-hidden />
              <span className="sr-only">Edit and send again</span>
            </ActionBarPrimitive.Edit>
          ) : null}
        </MessageActions>
      </div>
    </MessagePrimitive.Root>
  );
}

function AssistantMessage() {
  const ui = useJChatUi();
  const id = useAuiState((s) => s.message.id);
  const message = ui.messageById(id);
  // Right after the owner sends, the list shows an answer that the chat does not have yet, so it has no message.
  const waiting = message ? message.status === "running" && message.parts.length === 0 : ui.running;
  return (
    <MessagePrimitive.Root className={cn("group/message flex gap-3", ACTIONS_STRIP)}>
      <CompanionAvatar />
      <div className="relative flex min-w-0 flex-1 flex-col gap-2">
        {message?.notice ? (
          message.question ? (
            <Badge variant="warn">
              <CircleAlert aria-hidden />
              Waiting for you
            </Badge>
          ) : (
            <Badge variant="ok">
              <Check aria-hidden />
              Finished in the background
            </Badge>
          )
        ) : null}
        {waiting ? (
          <div className="flex min-h-7 items-center gap-2 text-md text-muted-foreground" role="status">
            <Spinner className="text-info" />
            Working…
          </div>
        ) : null}
        <AssistantParts message={message} />
        {message?.status === "stopped" ? <div className="text-md text-muted-foreground">Stopped.</div> : null}
        {message?.status === "error" ? (
          <Alert variant="destructive">
            <CircleAlert aria-hidden />
            <AlertDescription>{errorWithHint(message.error)}</AlertDescription>
          </Alert>
        ) : null}
        <MessageActions className="left-0 -ml-1.5 pointer-coarse:-ml-3">
          <CopyAction />
        </MessageActions>
      </div>
    </MessagePrimitive.Root>
  );
}

function EditComposer() {
  return (
    <ComposerPrimitive.Root className="mb-6 ml-auto flex w-[min(80%,640px)] flex-col gap-2 rounded-lg bg-surface p-3 shadow-md @max-xl:w-full">
      <ComposerPrimitive.Input className="resize-none bg-transparent text-md text-ink outline-none" autoFocus />
      <div className="text-sm text-muted-foreground">Sending replaces everything after this message.</div>
      <div className="flex justify-end gap-1.5">
        <ComposerPrimitive.Cancel className={buttonVariants({ variant: "ghost" })}>Cancel</ComposerPrimitive.Cancel>
        <ComposerPrimitive.Send className={buttonVariants()}>Send</ComposerPrimitive.Send>
      </div>
    </ComposerPrimitive.Root>
  );
}

function ComposerAttachment() {
  const status = useAuiState((s) => s.attachment.status.type);
  return (
    <AttachmentPrimitive.Root className="inline-flex h-7 max-w-60 items-center gap-1.5 rounded-sm bg-sunken pr-0.5 pl-2 text-sm text-ink-2">
      <Paperclip className="size-3.5 shrink-0" aria-hidden />
      <span className="truncate">
        <AttachmentPrimitive.Name />
      </span>
      {status === "running" ? <span className="shrink-0 text-muted-foreground">uploading</span> : null}
      <AttachmentPrimitive.Remove className={cn(buttonVariants({ variant: "ghost", size: "icon-sm" }), "size-6")} title="Remove">
        <X className="size-3.5" />
        <span className="sr-only">Remove</span>
      </AttachmentPrimitive.Remove>
    </AttachmentPrimitive.Root>
  );
}

function Composer({ notice }: { notice?: ReactNode }) {
  const ui = useJChatUi();
  return (
    <ComposerPrimitive.Root className="w-full">
      <ComposerPrimitive.AttachmentDropzone className="grid gap-2 rounded-lg bg-surface p-2.5 pl-3.5 shadow-md focus-within:shadow-[var(--ui-shadow-2),var(--ui-focus-ring)] data-[dragging=true]:outline-2 data-[dragging=true]:outline-offset-2 data-[dragging=true]:outline-brand data-[dragging=true]:outline-dashed">
        {notice}
        <div className="flex flex-wrap gap-1.5 empty:hidden">
          <ComposerPrimitive.Attachments components={{ Attachment: ComposerAttachment }} />
        </div>
        <ComposerPrimitive.Input
          className="max-h-60 min-h-6 w-full resize-none bg-transparent text-md text-ink outline-none placeholder:text-faint"
          placeholder={`Message ${ui.companionName}`}
          addAttachmentOnPaste
          submitMode="enter"
          rows={1}
          autoFocus
        />
        <div className="flex items-center gap-1.5">
          <ComposerPrimitive.AddAttachment className={cn(buttonVariants({ variant: "ghost", size: "icon" }), "-ml-1.5")} title="Add files (or drag them here)">
            <Paperclip />
            <span className="sr-only">Add files</span>
          </ComposerPrimitive.AddAttachment>
          <span className="flex-1" />
          <AuiIf condition={(s) => s.thread.isRunning}>
            <ComposerPrimitive.Cancel className={buttonVariants({ variant: "secondary" })} title="Stop">
              <Square className="size-3 fill-current" />
              Stop
            </ComposerPrimitive.Cancel>
          </AuiIf>
          <AuiIf condition={(s) => !s.thread.isRunning}>
            <ComposerPrimitive.Send className={buttonVariants({ size: "icon" })} title="Send">
              <ArrowUp />
              <span className="sr-only">Send</span>
            </ComposerPrimitive.Send>
          </AuiIf>
        </div>
      </ComposerPrimitive.AttachmentDropzone>
    </ComposerPrimitive.Root>
  );
}

function ThreadOwnerPrompts() {
  const ui = useJChatUi();
  return <OwnerPromptCards cards={ui.ownerPrompts} onChoose={ui.answerOwnerPrompt} />;
}

/**
 * The message that the owner reads and where the layout puts it. `offsetTop` does not change with a scroll
 * or with the motion of a new message, so a change of it means that the content above the message changed.
 * `scrollTop` is the scroll position at that moment.
 */
type Anchor = { id: string; offsetTop: number; scrollTop: number };

function messageById(viewport: HTMLElement, id: string): HTMLElement | null {
  for (const el of viewport.children) if (el.getAttribute("data-message-id") === id) return el as HTMLElement;
  return null;
}

/**
 * The first message that starts in the view. A message that starts above the view can change its height in
 * the part that the owner does not see (a code block gets its colors), so it is the anchor only when it
 * fills the view. assistant-ui picks the same message (`measureReaderMessage`).
 */
function firstInView(viewport: HTMLElement): Anchor | null {
  const { top, bottom } = viewport.getBoundingClientRect();
  let fills: Anchor | null = null;
  for (const el of viewport.children) {
    const id = el.getAttribute("data-message-id");
    if (!id) continue;
    const rect = el.getBoundingClientRect();
    if (rect.bottom <= top + 1) continue;
    if (rect.top >= bottom) break;
    const here = { id, offsetTop: (el as HTMLElement).offsetTop, scrollTop: viewport.scrollTop };
    if (rect.top >= top - 1) return here;
    fills ??= here;
  }
  return fills;
}

/**
 * The scroll rules of a chat with pages of messages (change jchat-fast-open, D2). A chat opens at its
 * newest message. Older messages load before the owner reaches the top. The message that the owner reads
 * stays at its place when the content above it changes: a page of older messages, a picture that loads, or
 * a turn of the phone.
 *
 * jChat holds the message itself, and the scroll area has `overflow-anchor: none`. Chrome and Firefox can
 * hold it (CSS scroll anchoring), and Safari on an iPhone cannot, so one way for each browser is the way
 * that the tests cover.
 *
 * assistant-ui also moves the view when messages come in above the first one (`messagesPrepended` of its
 * viewport), but only for that one moment and until the next input of the owner. When it moved the view
 * already, `hold` moves nothing.
 */
function useHistoryScroll() {
  const { sessionId, loading, hasOlder, loadingOlder, olderLoads, loadOlder } = useJChatUi().history;
  const viewport = useRef<HTMLDivElement>(null);
  const anchor = useRef<Anchor | null>(null);
  /** True from the moment a chat opens until the owner scrolls, so the view stays at the newest message while it draws. */
  const atNewest = useRef(false);
  /** The scroll position that jChat set last while the view stays at the newest message. */
  const newestTop = useRef(0);
  const state = useRef({ hasOlder, loadingOlder, loading, loadOlder });
  state.current = { hasOlder, loadingOlder, loading, loadOlder };

  const loadWhenNearTop = useCallback(() => {
    const el = viewport.current;
    const now = state.current;
    if (!el || !now.hasOlder || now.loadingOlder || now.loading) return;
    if (el.scrollTop < 2 * el.clientHeight) void now.loadOlder();
  }, []);

  /**
   * New content never moves the view up. So a move up is the owner, by any means: a finger, the wheel, the
   * keyboard, the scroll bar, a screen reader, or the search of the browser. Content that gets shorter
   * moves the view up to the new end, and that move is not the owner.
   */
  const movedUp = (el: HTMLElement) => el.scrollTop < Math.min(newestTop.current, el.scrollHeight - el.clientHeight) - 4;

  /** After a change of the content: put the message that the owner reads back at its place. */
  const hold = useCallback(() => {
    const el = viewport.current;
    if (!el) return;
    if (atNewest.current && movedUp(el)) atNewest.current = false;
    if (atNewest.current) {
      el.scrollTop = el.scrollHeight;
      newestTop.current = el.scrollTop;
    } else if (anchor.current) {
      const node = messageById(el, anchor.current.id);
      const moved = node ? node.offsetTop - anchor.current.offsetTop : 0;
      if (moved !== 0) {
        // assistant-ui holds the view too when messages come in above, by about the same number of pixels.
        // When the scroll position changed by about that number already, the place of the anchor decides,
        // so the two moves never add up. Otherwise the move goes on top of where the owner scrolled to.
        const scrolled = el.scrollTop - anchor.current.scrollTop;
        const byLibrary = Math.abs(scrolled - moved) < Math.abs(scrolled);
        const target = byLibrary ? anchor.current.scrollTop + moved : el.scrollTop + moved;
        if (Math.abs(target - el.scrollTop) >= 1) el.scrollTop = target;
      }
    }
    anchor.current = firstInView(el);
  }, []);

  const onScroll = useCallback(() => {
    const el = viewport.current;
    if (!el) return;
    if (atNewest.current && movedUp(el)) atNewest.current = false;
    anchor.current = firstInView(el);
    loadWhenNearTop();
  }, [loadWhenNearTop]);

  // A chat opens at its newest message.
  useLayoutEffect(() => {
    const el = viewport.current;
    if (!el) return;
    atNewest.current = true;
    anchor.current = null;
    el.scrollTop = el.scrollHeight;
    newestTop.current = el.scrollTop;
    const release = () => (atNewest.current = false);
    const events = ["wheel", "touchstart", "keydown", "mousedown"] as const;
    for (const name of events) el.addEventListener(name, release, { passive: true });
    return () => {
      for (const name of events) el.removeEventListener(name, release);
    };
  }, [sessionId]);

  // The content changes after this component drew: the messages come into the page one draw later, a
  // picture loads, the window gets a new width. Each of them runs before the browser paints.
  useEffect(() => {
    const el = viewport.current;
    if (!el) return;
    // A message can change its height with no change of its nodes (a code block gets its colors, a font
    // loads), so the size of each message is watched too.
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(hold);
    resize?.observe(el);
    for (const child of el.children) resize?.observe(child);
    const observer =
      typeof MutationObserver === "undefined"
        ? null
        : new MutationObserver((changes) => {
            for (const change of changes) {
              if (change.target !== el) continue;
              for (const node of change.addedNodes) if (node instanceof Element) resize?.observe(node);
              for (const node of change.removedNodes) if (node instanceof Element) resize?.unobserve(node);
            }
            hold();
          });
    observer?.observe(el, { childList: true, subtree: true, characterData: true });
    // A `load` event does not go up the tree, so the listener takes it on the way down.
    el.addEventListener("load", hold, true);
    return () => {
      observer?.disconnect();
      resize?.disconnect();
      el.removeEventListener("load", hold, true);
    };
  }, [hold]);

  // A page can be shorter than the window, and then no scroll asks for the next page.
  useEffect(() => {
    const timer = window.setTimeout(loadWhenNearTop, 200);
    return () => window.clearTimeout(timer);
  }, [sessionId, loading, hasOlder, loadingOlder, olderLoads, loadWhenNearTop]);

  return { viewport, onScroll };
}

/** The messages and the composer. `composerAbove` is the part of an app between them, for example its suggestion cards. */
export function ThreadView({ empty, composerAbove, composerNotice }: { empty: ReactNode; composerAbove?: ReactNode; composerNotice?: ReactNode }) {
  const { loading, empty: noMessages, hasOlder, loadingOlder, olderLoads, loadOlder } = useJChatUi().history;
  const { viewport, onScroll } = useHistoryScroll();
  const [tapped, setTapped] = useState<string | null>(null);
  return (
    <ThreadPrimitive.Root className="@container flex min-h-0 flex-1 flex-col">
      <ThreadPrimitive.Viewport
        ref={viewport}
        onScroll={onScroll}
        onClick={(e) => setTapped((e.target as Element).closest("[data-message-id]")?.getAttribute("data-message-id") ?? null)}
        className="flex flex-1 flex-col overflow-y-auto px-[clamp(12px,4cqi,40px)] pt-6 [overflow-anchor:none] *:mx-auto *:w-full *:max-w-(--ui-thread-w)"
      >
        <AuiIf condition={(s) => s.thread.isEmpty}>{loading ? <ChatLoading /> : noMessages ? empty : null}</AuiIf>
        {loading ? null : hasOlder ? <OlderMessages loading={loadingOlder} onLoad={() => void loadOlder()} /> : olderLoads > 0 ? <OlderMessagesEnd /> : null}
        <TappedMessage.Provider value={tapped}>
          <ThreadPrimitive.Messages components={{ UserMessage, AssistantMessage, EditComposer }} />
        </TappedMessage.Provider>
        <ThreadOwnerPrompts />
        <ThreadPrimitive.ViewportFooter className="sticky bottom-0 mt-auto flex flex-col items-center gap-2 bg-canvas pt-2 pb-4">
          <ThreadPrimitive.ScrollToBottom
            className={cn(buttonVariants({ variant: "outline", size: "icon" }), "rounded-(--ui-radius-pill) shadow-sm disabled:invisible")}
            title="Scroll to the newest message"
          >
            <ArrowDown />
            <span className="sr-only">Scroll to the newest message</span>
          </ThreadPrimitive.ScrollToBottom>
          {composerAbove}
          <Composer notice={composerNotice} />
        </ThreadPrimitive.ViewportFooter>
      </ThreadPrimitive.Viewport>
    </ThreadPrimitive.Root>
  );
}
