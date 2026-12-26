/**
 * jChat: the chat with the companion on the Joshu desktop (change jchat-full-chat).
 * The chat itself is in packages/jchat, which the panel of the Office app uses too. This window adds the
 * list of past chats, the microphone, and the avatar in the taskbar.
 */
import React, { useCallback, useEffect, useRef, useState } from "react";
import { Menu, Mic } from "lucide-react";
import {
  Button,
  ChatColumn,
  ChatSidePanel,
  cn,
  ConnectionBadge,
  executeDesktopAction,
  JChatProvider,
  localId,
  mergeById,
  messageText,
  resolvePortraitUrl,
  useIdentity,
  useJChat,
} from "@joshu/jchat";

import { fetchVoiceStatus, startJoshuVoiceSession } from "./joshuVoice";
import { Sidebar, type ChatListItem } from "./Sidebar";
import { readJChatDockedFromFrame, requestJChatUndock, syncJChatTray } from "./traySync";

const API_BASE = (import.meta.env.VITE_HERMES_CHAT_API_BASE || "/joshu/api/hermes-chat").replace(/\/+$/, "");
const VOICE_API_BASE = API_BASE.replace(/\/hermes-chat\/?$/, "/voice");
const NARROW_PX = 760;

/** What the microphone is doing, under the composer, so a blocked or waiting microphone is never silent. */
function voiceNotice(hint: string, state: string, name: string): string {
  if (hint) return hint;
  switch (state) {
    case "listening":
      return `Listening. Talk to ${name}, or click Mic to stop.`;
    case "thinking":
    case "speaking":
      return `${name} is answering…`;
    case "error":
      return "The microphone stopped. Click Mic to try again.";
    default:
      return "Turning on the microphone. If your browser asks, allow the microphone.";
  }
}

