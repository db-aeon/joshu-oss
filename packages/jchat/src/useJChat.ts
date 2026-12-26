/**
 * The chat with the companion, for jChat and for the panel of a desktop app (changes jchat-full-chat and
 * office-companion-edits): one connection to the jChat relay, the state of the open chat, and the actions of
 * the owner. The component that uses it draws the chat with JChatProvider and ChatColumn.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import {
  useExternalStoreRuntime,
  type AppendMessage,
  type AssistantRuntime,
  type AttachmentAdapter,
  type CompleteAttachment,
  type PendingAttachment,
  type ThreadMessageLike,
} from "@assistant-ui/react";

import { splitArtifacts, type Artifact } from "./artifacts";
import {
  applyRelayEvent,
  emptyChat,
  keepLiveResults,
  keepLiveTurn,
  withoutLiveTurn,
  localId,
  messageText,
  PREVIEW_IMAGE,
  reuseUnchanged,
  transcriptToMessages,
  type ChatAttachment,
  type ChatMessage,
  type ChatState,
  type ClarifyPart,
  type RelayEvent,
} from "./chatStore";
import { ChatCache } from "./chatCache";
import { hasGap, joinPages, mergeNewest, prependOlder, rowsBefore, type ChatHistory, type HistoryPage } from "./history";
import { applyOwnerPrompt, syncOpenOwnerPrompts, type OwnerPromptCard, type OwnerPromptChoice } from "./ownerPrompts";
import { browserNoticeStorage, dropSettledQuestions, markNoticesTold, noticeMessage, noticeSessionKey, placeNotices, rememberNotice, timeOldNotices, untoldNotices } from "./goalNotices";
import { executeDesktopAction, matchQuickDesktopOpen, type DesktopAction } from "./desktopActions";
import { CONNECTION_DROPPED, RelayClient, uploadFile, uploadFileUrl, type RelayStatus } from "./relayClient";
import { onPhoneHomeScreen } from "./surface";

const MAX_FILE_BYTES = 25 * 1024 * 1024;
/** After a request with many steps, at most this many older pages are read to reach the loaded rows. */
const GAP_PAGES_MAX = 5;

/** What relay operation `open` answers: the state of the session and the newest page of its rows. */
type OpenedChat = HistoryPage & { running: boolean; generation: number; ownerPrompts?: unknown[] };

/** A chat as the tab keeps it: what the window showed, and the saved rows behind it. */
type KeptChat = { chat: ChatState; history: ChatHistory };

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

/** The app and the open file of a chat in the panel of a desktop app. Each file has its own chats. */
export type JChatApp = {
  /** The id in joshu.app.json, for example "office-app". */
  id: string;
  /** Names the open file on the box. The box finds the last chat of the file with it. */
  scope: string;
  /** The name of the file, for the list of past chats in jChat. */
  label: string;
  /** What the owner sees in the app at the moment of the message. It goes to the companion, not into the chat. */
  getState: () => Record<string, unknown>;
  /** The panel starts with an empty chat, for example for a file that does not exist yet. */
  startsEmpty?: boolean;
};

export type JChatOptions = {
  apiBase?: string;
  /** Set in the panel of a desktop app. Keep the same object for the same file. */
  app?: JChatApp;
  /** The list of chats on the box can be different now. */
  onListChange?: () => void;
};

export type JChat = {
  relay: RelayClient;
  relayStatus: RelayStatus;
  chat: ChatState;
  setChat: Dispatch<SetStateAction<ChatState>>;
  /** The time on the clock of the box, in seconds. Each new message of the owner needs it as `createdAt`. */
  boxNow: () => number;
  /** The messages of the chat, with each notice where it arrived. */
  messages: ChatMessage[];
  runtime: AssistantRuntime;
  artifact: Artifact | null;
  setArtifact: (artifact: Artifact | null) => void;
  banner: string;
  setBanner: (text: string) => void;
  startNewChat: () => void;
  openChat: (sessionId: string) => Promise<void>;
  reloadTranscript: (sessionId: string) => Promise<void>;
  /** Loads the next older page of the open chat. Does nothing while a page loads or when there is none. */
  loadOlder: () => Promise<void>;
  /** The owner deleted a chat: the tab keeps nothing of it. */
  forgetChat: (sessionId: string) => void;
  /** The id of the open chat; makes a chat on the box when the open one is new. */
  ensureSession: () => Promise<string>;
  /** Sends a message that the owner did not type, for example from a button. */
  sendText: (text: string) => Promise<void>;
  answerClarify: (part: ClarifyPart, answer: string) => Promise<void>;
  answerOwnerPrompt: (card: OwnerPromptCard, choice: OwnerPromptChoice) => Promise<void>;
};

