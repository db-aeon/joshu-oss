/**
 * The chat of jChat next to the open app (docs/design/box-ui/README.md, "An app with the companion
 * beside it"). Each public app has its own chat. A chat that starts under New app becomes the chat of
 * the public app that it makes (`src/publicApps/routes.ts`), so the panel then stays as it is.
 */
import React, { useEffect, useMemo, useRef } from "react";
import { PanelRightClose, SquarePen } from "lucide-react";
import { Button, ChatColumn, ChatSidePanel, ConnectionBadge, JChatProvider, useJChat, type JChat, type JChatApp, type JoshuIdentity } from "@joshu/jchat";

import type { AppRow } from "./appsView";

/** The id in arozos/subservice/public-apps/joshu.app.json. */
export const APP_ID = "public-apps";
/** The scope of a chat about an app that does not exist yet. The same text as NEW_APP_SCOPE in src/publicApps/routes.ts. */
const NEW_APP_SCOPE = "new app";

export function ChatPanel({
  app,
  identity,
  onHide,
  onChat,
}: {
  /** The open public app, or null under New app. */
  app: AppRow | null;
  identity: JoshuIdentity;
  onHide: () => void;
  onChat: (chat: JChat) => void;
}) {
  const open = useRef(app);
  open.current = app;
  // One object for the life of the panel, so that the chat stays when New app becomes a public app.
  const jchatApp = useMemo<JChatApp>(
    () => ({
      id: APP_ID,
      get scope() {
        return open.current?.name ?? NEW_APP_SCOPE;
      },
      get label() {
        return open.current?.title ?? "New app";
      },
      get startsEmpty() {
        return !open.current;
      },
      getState: () => {
        const at = open.current;
        if (!at) return { view: "new app" };
        const { name, title, state, address, access, answering, failing } = at;
        return { view: "app", app: { name, title, state, address, access, answering, failing } };
      },
    }),
    [],
  );
  const chat = useJChat({ app: jchatApp });
  useEffect(() => onChat(chat), [chat, onChat]);
  const { name } = identity;

  return (
    <JChatProvider chat={chat} identity={identity}>
      <div className="relative grid h-full min-h-0 bg-canvas">
        <ChatColumn
          chat={chat}
          header={
            <>
              <span className="min-w-0 truncate text-md font-semibold">{name}</span>
              {chat.relayStatus === "ready" ? null : <ConnectionBadge status={chat.relayStatus} />}
              <span className="flex-1" />
              <Button variant="ghost" size="icon-sm" title="New chat" aria-label="New chat" onClick={chat.startNewChat}>
                <SquarePen />
              </Button>
              <Button variant="ghost" size="icon-sm" title="Hide the panel" aria-label="Hide the panel" onClick={onHide}>
                <PanelRightClose />
              </Button>
            </>
          }
          empty={
            <p className="m-auto max-w-[280px] py-6 text-center text-md text-muted-foreground">
              {app ? `Tell ${name} what to change in ${app.title}.` : `Tell ${name} what the app should do and who will use it.`}
            </p>
          }
        />
        <ChatSidePanel chat={chat} overlay />
      </div>
    </JChatProvider>
  );
}