function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(() => window.innerWidth < NARROW_PX);
  useEffect(() => {
    const onResize = () => setNarrow(window.innerWidth < NARROW_PX);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return narrow;
}

export function App() {
  const identity = useIdentity();
  const portraitUrl = resolvePortraitUrl(identity.imageUrl, identity.avatarUrl);
  const narrow = useNarrow();

  const [listItems, setListItems] = useState<ChatListItem[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState("");
  const [sideOpen, setSideOpen] = useState(false);
  const [docked, setDocked] = useState(() => readJChatDockedFromFrame());
  const [voiceOn, setVoiceOn] = useState(false);
  const [voiceAvailable, setVoiceAvailable] = useState(false);
  const [voiceHint, setVoiceHint] = useState("");
  const [voiceState, setVoiceState] = useState("idle");

  const jchat = useJChat({ apiBase: API_BASE, onListChange: () => void refreshList() });
  const { relay, relayStatus, chat, setChat, boxNow, messages, reloadTranscript, ensureSession } = jchat;

  const openId = useRef(chat.sessionId);
  openId.current = chat.sessionId;

  const refreshList = useCallback(async () => {
    try {
      const result = await relay.request<{ sessions: ChatListItem[] }>("list");
      // Merge by the id of the chat, so only the rows that changed draw again (change jchat-fast-open, D4).
      setListItems((before) => mergeById(result.sessions, before));
      setListError("");
    } catch {
      // The list that the window shows stays. The owner can try again.
      setListError("The chat list did not load.");
    } finally {
      setListLoading(false);
    }
  }, [relay]);

  const startNewChat = () => {
    jchat.startNewChat();
    if (narrow) setSideOpen(false);
  };
  const openChat = (sessionId: string) => {
    if (narrow) setSideOpen(false);
    void jchat.openChat(sessionId);
  };

  // ---- taskbar tray ----

  const lastNotified = useRef<string | null>(null);
  useEffect(() => {
    syncJChatTray({ assistantName: identity.name, portraitUrl, gatewayRunning: relayStatus === "ready" });
  }, [identity.name, portraitUrl, relayStatus]);
  useEffect(() => {
    const last = [...messages].reverse().find((m) => m.role === "assistant" && m.status === "done" && messageText(m));
    if (!last || last.id === lastNotified.current) return;
    const first = lastNotified.current === null;
    lastNotified.current = last.id;
    if (first) return;
    syncJChatTray({ assistantName: identity.name, portraitUrl, notification: messageText(last).slice(0, 120) });
  }, [messages, identity.name, portraitUrl]);
  useEffect(() => {
    try {
      const frame = window.frameElement;
      const fw = frame instanceof Element ? frame.closest(".floatWindow") : null;
      if (!fw) return;
      const sync = () => setDocked(fw.classList.contains("jp-jchat-docked"));
      sync();
      const observer = new MutationObserver(sync);
      observer.observe(fw, { attributes: true, attributeFilter: ["class"] });
      return () => observer.disconnect();
    } catch {
      return;
    }
  }, []);

  // ---- voice (D14: the open chat reloads after each voice turn) ----

  const voiceRef = useRef<{ stop: () => Promise<void> } | null>(null);
  useEffect(() => {
    void fetchVoiceStatus(VOICE_API_BASE).then((status) => {
      setVoiceAvailable(Boolean(status.available));
      setVoiceHint(status.available ? "" : status.reason || "");
    });
  }, []);
  useEffect(() => {
    if (!voiceOn || !voiceAvailable) {
      void voiceRef.current?.stop();
      voiceRef.current = null;
      return;
    }
    let cancelled = false;
    setVoiceHint("");
    setVoiceState("connecting");
    void (async () => {
      try {
        const sessionId = await ensureSession();
        const live: { id: string | null } = { id: null };
        const session = await startJoshuVoiceSession({
          voiceApiBase: VOICE_API_BASE,
          sessionId,
          onState: (state) => setVoiceState(state),
          onUserTranscript: (text, partial) => {
            if (partial || !text.trim()) return;
            const assistantId = localId("assistant");
            live.id = assistantId;
            setChat((current) => ({
              ...current,
              messages: [
                ...current.messages,
                { id: localId("user"), role: "user", parts: [{ type: "text", text: text.trim() }], status: "done", createdAt: boxNow() },
                { id: assistantId, role: "assistant", parts: [], status: "running" },
              ],
            }));
          },
          onAssistantDelta: (delta) => {
            const id = live.id;
            if (!id) return;
            setChat((current) => ({
              ...current,
              messages: current.messages.map((m) => (m.id === id ? { ...m, parts: [{ type: "text", text: messageText(m) + delta }] } : m)),
            }));
          },
          onAssistantDone: (text) => {
            const id = live.id;
            live.id = null;
            setChat((current) => ({
              ...current,
              messages: current.messages.map((m) => (m.id === id ? { ...m, parts: [{ type: "text", text: text.trim() ? text : messageText(m) }], status: "done" } : m)),
            }));
            window.setTimeout(() => void reloadTranscript(sessionId), 1500);
          },
          onThinkJobStart: () => undefined,
          onDesktopAction: (action) => void executeDesktopAction(action),
          onBargeIn: () => {
            const id = live.id;
            live.id = null;
            setChat((current) => ({ ...current, messages: current.messages.map((m) => (m.id === id ? { ...m, status: "done" } : m)) }));
          },
          onError: (msg) => setVoiceHint(msg),
          onAudioLevel: (level) => syncJChatTray({ assistantName: identity.name, portraitUrl, voiceInputOn: true, voiceAvailable: true, audioLevel: level }),
        });
        if (cancelled) await session.stop();
        else voiceRef.current = session;
      } catch (e) {
        if (!cancelled) setVoiceHint(`Voice connection failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    })();
    return () => {
      cancelled = true;
      void voiceRef.current?.stop();
      voiceRef.current = null;
    };
  }, [voiceOn, voiceAvailable, setChat, boxNow, ensureSession, reloadTranscript, identity.name, portraitUrl]);
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if ((event.data as { type?: string } | null)?.type === "jchat:voice-toggle") setVoiceOn((v) => !v);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  // ---- render ----

  const activeTitle = listItems.find((item) => item.id === chat.sessionId)?.title;
  const showSide = !narrow || sideOpen;

  return (
    <JChatProvider chat={jchat} identity={identity}>
      <div
        className={cn(
          "relative grid h-full bg-canvas",
          narrow
            ? "grid-cols-1"
            : jchat.artifact
              ? "grid-cols-[var(--ui-sidebar-w)_minmax(0,1fr)_minmax(320px,44%)]"
              : "grid-cols-[var(--ui-sidebar-w)_minmax(0,1fr)]",
        )}
      >
        {showSide ? (
          <Sidebar
            items={listItems}
            activeId={chat.sessionId}
            loading={listLoading}
            error={listError}
            onRetry={() => void refreshList()}
            onNewChat={startNewChat}
            onOpen={openChat}
            onRename={async (id, title) => {
              await relay.request("rename", { sessionId: id, title });
              setListItems((items) => items.map((item) => (item.id === id ? { ...item, title } : item)));
            }}
            onDelete={async (id) => {
              await relay.request("delete", { sessionId: id });
              jchat.forgetChat(id);
              setListItems((items) => items.filter((item) => item.id !== id));
              if (openId.current === id) startNewChat();
            }}
            onClose={narrow ? () => setSideOpen(false) : undefined}
          />
        ) : null}
        <ChatColumn
          chat={jchat}
          header={
            <>
              {narrow ? (
                <Button variant="ghost" size="icon" className="-ml-1.5" title="Past chats" onClick={() => setSideOpen(true)}>
                  <Menu />
                  <span className="sr-only">Past chats</span>
                </Button>
              ) : null}
              <span className="min-w-0 truncate text-md font-semibold">{activeTitle || (chat.sessionId ? "Chat" : `New chat with ${identity.name}`)}</span>
              <ConnectionBadge status={relayStatus} className="max-sm:hidden" />
              <span className="flex-1" />
              {docked ? (
                <Button variant="ghost" size="sm" onClick={() => requestJChatUndock()}>
                  Open in a window
                </Button>
              ) : null}
              <Button
                variant={voiceOn ? "default" : "ghost"}
                size="sm"
                aria-pressed={voiceOn}
                disabled={!voiceAvailable}
                title={voiceAvailable ? (voiceOn ? "Turn the microphone off" : "Talk instead of typing") : voiceHint || "Voice is not available"}
                onClick={() => setVoiceOn((v) => !v)}
              >
                <Mic />
                {voiceOn ? "Mic on" : "Mic"}
              </Button>
            </>
          }
          empty={
            <div className="m-auto flex max-w-[460px] flex-col items-center gap-2 py-10 text-center">
              {portraitUrl ? <img className="mb-2 size-16 rounded-(--ui-radius-pill) object-cover" src={portraitUrl} alt="" onError={(e) => (e.currentTarget.style.display = "none")} /> : null}
              <h1 className="text-2xl font-semibold tracking-tight max-sm:text-xl">What can I do for you?</h1>
              <p className="text-base text-muted-foreground">
                Ask {identity.name} anything. Add a photo, a PDF, or a document, and {identity.name} reads it. Each step shows here as{" "}
                {identity.name} works.
              </p>
            </div>
          }
          composerNotice={
            voiceOn ? <div className={cn("text-sm", voiceHint ? "text-err" : "text-muted-foreground")}>{voiceNotice(voiceHint, voiceState, identity.name)}</div> : null
          }
        />
        <ChatSidePanel chat={jchat} overlay={narrow} />
      </div>
    </JChatProvider>
  );
}
