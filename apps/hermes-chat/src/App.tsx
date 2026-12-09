/**
 * jChat: the chat with the companion on the Joshu desktop (change jchat-full-chat).
 * The window talks to the Hermes gateway socket through the jChat relay of the box.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AssistantRuntimeProvider,
  useExternalStoreRuntime,
  type AppendMessage,
  type AttachmentAdapter,
  type CompleteAttachment,
  type PendingAttachment,
  type ThreadMessageLike,
} from "@assistant-ui/react";

import { CircleAlert, Menu, Mic } from "lucide-react";

import { splitArtifacts, type Artifact } from "./artifacts";
import {
  applyRelayEvent,
  emptyChat,
  keepLiveResults,
  localId,
  messageText,
  transcriptToMessages,
  type ChatAttachment,
  type ChatMessage,
  type ChatState,
  type ClarifyPart,
  type RelayEvent,
  type TranscriptRow,
} from "./chatStore";
import { applyOwnerPrompt, syncOpenOwnerPrompts, type OwnerPromptCard, type OwnerPromptChoice } from "./ownerPrompts";
import { browserNoticeStorage, loadNotices, markNoticesTold, noticeSessionKey, rememberNotice, untoldNotices } from "./goalNotices";
import { Alert, AlertDescription } from "./components/ui/alert";
import { Badge } from "./components/ui/badge";
import { Button } from "./components/ui/button";
import { executeDesktopAction, matchQuickDesktopOpen, type DesktopAction } from "./desktopActions";
import { JChatUiContext, type JChatUi } from "./jchatContext";
import { fetchVoiceStatus, startJoshuVoiceSession } from "./joshuVoice";
import { cn } from "./lib/utils";
import { RelayClient, uploadFile, type RelayStatus } from "./relayClient";
import { SidePanel } from "./SidePanel";
import { onPhoneHomeScreen } from "./surface";
import { Sidebar, type ChatListItem } from "./Sidebar";
import { ThreadView } from "./Thread";
import { readJChatDockedFromFrame, requestJChatUndock, syncJChatTray } from "./traySync";
import { resolvePortraitUrl, useIdentity } from "./useIdentity";

export const API_BASE = (import.meta.env.VITE_HERMES_CHAT_API_BASE || "/joshu/api/hermes-chat").replace(/\/+$/, "");
const API_ROOT = API_BASE.replace(/\/hermes-chat\/?$/, "");
const VOICE_API_BASE = API_BASE.replace(/\/hermes-chat\/?$/, "/voice");
const NARROW_PX = 760;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const NATIVE_IMAGE = /^image\/(png|jpeg|gif|webp)$/;

type UploadedAttachment = CompleteAttachment & { uploadId?: string; previewUrl?: string };

function toThreadMessage(message: ChatMessage): ThreadMessageLike {
  const content = message.parts.map((part) => {
    switch (part.type) {
      case "text":
        return { type: "text" as const, text: part.text };
      case "reasoning":
        return { type: "reasoning" as const, text: part.text };
      case "step":
        return {
          type: "tool-call" as const,
          toolCallId: part.id,
          toolName: part.name || "step",
          args: part.args && typeof part.args === "object" && !Array.isArray(part.args) ? (part.args as Record<string, never>) : {},
          argsText: part.args === undefined ? "" : JSON.stringify(part.args),
          result: part.status === "running" ? undefined : part.hasResult ? part.result ?? "" : "",
          isError: part.isError,
          artifact: part,
        };
      case "clarify":
        return { type: "data-clarify" as const, data: part };
    }
  });
  if (message.role === "user") {
    return { id: message.id, role: "user", content: content.length ? content : [{ type: "text", text: "" }] };
  }
  return {
    id: message.id,
    role: "assistant",
    content,
    status:
      message.status === "running"
        ? { type: "running" }
        : message.status === "stopped"
          ? { type: "incomplete", reason: "cancelled" }
          : message.status === "error"
            ? { type: "incomplete", reason: "error", error: message.error }
            : { type: "complete", reason: "stop" },
  };
}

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
  const relay = useMemo(() => RelayClient.forApiBase(API_BASE), []);
  const narrow = useNarrow();

  const [relayStatus, setRelayStatus] = useState<RelayStatus>("connecting");
  const [chat, setChat] = useState<ChatState>(() => emptyChat());
  const chatRef = useRef(chat);
  chatRef.current = chat;
  const [notices, setNotices] = useState<ChatMessage[]>([]);
  const [listItems, setListItems] = useState<ChatListItem[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState("");
  const [sideOpen, setSideOpen] = useState(false);
  const [artifact, setArtifact] = useState<Artifact | null>(null);
  const [banner, setBanner] = useState("");
  const [docked, setDocked] = useState(() => readJChatDockedFromFrame());
  const [voiceOn, setVoiceOn] = useState(false);
  const [voiceAvailable, setVoiceAvailable] = useState(false);
  const [voiceHint, setVoiceHint] = useState("");
  const [voiceState, setVoiceState] = useState("idle");
  const pendingNewChat = useRef(false);
  const openedArtifacts = useRef(new Set<string>());

  // ---- relay connection and events ----

  const refreshList = useCallback(async () => {
    try {
      const result = await relay.request<{ sessions: ChatListItem[] }>("list");
      setListItems(result.sessions);
      setListError("");
    } catch (e) {
      setListError(e instanceof Error ? e.message : String(e));
    } finally {
      setListLoading(false);
    }
  }, [relay]);

  const reloadTranscript = useCallback(
    async (sessionId: string) => {
      try {
        const result = await relay.request<{ rows?: TranscriptRow[] }>("transcript", { sessionId });
        const saved = transcriptToMessages(result.rows ?? []);
        setChat((current) => {
          if (current.sessionId !== sessionId || current.running) return current;
          const merged = keepLiveResults(saved, current.messages);
          // Keep the files that this window showed on its own messages.
          const files = new Map(current.messages.filter((m) => m.role === "user" && m.attachments?.length).map((m) => [messageText(m), m.attachments]));
          return { ...current, messages: merged.map((m) => (m.role === "user" && files.has(messageText(m)) ? { ...m, attachments: files.get(messageText(m)) } : m)) };
        });
      } catch {
        /* the next turn reloads again */
      }
    },
    [relay],
  );

  useEffect(() => {
    const offStatus = relay.onStatus(setRelayStatus);
    let listTimer: number | null = null;
    const offEvent = relay.onEvent((ev: RelayEvent & { action?: DesktopAction }) => {
      if (ev.event === "relay.ready") {
        void refreshList();
        const sid = chatRef.current.sessionId;
        if (sid) {
          void relay
            .request<{ ownerPrompts?: unknown[] }>("open", { sessionId: sid })
            .then((opened) =>
              setChat((current) =>
                current.sessionId === sid ? { ...current, ownerPrompts: syncOpenOwnerPrompts(current.ownerPrompts, opened.ownerPrompts) } : current,
              ),
            )
            .catch(() => undefined);
        }
        return;
      }
      if (ev.event === "sessions.changed") {
        if (listTimer) window.clearTimeout(listTimer);
        listTimer = window.setTimeout(() => void refreshList(), 800);
        return;
      }
      if (ev.event === "session.created" && ev.sessionId && pendingNewChat.current) {
        pendingNewChat.current = false;
        setChat((current) => (current.sessionId ? current : { ...current, sessionId: ev.sessionId! }));
        return;
      }
      if (ev.event === "desktop_action" && ev.action) {
        void executeDesktopAction(ev.action);
        return;
      }
      setChat((current) => applyRelayEvent(current, ev));
      if (ev.event === "message.complete" && ev.sessionId) {
        window.setTimeout(() => void reloadTranscript(ev.sessionId!), 300);
        void refreshList();
      }
    });
    relay.start();
    return () => {
      offStatus();
      offEvent();
      relay.close();
    };
  }, [relay, refreshList, reloadTranscript]);

  // ---- chat actions ----

  const startNewChat = useCallback(() => {
    pendingNewChat.current = false;
    setChat(emptyChat());
    setNotices([]);
    setArtifact(null);
    if (narrow) setSideOpen(false);
  }, [narrow]);

  const openChat = useCallback(
    async (sessionId: string) => {
      if (narrow) setSideOpen(false);
      if (sessionId === chatRef.current.sessionId) return;
      setArtifact(null);
      setNotices([]);
      setChat({ ...emptyChat(sessionId) });
      try {
        const opened = await relay.request<{ running: boolean; generation: number; ownerPrompts?: unknown[] }>("open", { sessionId });
        setChat((current) =>
          current.sessionId === sessionId
            ? {
                ...current,
                running: opened.running,
                generation: opened.generation,
                ownerPrompts: syncOpenOwnerPrompts(current.ownerPrompts, opened.ownerPrompts),
              }
            : current,
        );
        await reloadTranscript(sessionId);
      } catch (e) {
        setBanner(e instanceof Error ? e.message : String(e));
      }
    },
    [relay, reloadTranscript, narrow],
  );

  const pendingClarify = (state: ChatState): ClarifyPart | null => {
    for (let i = state.messages.length - 1; i >= 0; i -= 1) {
      const message = state.messages[i];
      if (message.role !== "assistant") break;
      for (let j = message.parts.length - 1; j >= 0; j -= 1) {
        const part = message.parts[j];
        if (part.type === "clarify" && !part.settled) return part;
      }
    }
    return null;
  };

  /** A click on an owner prompt card: the relay resolves the owner prompt by its id. */
  const answerOwnerPrompt = useCallback(
    async (card: OwnerPromptCard, choice: OwnerPromptChoice) => {
      const result = await relay.request<{ prompt?: unknown }>("prompt", { promptId: card.id, choice });
      setChat((current) => ({ ...current, ownerPrompts: applyOwnerPrompt(current.ownerPrompts, result.prompt) }));
    },
    [relay],
  );

  const answerClarify = useCallback(
    async (part: ClarifyPart, answer: string) => {
      const sessionId = chatRef.current.sessionId;
      if (!sessionId) return;
      await relay.request("clarify", { sessionId, promptId: part.promptId, generation: part.generation, answer });
      setChat((current) => ({
        ...current,
        messages: current.messages.map((m) => ({
          ...m,
          parts: m.parts.map((p) => (p.type === "clarify" && p.promptId === part.promptId ? { ...p, settled: true, answer } : p)),
        })),
      }));
    },
    [relay],
  );

  const sendTurn = useCallback(
    async (message: AppendMessage, edit?: { rowId: number; fromId: string }) => {
      const text = message.content
        .filter((part): part is { type: "text"; text: string } => part.type === "text")
        .map((part) => part.text)
        .join("\n")
        .trim();
      const files = (message.attachments ?? []) as UploadedAttachment[];
      const uploadIds = files.map((file) => file.uploadId ?? file.id);
      const state = chatRef.current;

      if (!edit) {
        const question = pendingClarify(state);
        if (question && text && files.length === 0) {
          await answerClarify(question, text);
          return;
        }
        const quickOpen = files.length === 0 ? matchQuickDesktopOpen(text) : null;
        if (quickOpen) {
          setChat((current) => ({
            ...current,
            messages: [
              ...current.messages,
              { id: localId("user"), role: "user", parts: [{ type: "text", text }], status: "done" },
              { id: localId("assistant"), role: "assistant", parts: [{ type: "text", text: `Opened ${quickOpen.target}.` }], status: "done" },
            ],
          }));
          void executeDesktopAction(quickOpen);
          return;
        }
      }

      const attachments: ChatAttachment[] = files.map((file) => ({ id: file.uploadId ?? file.id, name: file.name, mime: file.contentType ?? "", previewUrl: file.previewUrl }));
      const userMessage: ChatMessage = { id: localId("user"), role: "user", parts: [{ type: "text", text }], status: "done", attachments };
      setChat((current) => {
        let messages = current.messages;
        if (edit) {
          const index = messages.findIndex((m) => m.id === edit.fromId);
          if (index >= 0) messages = messages.slice(0, index);
        }
        return { ...current, messages: [...messages, userMessage], running: true };
      });
      if (!state.sessionId) pendingNewChat.current = true;
      setBanner("");
      try {
        const told = !edit && state.sessionId ? untoldNotices(browserNoticeStorage(), state.sessionId) : [];
        const result = edit
          ? await relay.request<{ sessionId: string }>("edit", { sessionId: state.sessionId, rowId: edit.rowId, text, uploadIds })
          : await relay.request<{ sessionId: string }>("send", {
              sessionId: state.sessionId ?? undefined,
              text,
              uploadIds,
              notices: told.map((n) => n.text),
              ...(onPhoneHomeScreen() ? { surface: "phone" } : {}),
            });
        if (state.sessionId) markNoticesTold(browserNoticeStorage(), state.sessionId, told.map((n) => n.id));
        pendingNewChat.current = false;
        setChat((current) => (current.sessionId ? current : { ...current, sessionId: result.sessionId }));
        void refreshList();
      } catch (e) {
        pendingNewChat.current = false;
        const error = e instanceof Error ? e.message : String(e);
        setChat((current) => ({
          ...current,
          running: false,
          messages: [...current.messages, { id: localId("assistant"), role: "assistant", parts: [], status: "error", error }],
        }));
      }
    },
    [relay, answerClarify, refreshList],
  );

  const onNew = useCallback((message: AppendMessage) => sendTurn(message), [sendTurn]);

  const onEdit = useCallback(
    async (message: AppendMessage) => {
      const source = chatRef.current.messages.find((m) => m.id === message.sourceId);
      if (!source?.rowId) {
        setBanner("This message cannot be edited yet. Try again when the answer has finished.");
        return;
      }
      await sendTurn(message, { rowId: source.rowId, fromId: source.id });
    },
    [sendTurn],
  );

  const onCancel = useCallback(async () => {
    const sessionId = chatRef.current.sessionId;
    if (!sessionId) return;
    try {
      await relay.request("stop", { sessionId });
    } catch (e) {
      setBanner(e instanceof Error ? e.message : String(e));
    }
  }, [relay]);

  const attachmentAdapter = useMemo<AttachmentAdapter>(
    () => ({
      accept: "*",
      async add({ file }) {
        if (file.size > MAX_FILE_BYTES) {
          // assistant-ui drops a refused file silently, so jChat says why (spec owner-web-chat, C4).
          setBanner(`${file.name} is too big. Each file can be up to 25 MB.`);
          throw new Error("Each file can be up to 25 MB.");
        }
        const attachment: PendingAttachment = {
          id: localId("file"),
          type: NATIVE_IMAGE.test(file.type) ? "image" : file.type === "application/pdf" ? "document" : "file",
          name: file.name,
          contentType: file.type,
          file,
          status: { type: "requires-action", reason: "composer-send" },
        };
        return attachment;
      },
      async remove() {
        /* the upload is only made on send */
      },
      async send(attachment) {
        const uploaded = await uploadFile(API_BASE, attachment.file).catch((error: Error) => {
          setBanner(`${attachment.name} could not be added: ${error.message}`);
          throw error;
        });
        const previewUrl = NATIVE_IMAGE.test(attachment.file.type) ? URL.createObjectURL(attachment.file) : undefined;
        const complete: UploadedAttachment = {
          ...attachment,
          id: uploaded.id,
          uploadId: uploaded.id,
          previewUrl,
          status: { type: "complete" },
          content: [],
        };
        return complete;
      },
    }),
    [],
  );

  const displayMessages = useMemo(() => [...chat.messages, ...notices], [chat.messages, notices]);
  const byId = useMemo(() => new Map(displayMessages.map((m) => [m.id, m])), [displayMessages]);

  const runtime = useExternalStoreRuntime<ChatMessage>({
    messages: displayMessages,
    convertMessage: toThreadMessage,
    isRunning: chat.running,
    onNew,
    onEdit,
    onCancel,
    adapters: { attachments: attachmentAdapter },
  });

  // Open the side panel when an answer with long content finishes (spec A5).
  useEffect(() => {
    const last = chat.messages[chat.messages.length - 1];
    if (!last || last.role !== "assistant" || last.status !== "done") return;
    if (openedArtifacts.current.has(last.id)) return;
    openedArtifacts.current.add(last.id);
    const found = splitArtifacts(messageText(last), last.id).find((segment) => segment.kind === "artifact");
    if (found && found.kind === "artifact" && last.id.startsWith("assistant-")) setArtifact(found.artifact);
  }, [chat.messages]);

  // ---- goal notices (results of earlier requests finished in the background) ----

  useEffect(() => {
    const sessionId = chat.sessionId;
    if (!sessionId) return;
    const sessionKey = noticeSessionKey(sessionId);
    const storage = browserNoticeStorage();
    let stopped = false;
    const saved = loadNotices(storage, sessionId);
    if (saved.length > 0) {
      setNotices((current) => {
        const known = new Set(current.map((m) => m.id));
        const restored: ChatMessage[] = saved
          .filter((n) => !known.has(n.id))
          .map((n) => ({ id: n.id, role: "assistant", parts: [{ type: "text", text: n.text }], status: "done", notice: true }));
        return [...current, ...restored];
      });
    }
    // Realtime-goal results of this session, and owner outbox items that no route delivered
    // (change owner-projects: they show in jChat on the next open; 404 while the switch is off).
    const sources = [
      {
        list: `${API_ROOT}/realtime-goals/surface-events?sessionKey=${encodeURIComponent(sessionKey)}`,
        consume: (id: string) => `${API_ROOT}/realtime-goals/surface-events/${encodeURIComponent(id)}/consume`,
      },
      {
        list: `${API_ROOT}/owner-projects/outbox/jchat`,
        consume: (id: string) => `${API_ROOT}/owner-projects/outbox/jchat/${encodeURIComponent(id)}/seen`,
      },
    ];
    const pollSource = async (source: (typeof sources)[number]) => {
      try {
        const response = await fetch(source.list, { cache: "no-store" });
        if (!response.ok) return;
        const payload = (await response.json()) as { events?: Array<{ id?: string; text?: string }> };
        for (const event of payload.events ?? []) {
          if (!event.id || !event.text || stopped) continue;
          const id = event.id;
          const text = event.text;
          const kept = rememberNotice(storage, sessionId, { id, text });
          setNotices((current) =>
            current.some((m) => m.id === id) ? current : [...current, { id, role: "assistant", parts: [{ type: "text", text }], status: "done", notice: true }],
          );
          // Confirm only a notice that the browser saved, so a reload cannot lose it.
          if (!kept) continue;
          await fetch(source.consume(id), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ sessionKey }),
          });
        }
      } catch {
        /* box warming; the next poll tries again */
      }
    };
    const poll = async () => {
      if (stopped || chatRef.current.running) return;
      for (const source of sources) await pollSource(source);
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 5_000);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [chat.sessionId]);

  // ---- taskbar tray ----

  const lastNotified = useRef<string | null>(null);
  useEffect(() => {
    syncJChatTray({ assistantName: identity.name, portraitUrl, gatewayRunning: relayStatus === "ready" });
  }, [identity.name, portraitUrl, relayStatus]);
  useEffect(() => {
    const last = [...displayMessages].reverse().find((m) => m.role === "assistant" && m.status === "done" && messageText(m));
    if (!last || last.id === lastNotified.current) return;
    const first = lastNotified.current === null;
    lastNotified.current = last.id;
    if (first) return;
    syncJChatTray({ assistantName: identity.name, portraitUrl, notification: messageText(last).slice(0, 120) });
  }, [displayMessages, identity.name, portraitUrl]);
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
        let sessionId = chatRef.current.sessionId;
        if (!sessionId) {
          const created = await relay.request<{ sessionId: string }>("create");
          sessionId = created.sessionId;
          pendingNewChat.current = false;
          setChat((current) => (current.sessionId ? current : { ...current, sessionId }));
        }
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
                { id: localId("user"), role: "user", parts: [{ type: "text", text: text.trim() }], status: "done" },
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
            const sid = chatRef.current.sessionId;
            if (sid) window.setTimeout(() => void reloadTranscript(sid), 1500);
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
  }, [voiceOn, voiceAvailable, relay, reloadTranscript, identity.name, portraitUrl]);
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if ((event.data as { type?: string } | null)?.type === "jchat:voice-toggle") setVoiceOn((v) => !v);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  // ---- render ----

  const ui = useMemo<JChatUi>(
    () => ({
      companionName: identity.name,
      portraitUrl,
      ownerName: identity.ownerDisplayName,
      messageById: (id) => byId.get(id),
      openArtifact: (a) => setArtifact(a),
      answerClarify,
      ownerPrompts: chat.ownerPrompts,
      answerOwnerPrompt,
      running: chat.running,
    }),
    [identity.name, portraitUrl, identity.ownerDisplayName, byId, answerClarify, chat.ownerPrompts, answerOwnerPrompt, chat.running],
  );

  const statusText =
    relayStatus === "ready" ? "Online" : relayStatus === "connecting" ? "Connecting…" : relayStatus === "reconnecting" ? "Reconnecting…" : "Starting up…";
  const statusVariant = relayStatus === "ready" ? "ok" : relayStatus === "reconnecting" || relayStatus === "connecting" ? "warn" : "default";
  const activeTitle = listItems.find((item) => item.id === chat.sessionId)?.title;
  const showSide = !narrow || sideOpen;

  return (
    <JChatUiContext.Provider value={ui}>
      <AssistantRuntimeProvider runtime={runtime}>
        <div
          className={cn(
            "grid h-full bg-canvas",
            narrow ? "grid-cols-1" : artifact ? "grid-cols-[var(--ui-sidebar-w)_minmax(0,1fr)_minmax(320px,44%)]" : "grid-cols-[var(--ui-sidebar-w)_minmax(0,1fr)]",
          )}
        >
          {showSide ? (
            <Sidebar
              items={listItems}
              activeId={chat.sessionId}
              loading={listLoading}
              error={listError}
              onNewChat={startNewChat}
              onOpen={(id) => void openChat(id)}
              onRename={async (id, title) => {
                await relay.request("rename", { sessionId: id, title });
                setListItems((items) => items.map((item) => (item.id === id ? { ...item, title } : item)));
              }}
              onDelete={async (id) => {
                await relay.request("delete", { sessionId: id });
                setListItems((items) => items.filter((item) => item.id !== id));
                if (chatRef.current.sessionId === id) startNewChat();
              }}
              onClose={narrow ? () => setSideOpen(false) : undefined}
            />
          ) : null}
          <main className="flex min-h-0 min-w-0 flex-col">
            <header className="flex h-[46px] shrink-0 items-center gap-2.5 border-b border-hairline px-4 max-sm:px-3">
              {narrow ? (
                <Button variant="ghost" size="icon" className="-ml-1.5" title="Past chats" onClick={() => setSideOpen(true)}>
                  <Menu />
                  <span className="sr-only">Past chats</span>
                </Button>
              ) : null}
              <span className="min-w-0 truncate text-md font-semibold">{activeTitle || (chat.sessionId ? "Chat" : `New chat with ${identity.name}`)}</span>
              <Badge variant={statusVariant} className="max-sm:hidden">
                <span className="size-1.5 rounded-(--ui-radius-pill) bg-current" aria-hidden />
                {statusText}
              </Badge>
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
            </header>
            {banner ? (
              <Alert variant="warn" role="status" className="mx-4 mt-2 w-auto">
                <CircleAlert aria-hidden />
                <AlertDescription className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span>{banner}</span>
                  <Button variant="link" size="sm" className="h-auto text-sm" onClick={() => setBanner("")}>
                    Dismiss
                  </Button>
                </AlertDescription>
              </Alert>
            ) : null}
            <ThreadView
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
          </main>
          {artifact ? <SidePanel artifact={artifact} overlay={narrow} onClose={() => setArtifact(null)} /> : null}
        </div>
      </AssistantRuntimeProvider>
    </JChatUiContext.Provider>
  );
}
