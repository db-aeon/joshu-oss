/**
 * The jChat thread and composer on assistant-ui primitives (change jchat-full-chat, D7), in the box UI design
 * language (change jchat-box-ui). The assistant-ui primitives have no styles, so each one gets Tailwind classes
 * on the box UI tokens.
 */
import React, { type ReactNode } from "react";
import {
  ActionBarPrimitive,
  AttachmentPrimitive,
  AuiIf,
  ComposerPrimitive,
  MessagePrimitive,
  ThreadPrimitive,
  useAuiState,
} from "@assistant-ui/react";
import { ArrowDown, ArrowUp, Check, CircleAlert, Paperclip, Square, X } from "lucide-react";

import type { ClarifyPart, StepPart } from "./chatStore";
import { Alert, AlertDescription } from "./components/ui/alert";
import { Avatar, AvatarFallback, AvatarImage } from "./components/ui/avatar";
import { Badge } from "./components/ui/badge";
import { buttonVariants } from "./components/ui/button";
import { Spinner } from "./components/ui/spinner";
import { useJChatUi } from "./jchatContext";
import { cn } from "./lib/utils";
import { ClarifyCard, ReasoningPart, StepCard, TextPart, UserTextPart } from "./parts";
import { OwnerPromptCards } from "./OwnerPromptCard";

function StepFallback(props: { artifact?: unknown }) {
  const step = props.artifact as StepPart | undefined;
  return step ? <StepCard step={step} /> : null;
}

function ClarifyData(props: { data?: unknown }) {
  const part = props.data as ClarifyPart | undefined;
  return part ? <ClarifyCard part={part} /> : null;
}

const ASSISTANT_PARTS = {
  Text: TextPart,
  Reasoning: ReasoningPart,
  tools: { Fallback: StepFallback as never },
  data: { by_name: { clarify: ClarifyData as never } },
};

const ACTION = cn(buttonVariants({ variant: "ghost", size: "sm" }), "h-6 px-2 text-sm text-muted-foreground");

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

function UserMessage() {
  const ui = useJChatUi();
  const id = useAuiState((s) => s.message.id);
  const message = ui.messageById(id);
  const canEdit = Boolean(message?.rowId) && !ui.running;
  return (
    <MessagePrimitive.Root className="flex justify-end py-2">
      <div className="flex max-w-[min(80%,640px)] flex-col items-end gap-1 max-sm:max-w-[92%]">
        <div className="rounded-xl bg-sunken px-3.5 py-2 text-base">
          <MessagePrimitive.Parts components={{ Text: UserTextPart }} />
          {message?.attachments?.length ? (
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {message.attachments.map((file) =>
                file.previewUrl ? (
                  <img key={file.id} className="max-h-44 max-w-56 rounded-md object-cover" src={file.previewUrl} alt={file.name} />
                ) : (
                  <Badge key={file.id} variant="outline" className="max-w-60 bg-surface">
                    <Paperclip aria-hidden />
                    <span className="truncate">{file.name}</span>
                  </Badge>
                ),
              )}
            </div>
          ) : null}
        </div>
        <ActionBarPrimitive.Root className="flex gap-1" hideWhenRunning autohide="always">
          <ActionBarPrimitive.Copy className={ACTION} title="Copy">
            Copy
          </ActionBarPrimitive.Copy>
          {canEdit ? (
            <ActionBarPrimitive.Edit className={ACTION} title="Edit and send again">
              Edit
            </ActionBarPrimitive.Edit>
          ) : null}
        </ActionBarPrimitive.Root>
      </div>
    </MessagePrimitive.Root>
  );
}