/** The question of the companion that waits for the answer of the owner. */
function pendingClarify(state: ChatState): ClarifyPart | null {
  for (let i = state.messages.length - 1; i >= 0; i -= 1) {
    const message = state.messages[i];
    if (message.role !== "assistant") break;
    for (let j = message.parts.length - 1; j >= 0; j -= 1) {
      const part = message.parts[j];
      if (part.type === "clarify" && !part.settled) return part;
    }
  }
  return null;
}

const textOf = (message: AppendMessage): string =>
  message.content
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("\n")
    .trim();

const filesOf = (message: AppendMessage): UploadedAttachment[] => (message.attachments ?? []) as UploadedAttachment[];

export function useJChat({ apiBase = "/joshu/api/hermes-chat", app, onListChange }: JChatOptions = {}): JChat {
  const apiRoot = apiBase.replace(/\/hermes-chat\/?$/, "");
  const relay = useMemo(() => RelayClient.forApiBase(apiBase), [apiBase]);
  const listChanged = useRef(onListChange);
  listChanged.current = onListChange;

  const [relayStatus, setRelayStatus] = useState<RelayStatus>("connecting");
  const [chat, setChat] = useState<ChatState>(() => emptyChat());
  const chatRef = useRef(chat);
  chatRef.current = chat;
  const [notices, setNotices] = useState<ChatMessage[]>([]);
  const [artifact, setArtifact] = useState<Artifact | null>(null);
  const [banner, setBanner] = useState("");
  const pendingNewChat = useRef(false);
  /**
   * How far the clock of the box is ahead of the clock of this computer, in seconds. The saved messages have the time
   * of the box, so the window uses the same clock for a new message and for a notice.
   */
  const boxClockAhead = useRef(0);
  const boxNow = useCallback(() => Date.now() / 1000 + boxClockAhead.current, []);
  const openedArtifacts = useRef(new Set<string>());
  /** True after the panel of a desktop app looked for the last chat of its file. */
  const lookedForChat = useRef(false);

  // ---- chats ----

  /** The saved rows of the open chat. `sessionId` says which chat they are of. */
  const history = useRef<{ sessionId: string; rows: ChatHistory } | null>(null);
  const historyOf = useCallback((sessionId: string) => (history.current?.sessionId === sessionId ? history.current.rows : null), []);
  /** The chats that the owner opened in this tab. In memory only: see chatCache.ts. */
  const kept = useRef(new ChatCache<KeptChat>());
  /**
   * Raised by each open, send, edit, and new chat. A read of the newest rows that started before is
   * dropped, so an old answer never takes the place of what the owner did since (design D4).
   */
  const readToken = useRef(0);
  const olderBusy = useRef(false);

  /**
   * Show the loaded rows of a chat, and keep what the window knows that the rows do not have. With
   * `liveTurn`, a request runs and its messages are not in the rows yet, so they stay after the rows.
   */
  const showHistory = useCallback(
    (sessionId: string, rows: ChatHistory, also?: (current: ChatState) => Partial<ChatState>, liveTurn = false) => {
      history.current = { sessionId, rows };
      // The relay puts the files of each owner message on its saved row (change jchat-history-attachments).
      const saved = transcriptToMessages(rows.rows, (id) => uploadFileUrl(apiBase, id));
      setChat((current) => {
        if (current.sessionId !== sessionId) return current;
        let merged = keepLiveResults(saved, current.messages);
        if (liveTurn) merged = keepLiveTurn(merged, current.messages);
        // An image that this window sent keeps its local preview, so it does not load again.
        const previews = new Map(current.messages.flatMap((m) => m.attachments ?? []).filter((f) => f.previewUrl?.startsWith("blob:")).map((f) => [f.id, f.previewUrl]));
        if (previews.size > 0) {
          merged = merged.map((m) =>
            m.attachments?.some((f) => previews.has(f.id) && f.available !== false)
              ? { ...m, attachments: m.attachments.map((f) => (previews.has(f.id) && f.available !== false ? { ...f, previewUrl: previews.get(f.id) } : f)) }
              : m,
          );
        }
        return {
          ...current,
          ...also?.(current),
          messages: reuseUnchanged(merged, current.messages),
          loading: false,
          loadError: undefined,
          hasOlder: rows.olderCursor !== null,
        };
      });
    },
    [apiBase],
  );

  /** One request of the owner can save more rows than a page holds. Read older pages until they reach the loaded rows. */
  const reachLoaded = useCallback(
    async (sessionId: string, newest: HistoryPage): Promise<HistoryPage> => {
      let page = newest;
      for (let read = 0; read < GAP_PAGES_MAX && hasGap(historyOf(sessionId), page); read += 1) {
        const older = await relay.request<HistoryPage>("transcript", { sessionId, cursor: page.nextCursor });
        if (older.reset) break;
        page = joinPages(older, page);
      }
      return page;
    },
    [relay, historyOf],
  );

  /** Read the newest page of the open chat again, after a request ends, and merge it (design D2). */
  const reloadTranscript = useCallback(
    async (sessionId: string) => {
      const token = readToken.current;
      try {
        const page = await reachLoaded(sessionId, await relay.request<HistoryPage>("transcript", { sessionId }));
        if (token !== readToken.current || chatRef.current.sessionId !== sessionId || chatRef.current.running) return;
        showHistory(sessionId, mergeNewest(historyOf(sessionId), page));
      } catch {
        /* the next turn reloads again */
      }
    },
    [relay, reachLoaded, showHistory, historyOf],
  );

  const startNewChat = useCallback(() => {
    readToken.current += 1;
    pendingNewChat.current = false;
    history.current = null;
    setChat(emptyChat());
    setNotices([]);
    setArtifact(null);
  }, []);

  /**
   * Follow a chat on the box and merge its newest rows into what the window shows (design D1). `openChat`
   * uses it, and so does a new connection to the relay, which follows no chat yet.
   */
  const followChat = useCallback(
    async (sessionId: string, token: number) => {
      try {
        const opened = await relay.request<OpenedChat>("open", { sessionId });
        if (token !== readToken.current) return;
        const state = (current: ChatState): Partial<ChatState> => ({
          running: opened.running,
          generation: opened.generation,
          ownerPrompts: syncOpenOwnerPrompts(current.ownerPrompts, opened.ownerPrompts),
        });
        // A request runs, and this window shows it live (a new connection in the middle of a request). The
        // window has more than the saved rows, and rows that Hermes saved in the middle of the request would
        // show a step twice. So the messages stay, and the read after the request brings the saved rows.
        const here = chatRef.current;
        if (opened.running && here.sessionId === sessionId && here.running && here.messages.length > 0) {
          setChat((current) => (current.sessionId === sessionId ? { ...current, ...state(current), loading: false, loadError: undefined } : current));
          return;
        }
        const page = await reachLoaded(sessionId, { rows: opened.rows ?? [], nextCursor: opened.nextCursor ?? null });
        if (token !== readToken.current) return;
        // When the request ended while the window was away, the saved rows have the whole answer.
        showHistory(sessionId, mergeNewest(historyOf(sessionId), page), state, opened.running);
      } catch {
        if (token !== readToken.current) return;
        // The messages that the window has stay on the screen. The owner can try again.
        setChat((current) => (current.sessionId === sessionId ? { ...current, loading: false, loadError: "This chat did not load." } : current));
      }
    },
    [relay, reachLoaded, showHistory, historyOf],
  );

  const openChat = useCallback(
    async (sessionId: string) => {
      if (sessionId === chatRef.current.sessionId && !chatRef.current.loadError) return;
      readToken.current += 1;
      setArtifact(null);
      if (sessionId !== chatRef.current.sessionId) {
        setNotices([]);
        // A chat that the owner opened before in this tab shows at once. Another past chat shows a loading
        // state, and never the screen of a new chat (design D3).
        // The tab heard no event of the chat while another chat was open, so a request that was live then
        // is not shown from the memory: the saved rows and the next events have it.
        const before = kept.current.get(sessionId);
        const shown = before ? withoutLiveTurn(before.chat.messages) : [];
        const restore = before && shown.length > 0;
        history.current = restore ? { sessionId, rows: before.history } : null;
        setChat(restore ? { ...before.chat, messages: shown, running: false, loadingOlder: false, loadError: undefined } : { ...emptyChat(sessionId), loading: true });
      } else {
        setChat((current) => ({ ...current, loadError: undefined, loading: current.messages.length === 0 }));
      }
      await followChat(sessionId, readToken.current);
    },
    [followChat],
  );

  const loadOlder = useCallback(async () => {
    const sessionId = chatRef.current.sessionId;
    const loaded = sessionId ? historyOf(sessionId) : null;
    if (olderBusy.current || !sessionId || !loaded?.olderCursor) return;
    olderBusy.current = true;
    setChat((current) => (current.sessionId === sessionId ? { ...current, loadingOlder: true } : current));
    try {
      const page = await relay.request<HistoryPage>("transcript", { sessionId, cursor: loaded.olderCursor });
      const now = historyOf(sessionId);
      // The loaded rows started again since (another chat, an edit, a reset): this page is not theirs.
      if (now && now.epoch === loaded.epoch) {
        showHistory(sessionId, prependOlder(now, page), (current) => ({ olderLoads: (current.olderLoads ?? 0) + 1 }), chatRef.current.running);
      }
    } catch {
      /* the next scroll toward the top tries again */
    } finally {
      olderBusy.current = false;
      setChat((current) => (current.sessionId === sessionId ? { ...current, loadingOlder: false } : current));
    }
  }, [relay, historyOf, showHistory]);

  const forgetChat = useCallback((sessionId: string) => kept.current.delete(sessionId), []);

  // Keep the open chat for the next time that the owner opens it in this tab.
  useEffect(() => {
    const sessionId = chat.sessionId;
    const rows = sessionId ? historyOf(sessionId) : null;
    if (sessionId && rows && !chat.loading) kept.current.set(sessionId, { chat, history: rows });
  }, [chat, historyOf]);

  /** The panel of a desktop app opens with the last chat of its file, unless the owner already wrote something. */
  const openLastChat = useCallback(async () => {
    if (!app || lookedForChat.current) return;
    lookedForChat.current = true;
    if (app.startsEmpty) return;
    try {
      const { sessionId } = await relay.request<{ sessionId: string | null }>("find", { app: { id: app.id, scope: app.scope } });
      if (sessionId && !chatRef.current.sessionId && chatRef.current.messages.length === 0) await openChat(sessionId);
    } catch {
      lookedForChat.current = false; // the next connection tries again
    }
  }, [app, relay, openChat]);

  const ensureSession = useCallback(async () => {
    const open = chatRef.current.sessionId;
    if (open) return open;
    const { sessionId } = await relay.request<{ sessionId: string }>("create");
    pendingNewChat.current = false;
    setChat((current) => (current.sessionId ? current : { ...current, sessionId }));
    return sessionId;
  }, [relay]);

  // ---- events of the relay ----

  useEffect(() => {
    // The owner reads that the connection dropped, also on a phone, where the header has no room for the
    // connection badge. The line goes away when the relay is ready again (change jchat-fast-open, D6).
    let wasReady = false;
    const offStatus = relay.onStatus((status) => {
      setRelayStatus(status);
      if (status === "ready") {
        wasReady = true;
        setBanner((current) => (current === CONNECTION_DROPPED ? "" : current));
      } else if (wasReady && status !== "connecting") {
        setBanner(CONNECTION_DROPPED);
      }
    });
    let listTimer: number | null = null;
    const offEvent = relay.onEvent((ev: RelayEvent & { action?: DesktopAction }) => {
      if (ev.event === "relay.ready") {
        listChanged.current?.();
        void openLastChat();
        // A new connection follows no chat yet. Follow the open chat again and merge what changed on the box.
        const sid = chatRef.current.sessionId;
        if (sid) void followChat(sid, readToken.current);
        return;
      }
      if (ev.event === "transcript.changed" && ev.sessionId) {
        void reloadTranscript(ev.sessionId);
        return;
      }
      if (ev.event === "sessions.changed") {
        if (listTimer) window.clearTimeout(listTimer);
        listTimer = window.setTimeout(() => listChanged.current?.(), 800);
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
        listChanged.current?.();
      }
    });
    relay.start();
    return () => {
      offStatus();
      offEvent();
      if (listTimer) window.clearTimeout(listTimer);
      relay.close();
    };
  }, [relay, openLastChat, reloadTranscript, followChat]);

  // ---- actions of the owner ----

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
    async (text: string, attachments: ChatAttachment[] = [], edit?: { rowId: number; fromId: string }) => {
      const uploadIds = attachments.map((file) => file.id);
      const state = chatRef.current;

      if (!edit) {
        const question = pendingClarify(state);
        if (question && text && attachments.length === 0) {
          await answerClarify(question, text);
          return;
        }
        const quickOpen = attachments.length === 0 ? matchQuickDesktopOpen(text) : null;
        if (quickOpen) {
          setChat((current) => ({
            ...current,
            messages: [
              ...current.messages,
              { id: localId("user"), role: "user", parts: [{ type: "text", text }], status: "done", createdAt: boxNow() },
              { id: localId("assistant"), role: "assistant", parts: [{ type: "text", text: `Opened ${quickOpen.target}.` }], status: "done" },
            ],
          }));
          void executeDesktopAction(quickOpen);
          return;
        }
      }

      // A read of the saved rows that is on its way is from before this message: drop its answer.
      readToken.current += 1;
      if (edit && state.sessionId && history.current?.sessionId === state.sessionId) {
        history.current = { sessionId: state.sessionId, rows: rowsBefore(history.current.rows, edit.rowId)! };
      }
      const userMessage: ChatMessage = { id: localId("user"), role: "user", parts: [{ type: "text", text }], status: "done", attachments, createdAt: boxNow() };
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
        const turn = {
          text,
          uploadIds,
          ...(app ? { app: { id: app.id, scope: app.scope, label: app.label, state: app.getState() } } : {}),
        };
        const result = edit
          ? await relay.request<{ sessionId: string }>("edit", { ...turn, sessionId: state.sessionId, rowId: edit.rowId })
          : await relay.request<{ sessionId: string }>("send", {
              ...turn,
              sessionId: state.sessionId ?? undefined,
              notices: told.map((n) => n.text),
              ...(onPhoneHomeScreen() ? { surface: "phone" } : {}),
            });
        if (state.sessionId) markNoticesTold(browserNoticeStorage(), state.sessionId, told.map((n) => n.id));
        pendingNewChat.current = false;
        setChat((current) => (current.sessionId ? current : { ...current, sessionId: result.sessionId }));
        listChanged.current?.();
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
    [relay, app, answerClarify, boxNow],
  );

  /** The files that the owner added in the composer, as chips of the new message. */
  const chipsOf = useCallback(
    (message: AppendMessage): ChatAttachment[] =>
      filesOf(message).map((file) => {
        const id = file.uploadId ?? file.id;
        return { id, name: file.name, mime: file.contentType ?? "", previewUrl: file.previewUrl, url: uploadFileUrl(apiBase, id), available: true };
      }),
    [apiBase],
  );

  const onNew = useCallback((message: AppendMessage) => sendTurn(textOf(message), chipsOf(message)), [sendTurn, chipsOf]);
  const sendText = useCallback((text: string) => sendTurn(text), [sendTurn]);

  const onEdit = useCallback(
    async (message: AppendMessage) => {
      const source = chatRef.current.messages.find((m) => m.id === message.sourceId);
      if (!source?.rowId) {
        setBanner("This message cannot be edited yet. Try again when the answer has finished.");
        return;
      }
      // The edit composer has no files, so the edit keeps the files of the message that are still on the box.
      const kept = (source.attachments ?? []).filter((file) => file.available !== false);
      const added = chipsOf(message).filter((file) => !kept.some((k) => k.id === file.id));
      await sendTurn(textOf(message), [...kept, ...added], { rowId: source.rowId, fromId: source.id });
    },
    [sendTurn, chipsOf],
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
          type: PREVIEW_IMAGE.test(file.type) ? "image" : file.type === "application/pdf" ? "document" : "file",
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
        const uploaded = await uploadFile(apiBase, attachment.file).catch((error: Error) => {
          setBanner(`${attachment.name} could not be added: ${error.message}`);
          throw error;
        });
        const previewUrl = PREVIEW_IMAGE.test(attachment.file.type) ? URL.createObjectURL(attachment.file) : undefined;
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
    [apiBase],
  );

  const messages = useMemo(() => placeNotices(chat.messages, notices), [chat.messages, notices]);

  const runtime = useExternalStoreRuntime<ChatMessage>({
    messages,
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
    const saved = timeOldNotices(storage, sessionId, boxNow());
    if (saved.length > 0) {
      setNotices((current) => {
        const known = new Set(current.map((m) => m.id));
        const restored: ChatMessage[] = saved
          .filter((n) => !known.has(n.id))
          .map(noticeMessage);
        return [...current, ...restored];
      });
    }
    // Realtime-goal results of this session, and the owner outbox items for jChat (change
    // owner-projects). The owner outbox is one list for the box, so the panel of a desktop app takes
    // only the items of its own chat and leaves the others for jChat (change jchat-settled-questions).
    const sources = [
      {
        list: `${apiRoot}/realtime-goals/surface-events?sessionKey=${encodeURIComponent(sessionKey)}`,
        consume: (id: string) => `${apiRoot}/realtime-goals/surface-events/${encodeURIComponent(id)}/consume`,
      },
      {
        list: `${apiRoot}/owner-projects/outbox/jchat`,
        consume: (id: string) => `${apiRoot}/owner-projects/outbox/jchat/${encodeURIComponent(id)}/seen`,
      },
    ];
    const pollSource = async (source: (typeof sources)[number]) => {
      try {
        const response = await fetch(source.list, { cache: "no-store" });
        if (!response.ok) return;
        const boxTime = Date.parse(response.headers.get("date") ?? "");
        if (!Number.isNaN(boxTime)) boxClockAhead.current = (boxTime - Date.now()) / 1000;
        const payload = (await response.json()) as {
          events?: Array<{ id?: string; text?: string; chat?: string; question?: boolean }>;
          openQuestions?: string[];
        };
        if (stopped) return;
        const open = payload.openQuestions;
        if (open) {
          dropSettledQuestions(storage, sessionId, open);
          setNotices((current) => (current.some((m) => m.question && !open.includes(m.id)) ? current.filter((m) => !m.question || open.includes(m.id)) : current));
        }
        for (const event of payload.events ?? []) {
          if (!event.id || !event.text || stopped) continue;
          // Only an outbox item names its chat.
          if (app && event.chat !== undefined && event.chat !== sessionId) continue;
          const id = event.id;
          const text = event.text;
          const question = event.question === true;
          const notice = { id, text, question, at: boxNow() };
          const kept = rememberNotice(storage, sessionId, notice);
          setNotices((current) => (current.some((m) => m.id === id) ? current : [...current, noticeMessage(notice)]));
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
  }, [apiRoot, app, chat.sessionId, boxNow]);

  return {
    relay,
    relayStatus,
    chat,
    setChat,
    boxNow,
    messages,
    runtime,
    artifact,
    setArtifact,
    banner,
    setBanner,
    startNewChat,
    openChat,
    reloadTranscript,
    loadOlder,
    forgetChat,
    ensureSession,
    sendText,
    answerClarify,
    answerOwnerPrompt,
  };
}
