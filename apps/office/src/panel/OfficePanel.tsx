/**
 * The Office panel (change office-companion-edits): the chat of jChat about the open file, with the
 * suggestions above the text field. main.ts loads it only for a Word, Excel, or PowerPoint file on a
 * computer.
 */
import "./officePanel.css";

import React, { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { PanelRightClose, SquarePen } from "lucide-react";
import { Button, ChatColumn, ChatSidePanel, ConnectionBadge, JChatProvider, useIdentity, useJChat, type JChatApp } from "@joshu/jchat";

import type { BridgeSuggestion, ChangeSetting } from "./officeBridge.js";
import type { OfficePanelSession } from "./officePanelSession.js";
import { SuggestionCards } from "./SuggestionCards.js";

const short = (text: string): string => (text.length > 300 ? `${text.slice(0, 300)}...` : text);

const SETTING_TEXT: Record<ChangeSetting, string> = {
  ask: "You approve each change.",
  apply: "The changes go into the file right away, and you can undo each one.",
  off: "You chose to get no changes in Office, so ask questions about the file.",
};

function askAgainText(s: BridgeSuggestion): string {
  const place = s.place ? ` at ${s.place}` : "";
  const was = s.old ? `"${short(s.old)}"` : "nothing";
  const changes = [
    ...(s.old || s.new ? [`${was} becomes "${short(s.new)}"`] : []),
    ...(s.format ? [`the format "${short(s.format.old)}" becomes "${short(s.format.new)}"`] : []),
  ];
  return `Please look at the file again and make a new suggestion${place}. The earlier one was: ${changes.join(", and ")}.`;
}

function OfficePanel({ session, onHide }: { session: OfficePanelSession; onHide: () => void }): React.ReactElement {
  const view = useSyncExternalStore(session.subscribe, session.getView);
  const identity = useIdentity();
  const { file } = session;
  const app = useMemo<JChatApp>(
    () => ({
      id: "office-app",
      // The path changes when the owner renames the file. The chat stays the same one, so the object stays too.
      get scope() {
        return `${session.file.root}:${session.file.path}`;
      },
      get label() {
        return session.file.filename;
      },
      getState: () => session.getGuiSnapshot(),
    }),
    [session],
  );
  const chat = useJChat({ app });
  const [askedAgain, setAskedAgain] = useState<ReadonlySet<string>>(new Set());
  const askAgain = (s: BridgeSuggestion): void => {
    setAskedAgain((old) => new Set([...old, s.id]));
    void chat.sendText(askAgainText(s));
  };
  // The owner comes to the panel from the document: what they selected there goes with the next message.
  const readSelection = useCallback(() => void session.readSelection(), [session]);

  return (
    <JChatProvider chat={chat} identity={identity}>
      <div className="relative grid h-full bg-canvas" onPointerEnter={readSelection} onFocusCapture={readSelection}>
        <ChatColumn
          chat={chat}
          header={
            <>
              <span className="min-w-0 truncate text-md font-semibold">{file.companionName}</span>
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
            <p className="m-auto max-w-[280px] py-6 text-center text-base text-muted-foreground">
              {view.setting === "off"
                ? `${SETTING_TEXT.off} To change this, open the Safety app.`
                : `Tell ${file.companionName} what to change in this file. ${SETTING_TEXT[view.setting]} To change one part, select it first.`}
            </p>
          }
          composerAbove={
            <SuggestionCards view={view} session={session} askedAgain={askedAgain} canAsk={!chat.chat.running} onAskAgain={askAgain} />
          }
          composerNotice={
            <>
              {view.setting === "ask" ? null : (
                <p className="text-sm text-muted-foreground">
                  {view.setting === "apply" ? `${file.companionName} makes changes without asking. ` : `${file.companionName} doesn't suggest changes. `}
                  <button type="button" className="cursor-pointer font-medium text-foreground underline underline-offset-2" onClick={() => void session.chooseSetting("ask")}>
                    Ask me each time
                  </button>
                </p>
              )}
              {view.selection ? (
                <p className="truncate text-sm text-muted-foreground" title={view.selection.text}>
                  Selected: {view.selection.label}
                </p>
              ) : null}
            </>
          }
        />
        <ChatSidePanel chat={chat} overlay />
      </div>
    </JChatProvider>
  );
}

export function mountOfficePanel(element: HTMLElement, session: OfficePanelSession, onHide: () => void): void {
  createRoot(element).render(<OfficePanel session={session} onHide={onHide} />);
}