function AssistantMessage() {
  const ui = useJChatUi();
  const id = useAuiState((s) => s.message.id);
  const message = ui.messageById(id);
  const empty = message ? message.parts.length === 0 : false;
  return (
    <MessagePrimitive.Root className="flex gap-3 py-2">
      <CompanionAvatar />
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        {message?.notice ? (
          <Badge variant="ok">
            <Check aria-hidden />
            Finished in the background
          </Badge>
        ) : null}
        {empty && message?.status === "running" ? (
          <div className="flex min-h-7 items-center gap-2 text-md text-muted-foreground" role="status">
            <Spinner className="text-info" />
            Working…
          </div>
        ) : null}
        <MessagePrimitive.Parts components={ASSISTANT_PARTS} />
        {message?.status === "stopped" ? <div className="text-md text-muted-foreground">Stopped.</div> : null}
        {message?.status === "error" ? (
          <Alert variant="destructive">
            <CircleAlert aria-hidden />
            <AlertDescription>{errorWithHint(message.error)}</AlertDescription>
          </Alert>
        ) : null}
        <ActionBarPrimitive.Root className="-ml-2 flex gap-1" hideWhenRunning autohide="not-last">
          <ActionBarPrimitive.Copy className={ACTION} title="Copy">
            Copy
          </ActionBarPrimitive.Copy>
        </ActionBarPrimitive.Root>
      </div>
    </MessagePrimitive.Root>
  );
}

function EditComposer() {
  return (
    <ComposerPrimitive.Root className="my-2 ml-auto flex w-[min(80%,640px)] flex-col gap-2 rounded-lg bg-surface p-3 shadow-md max-sm:w-full">
      <ComposerPrimitive.Input className="resize-none bg-transparent text-base text-ink outline-none" autoFocus />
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

export function Composer({ extra, notice }: { extra?: ReactNode; notice?: ReactNode }) {
  const ui = useJChatUi();
  return (
    <ComposerPrimitive.Root className="w-full">
      <ComposerPrimitive.AttachmentDropzone className="grid gap-2 rounded-lg bg-surface p-2.5 pl-3.5 shadow-md focus-within:shadow-[var(--ui-shadow-2),var(--ui-focus-ring)] data-[dragging=true]:outline-2 data-[dragging=true]:outline-offset-2 data-[dragging=true]:outline-brand data-[dragging=true]:outline-dashed">
        {notice}
        <div className="flex flex-wrap gap-1.5 empty:hidden">
          <ComposerPrimitive.Attachments components={{ Attachment: ComposerAttachment }} />
        </div>
        <ComposerPrimitive.Input
          className="max-h-60 min-h-6 w-full resize-none bg-transparent text-base text-ink outline-none placeholder:text-faint"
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
          {extra}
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

export function ThreadView({ empty, composerExtra, composerNotice }: { empty: ReactNode; composerExtra?: ReactNode; composerNotice?: ReactNode }) {
  return (
    <ThreadPrimitive.Root className="flex min-h-0 flex-1 flex-col">
      <ThreadPrimitive.Viewport className="flex flex-1 flex-col overflow-y-auto px-[clamp(12px,4vw,40px)] pt-6 *:mx-auto *:w-full *:max-w-(--ui-thread-w)">
        <AuiIf condition={(s) => s.thread.isEmpty}>{empty}</AuiIf>
        <ThreadPrimitive.Messages components={{ UserMessage, AssistantMessage, EditComposer }} />
        <ThreadOwnerPrompts />
        <ThreadPrimitive.ViewportFooter className="sticky bottom-0 mt-auto flex flex-col items-center gap-2 bg-canvas pt-2 pb-4">
          <ThreadPrimitive.ScrollToBottom
            className={cn(buttonVariants({ variant: "outline", size: "icon" }), "rounded-(--ui-radius-pill) shadow-sm disabled:invisible")}
            title="Scroll to the newest message"
          >
            <ArrowDown />
            <span className="sr-only">Scroll to the newest message</span>
          </ThreadPrimitive.ScrollToBottom>
          <Composer extra={composerExtra} notice={composerNotice} />
        </ThreadPrimitive.ViewportFooter>
      </ThreadPrimitive.Viewport>
    </ThreadPrimitive.Root>
  );
}
