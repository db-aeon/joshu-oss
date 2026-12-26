/**
 * The chat on the screen: the header, a warning, the messages, and the composer (change office-companion-edits).
 * jChat and the panels of the desktop apps add their own buttons and parts to it.
 */
import React, { useMemo, type ReactNode } from "react";
import { AssistantRuntimeProvider } from "@assistant-ui/react";
import { CircleAlert } from "lucide-react";

import { Alert, AlertDescription } from "./components/ui/alert";
import { Badge } from "./components/ui/badge";
import { Button } from "./components/ui/button";
import { StepError } from "./historyParts";
import { JChatUiContext, type ChatHistoryUi, type JChatUi } from "./jchatContext";
import type { RelayStatus } from "./relayClient";
import { SidePanel } from "./SidePanel";
import { ThreadView } from "./Thread";
import type { JChat } from "./useJChat";
import { resolvePortraitUrl, type JoshuIdentity } from "./useIdentity";

/** Gives the parts of one chat what they need. */
export function JChatProvider({ chat, identity, children }: { chat: JChat; identity: JoshuIdentity; children: ReactNode }) {
  const { messages, setArtifact, answerClarify, answerOwnerPrompt, setBanner, loadOlder } = chat;
  const { ownerPrompts, running, sessionId, loading = false, hasOlder = false, loadingOlder = false, olderLoads = 0 } = chat.chat;
  // A past chat that did not load is not a new chat: the thread shows the error and no screen of a new chat.
  const empty = messages.length === 0 && !chat.chat.loadError;
  const history = useMemo<ChatHistoryUi>(
    () => ({ sessionId, loading, empty, hasOlder, loadingOlder, olderLoads, loadOlder }),
    [sessionId, loading, empty, hasOlder, loadingOlder, olderLoads, loadOlder],
  );
  const portraitUrl = resolvePortraitUrl(identity.imageUrl, identity.avatarUrl);
  const ui = useMemo<JChatUi>(() => {
    const byId = new Map(messages.map((m) => [m.id, m]));
    return {
      companionName: identity.name,
      portraitUrl,
      ownerName: identity.ownerDisplayName,
      messageById: (id) => byId.get(id),
      openArtifact: setArtifact,
      answerClarify,
      ownerPrompts,
      answerOwnerPrompt,
      running,
      notify: setBanner,
      history,
    };
  }, [identity.name, portraitUrl, identity.ownerDisplayName, messages, setArtifact, answerClarify, ownerPrompts, answerOwnerPrompt, running, setBanner, history]);
  return (
    <JChatUiContext.Provider value={ui}>
      <AssistantRuntimeProvider runtime={chat.runtime}>{children}</AssistantRuntimeProvider>
    </JChatUiContext.Provider>
  );
}

const STATUS: Record<RelayStatus, [text: string, variant: "ok" | "warn" | "default"]> = {
  ready: ["Online", "ok"],
  connecting: ["Connecting…", "warn"],
  reconnecting: ["Connecting again…", "warn"],
  unavailable: ["Starting up…", "default"],
};

export function ConnectionBadge({ status, className }: { status: RelayStatus; className?: string }) {
  const [text, variant] = STATUS[status];
  return (
    <Badge variant={variant} className={className}>
      <span className="size-1.5 rounded-(--ui-radius-pill) bg-current" aria-hidden />
      {text}
    </Badge>
  );
}

/** One chat from the header down to the composer. `header` holds the title and the buttons of the app. */
export function ChatColumn({
  chat,
  header,
  empty,
  composerAbove,
  composerNotice,
}: {
  chat: JChat;
  header: ReactNode;
  empty: ReactNode;
  composerAbove?: ReactNode;
  composerNotice?: ReactNode;
}) {
  return (
    <main className="flex min-h-0 min-w-0 flex-col">
      <header className="flex h-[46px] shrink-0 items-center gap-2.5 border-b border-hairline px-4 max-sm:px-3">{header}</header>
      {chat.banner ? (
        <Alert variant="warn" role="status" className="mx-4 mt-2 w-auto">
          <CircleAlert aria-hidden />
          <AlertDescription className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span>{chat.banner}</span>
            <Button variant="link" size="sm" className="h-auto text-sm" onClick={() => chat.setBanner("")}>
              Dismiss
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}
      {chat.chat.loadError && chat.chat.sessionId ? <StepError text={chat.chat.loadError} onRetry={() => void chat.openChat(chat.chat.sessionId!)} /> : null}
      <ThreadView empty={empty} composerAbove={composerAbove} composerNotice={composerNotice} />
    </main>
  );
}

/** The side panel with long code or writing, when one is open. `overlay` puts it on top of the chat. */
export function ChatSidePanel({ chat, overlay }: { chat: JChat; overlay: boolean }) {
  return chat.artifact ? <SidePanel artifact={chat.artifact} overlay={overlay} onClose={() => chat.setArtifact(null)} /> : null;
}
