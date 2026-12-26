/**
 * The jChat relay (change jchat-full-chat, D1, D2, D10, D11).
 *
 * One browser connection of jChat gets one connection to the Hermes gateway socket. The browser sends
 * a small set of operations, and the relay turns each into the gateway methods it needs. No other
 * gateway method is reachable from the browser: not the terminal, vault, config, plugin, or approval
 * methods (spec owner-web-chat, "Only the signed-in owner reaches the jChat relay").
 *
 * The relay also forwards the owner prompts of the sessions of the connection from the owner prompt
 * store as event `prompt`, and operation `prompt` resolves one of them by its id (change
 * owner-prompt-store, design.md, decision 8). The approval events of the gateway stay dropped: an
 * owner prompt is the only record of a request for an OK.
 */
import crypto from "node:crypto";
import type { GatewayEvent } from "@joshu/hermes-gateway-client";
import type { OwnerPrompt, OwnerPromptChoice, StoreResult } from "../ownerPrompts/types.js";
import { appStateOfFrame, type JChatAppFile, type JChatAppState } from "./appState.js";
import { deviceOfFrame, type JChatDevice } from "./devices.js";
import { isLegacyJChatRow, type JChatSessionIndex } from "./sessionIndex.js";
import { FILES_ONLY_TEXT, UploadLimitError, type JChatUploadStore } from "./uploads.js";

/** The gateway side, as the relay uses it. `GatewayConnection` implements it; tests pass a fake. */
export interface RelayGateway {
  request<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T>;
  close(): void;
}

export type ConnectGateway = (handlers: {
  onEvent: (event: GatewayEvent) => void;
  onClose: (error: Error) => void;
}) => Promise<RelayGateway>;

/** What the relay needs from the rest of Joshu. */
export interface JChatRelayHooks {
  /**
   * The Joshu context of one turn (time, browser state, setup mention, jChat notes), one block each.
   * `app` is set for a message from the panel of a desktop app.
   */
  buildTurnContext(input: { sessionId: string; ownerText: string; app: JChatAppState | null }): Promise<string[]>;
  onOwnerTurn?(input: { sessionId: string; text: string }): Promise<void> | void;
  /** Each message from the panel of a desktop app. */
  onAppMessage?(app: JChatAppState): void;
  /** The device of each owner message: `phone` when jChat runs in the phone home screen (change mobile-view, D9). */
  onOwnerDevice?(input: { sessionId: string; device: JChatDevice }): Promise<void> | void;
  onBoxTurn?(input: { sessionId: string; text: string }): Promise<void> | void;
  /**
   * jChat chats from before the gateway socket (`hermes-chat-*`, source `api_server`). The gateway
   * socket opens them but does not list them, so Joshu lists them from the Hermes SessionDB.
   */
  listLegacySessions?(): Promise<Array<{ id: string; title: string; lastActive: number; messageCount: number }>>;
  /**
   * The stored sessions of Hermes that can be jChat chats, each with `id`, `title`, `last_active`,
   * `started_at`, and `message_count` (change jchat-fast-open, D5). A failed read throws.
   */
  listStoredSessions?(): Promise<Array<Record<string, unknown>>>;
  /**
   * One stored session of Hermes by its id: its row, or null when Hermes answers that it has no such
   * session. A failed read throws. The list uses it for each chat of the index that the stored sessions
   * and the live feed of the gateway both left out, so jChat drops a chat from its index only when Hermes
   * no longer has it.
   */
  getStoredSession?(sessionId: string): Promise<Record<string, unknown> | null>;
  /**
   * The time of the newest message of one stored session of Hermes (epoch seconds), or null when it has
   * none. The single read of a session has no last activity, so the list dates a chat that it read with
   * `getStoredSession` by its newest message, as the gateway feeds do.
   */
  getNewestMessageAt?(sessionId: string): Promise<number | null>;
  /** Desktop actions that a `desktop_open` call queued for this session. */
  drainDesktopActions?(input: { sessionId: string; toolPayload?: Record<string, unknown> }): unknown[];
}

/** What the relay needs from the owner prompt store. `OwnerPromptStore` implements it; tests pass a fake. */
export interface RelayOwnerPrompts {
  on(event: "change", listener: (prompt: OwnerPrompt) => void): unknown;
  off(event: "change", listener: (prompt: OwnerPrompt) => void): unknown;
  get(id: number): Promise<OwnerPrompt | null>;
  list(filter: (prompt: OwnerPrompt) => boolean): Promise<OwnerPrompt[]>;
  resolve(id: number, choice: OwnerPromptChoice, by: "card"): Promise<StoreResult>;
}

/** An owner prompt as the jChat card shows it. No origin and no token hash reach the browser. */
export type JChatOwnerPrompt = {
  id: number;
  step: string;
  /** The files that the step names, and what the step does to them (change plain-approvals, decision 3). */
  detail?: string;
  effect?: OwnerPrompt["effect"];
  choices: OwnerPromptChoice[];
  state: OwnerPrompt["state"];
  choice?: OwnerPromptChoice;
  endedBy?: OwnerPrompt["endedBy"];
  /** Milliseconds to the expiry when the relay sent it, so a wrong clock in the browser does not matter. */
  expiresInMs: number;
};

export function jchatOwnerPrompt(prompt: OwnerPrompt, now = Date.now()): JChatOwnerPrompt {
  return {
    id: prompt.id,
    step: prompt.step,
    ...(prompt.detail ? { detail: prompt.detail } : {}),
    ...(prompt.effect ? { effect: prompt.effect } : {}),
    choices: [...prompt.choices],
    state: prompt.state,
    ...(prompt.choice ? { choice: prompt.choice } : {}),
    ...(prompt.endedBy ? { endedBy: prompt.endedBy } : {}),
    expiresInMs: Math.max(0, Date.parse(prompt.expiresAt) - now),
  };
}

const PROMPT_CHOICES: readonly OwnerPromptChoice[] = ["once", "deny"];

export interface BrowserWire {
  send(text: string): void;
  close(): void;
}

export interface JChatRelayDeps {
  connectGateway: ConnectGateway;
  index: JChatSessionIndex;
  uploads: JChatUploadStore;
  hooks: JChatRelayHooks;
  /** The owner prompt store. Without it, jChat shows no owner prompt. */
  prompts?: RelayOwnerPrompts;
  /** Whether the socket has the desktop session of the owner. Without it, no click on a card counts. */
  ownerSignedIn?: () => Promise<boolean>;
  log?: (line: string) => void;
  /** Reconnect delays after the gateway socket drops (ms). */
  reconnectDelaysMs?: number[];
  /** The time between two keep-alive messages to the window (ms). */
  pingMs?: number;
}

/**
 * The relay sends `relay.ping` to the window this often (change jchat-fast-open, D6). The window cannot
 * see a WebSocket protocol ping, so it needs a message to tell a slow answer from a dead connection. It
 * takes the connection as dead after three missed messages.
 */
export const RELAY_PING_MS = 15_000;

interface SessionState {
  generation: number;
  revision: number;
  lastSeq: number;
  replayEpoch?: string;
}

export interface JChatListRow {
  id: string;
  title: string;
  startedAt: number | null;
  lastActiveAt: number | null;
  messageCount: number;
  running: boolean;
  legacy: boolean;
  /** The file of a chat in the panel of a desktop app. */
  file?: string;
}

/**
 * Event types that never reach the browser. The approval events of Hermes stay here: the approval
 * transport `joshu` shows no Hermes prompt, and the card comes from the owner prompt store.
 */
const DROPPED_EVENT = /^(approval\.|platforms\.changed$|gateway\.ready$|secret\.|sudo\.|vault\.)/;

/** The saved rows of one page of a chat (change jchat-fast-open, D2). */
export const HISTORY_PAGE_ROWS = 60;
const HISTORY_CURSOR_MAX_CHARS = 1024;

const LIST_PAGE = 200;
/** At most this many chats of the index that the session list left out are read one by one in a list. */
const LIST_SESSION_READS_MAX = 20;

export class JChatRelayError extends Error {}

/**
 * Results of earlier requests that the companion finished in the background and that the owner saw in
 * this chat (goal notices). Hermes does not save them in the session, so the window passes each one once
 * with the next message, and the relay names them in api_text. At most 5, each cut to 4000 characters.
 */
export function goalNoticeBlock(raw: unknown): string {
  if (!Array.isArray(raw)) return "";
  const notices = raw
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .slice(-5)
    .map((item) => item.trim().slice(0, 4000));
  if (notices.length === 0) return "";
  return [
    "[Joshu: results of earlier requests that you finished in the background and that the owner saw in this chat since the last message]",
    ...notices.map((text) => `- ${text.replace(/\n+/g, " ")}`),
  ].join("\n");
}

export class JChatBrowserSession {
  private gateway: RelayGateway | null = null;
  private readonly sessions = new Map<string, SessionState>();
  private closed = false;
  private reconnectAttempt = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private readonly pingTimer: NodeJS.Timeout;
  private readonly onPromptChange = (prompt: OwnerPrompt): void => {
    const sessionId = this.promptSession(prompt);
    if (sessionId) this.push({ event: "prompt", sessionId, payload: jchatOwnerPrompt(prompt) });
  };

  constructor(private readonly browser: BrowserWire, private readonly deps: JChatRelayDeps) {
    deps.prompts?.on("change", this.onPromptChange);
    this.pingTimer = setInterval(() => this.push({ event: "relay.ping" }), deps.pingMs ?? RELAY_PING_MS);
    this.pingTimer.unref?.();
  }

  async start(): Promise<void> {
    await this.connect();
    this.push({ event: "relay.ready" });
  }

  private async connect(): Promise<void> {
    this.gateway = await this.deps.connectGateway({
      onEvent: (event) => this.onGatewayEvent(event),
      onClose: (error) => this.onGatewayClose(error),
    });
  }

  private log(line: string): void {
    this.deps.log?.(`[jchat-relay] ${line}`);
  }

  private push(message: Record<string, unknown>): void {
    if (this.closed) return;
    try {
      this.browser.send(JSON.stringify(message));
    } catch {
      /* browser gone; close() follows */
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.deps.prompts?.off("change", this.onPromptChange);
    clearInterval(this.pingTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.gateway?.close();
    this.gateway = null;
  }

  // ---- browser operations ----

  /** Handle one text frame from the browser: `{id, op, ...}`. Every request gets one reply. */
  async handleBrowserFrame(text: string): Promise<void> {
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }
    const id = frame.id;
    const op = typeof frame.op === "string" ? frame.op : "";
    try {
      const result = await this.dispatch(op, frame);
      this.push({ id, ok: true, result });
    } catch (error) {
      const message = error instanceof JChatRelayError || error instanceof UploadLimitError
        ? error.message
        : error instanceof Error
          ? error.message
          : String(error);
      if (!(error instanceof JChatRelayError) && !(error instanceof UploadLimitError)) {
        this.log(`${op} failed: ${message}`);
      }
      this.push({ id, ok: false, error: message });
    }
  }

  private dispatch(op: string, frame: Record<string, unknown>): Promise<unknown> {
    switch (op) {
      case "list":
        return this.list();
      case "create":
        return this.create().then((sessionId) => ({ sessionId }));
      case "find":
        return this.find(frame);
      case "open":
        return this.open(this.sessionArg(frame));
      case "send":
        return this.send(frame);
      case "stop":
        return this.stop(this.sessionArg(frame));
      case "edit":
        return this.edit(frame);
      case "clarify":
        return this.clarify(frame);
      case "rename":
        return this.rename(this.sessionArg(frame), String(frame.title ?? ""));
      case "delete":
        return this.remove(this.sessionArg(frame));
      case "transcript":
        return this.transcript(this.sessionArg(frame), frame.cursor);
      case "prompt":
        return this.answerPrompt(frame);
      default:
        return Promise.reject(new JChatRelayError(`unknown operation: ${op || "(none)"}`));
    }
  }

  private requireGateway(): RelayGateway {
    if (!this.gateway) throw new JChatRelayError("Your companion is restarting. Try again in a moment.");
    return this.gateway;
  }

  /** A session id from the browser: only jChat sessions pass (D4). */
  private sessionArg(frame: Record<string, unknown>): string {
    const sessionId = typeof frame.sessionId === "string" ? frame.sessionId : "";
    if (!sessionId || !this.deps.index.isJChatSession(sessionId)) {
      throw new JChatRelayError("This chat is not a jChat chat.");
    }
    return sessionId;
  }

  /**
   * The chat list (change jchat-fast-open, D5). The stored sessions of Hermes come from one read that
   * has the last activity of each chat and does not depend on the state of the gateway. The live feed
   * of the gateway adds a chat that Hermes has not stored or listed yet (a new chat has no title), and
   * says which chats run. The index of jChat sessions says which sessions are jChat chats. A read that
   * fails takes no chat out of the list.
   */
  async list(): Promise<{ sessions: JChatListRow[] }> {
    const started = Date.now();
    const wanted = this.deps.index.ids();
    const byId = new Map<string, Record<string, unknown>>();
    let failed = 0;
    try {
      for (const stored of (await this.deps.hooks.listStoredSessions?.()) ?? []) {
        const id = String(stored.id ?? stored.session_id ?? "");
        if (!wanted.has(id) || byId.has(id)) continue;
        byId.set(id, {
          session_id: id,
          title: stored.title ?? "",
          started_at: stored.started_at,
          last_active_at: stored.last_active ?? stored.last_active_at,
          message_count: stored.message_count,
        });
      }
    } catch (error) {
      failed += 1;
      this.log(`stored chat list failed: ${(error as Error).message}`);
    }
    try {
      const live = await this.requireGateway().request<{ sessions?: Array<Record<string, unknown>> }>("session.list", {
        scope: "live",
        limit: LIST_PAGE,
        picker: true,
        // A session that a socket client creates is hidden from other pickers until it has a title.
        include_hidden: true,
      });
      for (const row of live.sessions ?? []) {
        const id = String(row.session_id ?? row.id ?? "");
        if (!wanted.has(id)) continue;
        const stored = byId.get(id);
        if (!stored) {
          byId.set(id, row);
          continue;
        }
        // The stored row and the live row are the same chat. The live row is newer.
        const times = [stored.last_active_at, row.last_active_at].filter((at): at is number => typeof at === "number");
        byId.set(id, {
          ...stored,
          title: String(row.title ?? "") || stored.title,
          last_active_at: times.length > 0 ? Math.max(...times) : undefined,
          message_count: typeof row.message_count === "number" ? row.message_count : stored.message_count,
          running: row.running === true,
        });
      }
    } catch (error) {
      failed += 1;
      this.log(`live chat list failed: ${(error as Error).message}`);
    }
    // With neither read, the list would show only what the reads by id can find. Say that the list did
    // not load, so the window keeps the list that it shows.
    if (failed === 2) throw new JChatRelayError("The chat list did not load.");
    const rows = [...byId.values()];
    const seen = new Set(byId.keys());
    // A chat of the index can be in neither read: a chat with no title that the gateway no longer holds,
    // an archived chat, or a chat after a failed read. So read each missing chat by its id: a chat that
    // Hermes still has goes in the list, and only a chat that Hermes no longer has leaves the index. A
    // failed read keeps the chat.
    const gone = new Set<string>();
    const unlisted = [...wanted].filter((id) => !seen.has(id)).slice(0, LIST_SESSION_READS_MAX);
    for (const id of unlisted) {
      if (!this.deps.hooks.getStoredSession) break;
      try {
        const stored = await this.deps.hooks.getStoredSession(id);
        if (stored === null) {
          gone.add(id);
          continue;
        }
        seen.add(id);
        const endedAt = typeof stored.ended_at === "number" ? stored.ended_at : null;
        const startedAt = typeof stored.started_at === "number" ? stored.started_at : null;
        // The gateway feeds date a chat by its newest message. Date this row the same way, so a chat keeps
        // its place in the list when it moves between the feeds and this read. A chat that is still open
        // has no end time, and its start time can be days before the last message.
        const lastActive = typeof stored.last_active === "number" ? stored.last_active : await this.newestMessageAt(id);
        rows.push({
          session_id: id,
          title: stored.title ?? "",
          started_at: startedAt,
          last_active_at: lastActive ?? endedAt ?? startedAt,
          message_count: stored.message_count,
        });
      } catch (error) {
        this.log(`chat read failed: ${(error as Error).message}`);
      }
    }
    this.deps.index.forgetGone(gone);
    const ids = this.deps.index.ids();
    const legacyRows = await Promise.resolve(this.deps.hooks.listLegacySessions?.()).catch((error: Error) => {
      this.log(`legacy chat list failed: ${error.message}`);
      return [];
    });
    for (const legacy of legacyRows ?? []) {
      if (seen.has(legacy.id)) continue;
      seen.add(legacy.id);
      rows.push({
        session_id: legacy.id,
        source: "api_server",
        title: legacy.title,
        last_active_at: legacy.lastActive,
        message_count: legacy.messageCount,
      });
    }
    const sessions = rows
      .filter((row) => {
        const id = String(row.session_id ?? row.id ?? "");
        return ids.has(id) || isLegacyJChatRow(row as { session_id?: string; source?: string | null });
      })
      .map((row) => ({
        id: String(row.session_id ?? row.id),
        title: String(row.title ?? ""),
        startedAt: typeof row.started_at === "number" ? row.started_at : null,
        lastActiveAt: typeof row.last_active_at === "number" ? row.last_active_at : null,
        messageCount: typeof row.message_count === "number" ? row.message_count : 0,
        running: row.running === true,
        legacy: !ids.has(String(row.session_id ?? row.id)),
        file: this.deps.index.appFile(String(row.session_id ?? row.id))?.label || undefined,
      }))
      .sort((a, b) => (b.lastActiveAt ?? b.startedAt ?? 0) - (a.lastActiveAt ?? a.startedAt ?? 0));
    this.logRead("list", started, sessions.length, sessions);
    return { sessions };
  }

  /** The newest message of a chat, or null when there is no hook or the read fails. */
  private async newestMessageAt(sessionId: string): Promise<number | null> {
    if (!this.deps.hooks.getNewestMessageAt) return null;
    try {
      const at = await this.deps.hooks.getNewestMessageAt(sessionId);
      return typeof at === "number" && Number.isFinite(at) ? at : null;
    } catch (error) {
      this.log(`chat newest message read failed: ${(error as Error).message}`);
      return null;
    }
  }

  private remember(sessionId: string, snapshot: Record<string, unknown>): SessionState {
    const state = this.sessions.get(sessionId) ?? { generation: 0, revision: 0, lastSeq: 0 };
    if (typeof snapshot.execution_generation === "number") state.generation = snapshot.execution_generation;
    if (typeof snapshot.revision === "number") state.revision = snapshot.revision;
    if (typeof snapshot.last_sequence === "number") state.lastSeq = snapshot.last_sequence;
    if (typeof snapshot.replay_epoch === "string") state.replayEpoch = snapshot.replay_epoch;
    this.sessions.set(sessionId, state);
    return state;
  }

  /**
   * Open a past chat (change jchat-fast-open, D1): follow the session with a resume that returns no
   * messages, and read the newest page of its saved rows. The two calls run together. A resume with the
   * messages would send every image and every tool result of the chat.
   */
  async open(sessionId: string): Promise<Record<string, unknown>> {
    const started = Date.now();
    const gateway = this.requireGateway();
    const resume = gateway.request<Record<string, unknown>>("session.resume", { session_id: sessionId, omit_messages: true });
    // The page reads without the resume. If it fails next to a resume that works, read it once more.
    const newest = this.page(sessionId, null).catch(async (error: Error) => {
      await resume.catch(() => undefined);
      this.log(`open: page read failed, reading again: ${error.message}`);
      return this.page(sessionId, null);
    });
    const [snapshot, page] = await Promise.all([resume, newest]);
    this.remember(sessionId, snapshot);
    const result = {
      sessionId,
      running: snapshot.running === true,
      generation: snapshot.execution_generation ?? 0,
      prompts: snapshot.prompts ?? [],
      ownerPrompts: await this.openOwnerPrompts(sessionId),
      todo: snapshot.todo_state ?? null,
      ...page,
    };
    this.logRead("open", started, page.rows.length, result);
    return result;
  }

  /** One log line for a read, with no text of a chat (change jchat-fast-open, D7). */
  private logRead(op: string, started: number, rows: number, answer: unknown): void {
    if (!this.deps.log) return;
    this.log(`${op}: ${Date.now() - started} ms, ${rows} rows, ${Buffer.byteLength(JSON.stringify(answer))} bytes`);
  }

  // ---- owner prompts (change owner-prompt-store, design.md, decision 8) ----

  /** The session of an owner prompt when it is a card of a session of this connection, else "". */
  private promptSession(prompt: OwnerPrompt): string {
    const sessionId = prompt.origin.sessionId ?? "";
    if (prompt.route !== "card" || !sessionId) return "";
    return this.sessions.has(sessionId) && this.deps.index.isJChatSession(sessionId) ? sessionId : "";
  }

  /** The open owner prompts of a session, for the cards when the owner opens the chat again. */
  private async openOwnerPrompts(sessionId: string): Promise<JChatOwnerPrompt[]> {
    if (!this.deps.prompts) return [];
    try {
      const now = Date.now();
      const open = await this.deps.prompts.list((p) => p.state === "open" && p.route === "card" && p.origin.sessionId === sessionId);
      return open.map((p) => jchatOwnerPrompt(p, now));
    } catch (error) {
      this.log(`owner prompt list failed: ${(error as Error).message}`);
      return [];
    }
  }

  /** A click on a card: resolve the owner prompt by its id, only for a session of this connection. */
  async answerPrompt(frame: Record<string, unknown>): Promise<{ prompt: JChatOwnerPrompt }> {
    const id = Number(frame.promptId);
    const choice = frame.choice as OwnerPromptChoice;
    if (!this.deps.prompts || !Number.isInteger(id) || id <= 0) throw new JChatRelayError("This request is not in this chat.");
    if (!PROMPT_CHOICES.includes(choice)) throw new JChatRelayError("Pick one of the buttons.");
    const prompt = await this.deps.prompts.get(id);
    if (!prompt || !this.promptSession(prompt)) throw new JChatRelayError("This request is not in this chat.");
    // The socket also takes localhost clients, and a shell command of the companion must not answer for the owner.
    if (!(await this.deps.ownerSignedIn?.())) throw new JChatRelayError("Sign in to your desktop again to answer this.");
    const result = await this.deps.prompts.resolve(id, choice, "card");
    if (result.ok) return { prompt: jchatOwnerPrompt(result.prompt) };
    if (result.reason === "ended" && result.prompt) return { prompt: jchatOwnerPrompt(result.prompt) };
    throw new JChatRelayError(result.reason === "choice_not_allowed" ? "This request does not offer that choice." : "This request is not in this chat.");
  }

  private async fresh(sessionId: string): Promise<SessionState> {
    const snapshot = await this.requireGateway().request<Record<string, unknown>>("session.resume", {
      session_id: sessionId,
      omit_messages: true,
    });
    return this.remember(sessionId, snapshot);
  }

  /** The last chat of a file in the panel of a desktop app. */
  private async find(frame: Record<string, unknown>): Promise<{ sessionId: string | null }> {
    const app = appStateOfFrame(frame);
    if (!app || !this.deps.index.lastOfFile(app.id, app.scope)) return { sessionId: null };
    await this.list(); // takes the chats that Hermes deleted out of the index
    return { sessionId: this.deps.index.lastOfFile(app.id, app.scope) };
  }

  private async create(app?: JChatAppFile): Promise<string> {
    const created = await this.requireGateway().request<Record<string, unknown>>("session.create", {
      source: "gui",
      request_id: crypto.randomUUID(),
      client: { name: "joshu-jchat" },
    });
    const sessionId = String(created.session_id ?? "");
    if (!sessionId) throw new Error("session.create returned no session id");
    this.deps.index.add(sessionId, app);
    this.remember(sessionId, created);
    // Before any event of the session, so a new chat in the browser adopts its id first.
    this.push({ event: "session.created", sessionId });
    return sessionId;
  }

  async send(frame: Record<string, unknown>): Promise<{ sessionId: string; admissionId: string | null }> {
    const text = typeof frame.text === "string" ? frame.text.trim() : "";
    const uploadIds = Array.isArray(frame.uploadIds) ? frame.uploadIds.map(String) : [];
    if (!text && uploadIds.length === 0) throw new JChatRelayError("Type a message or add a file.");
    let sessionId = typeof frame.sessionId === "string" && frame.sessionId ? this.sessionArg(frame) : "";
    const app = appStateOfFrame(frame);
    if (!sessionId) {
      sessionId = await this.create(app ?? undefined);
    } else if (!this.sessions.has(sessionId)) {
      await this.fresh(sessionId);
    }
    const ownerText = text || FILES_ONLY_TEXT;
    const files = this.deps.uploads.prepareForMessage(uploadIds, sessionId);
    const context = await this.deps.hooks.buildTurnContext({ sessionId, ownerText: text, app });
    const noticeBlock = goalNoticeBlock(frame.notices);
    const apiBlocks = [
      ...context.filter((block) => block.trim()),
      ...(noticeBlock ? [noticeBlock] : []),
      ...(files.modelLines.length ? [files.modelLines.join("\n")] : []),
    ];
    const params: Record<string, unknown> = {
      session_id: sessionId,
      text: ownerText,
      input_id: typeof frame.clientId === "string" && frame.clientId ? frame.clientId : crypto.randomUUID(),
    };
    if (apiBlocks.length > 0) params.api_text = `${apiBlocks.join("\n\n")}\n\n${ownerText}`;
    if (text) await this.deps.hooks.onOwnerTurn?.({ sessionId, text });
    if (app) this.deps.hooks.onAppMessage?.(app);
    try {
      await this.deps.hooks.onOwnerDevice?.({ sessionId, device: deviceOfFrame(frame) });
    } catch (error) {
      // The device count is for the engagement audit only; it never stops a message.
      this.log(`device log failed: ${(error as Error).message}`);
    }
    const submittedAt = new Date();
    const receipt = await this.requireGateway().request<Record<string, unknown>>("prompt.submit", params);
    if (files.uploads.length > 0) {
      // The owner row that Hermes wrote for this message, so the files show on it after a reload
      // (change jchat-history-attachments, D2). A queued message has no row id yet.
      const rowId = typeof receipt.user_row_id === "number" ? receipt.user_row_id : null;
      this.deps.uploads.markSent(files.uploads, submittedAt, rowId);
    }
    return { sessionId, admissionId: typeof receipt.admission_id === "string" ? receipt.admission_id : null };
  }

  async stop(sessionId: string): Promise<{ stopped: boolean }> {
    let state = this.sessions.get(sessionId) ?? (await this.fresh(sessionId));
    try {
      await this.requireGateway().request("session.interrupt", { session_id: sessionId, execution_generation: state.generation });
    } catch (error) {
      if (!/stale|generation/i.test(String((error as Error).message))) throw error;
      state = await this.fresh(sessionId);
      await this.requireGateway().request("session.interrupt", { session_id: sessionId, execution_generation: state.generation });
    }
    return { stopped: true };
  }

  /** Edit: rewind the session to the edited owner row, then send the new text (D9). */
  async edit(frame: Record<string, unknown>): Promise<{ sessionId: string; admissionId: string | null }> {
    const sessionId = this.sessionArg(frame);
    const rowId = Number(frame.rowId);
    if (!Number.isInteger(rowId) || rowId <= 0) throw new JChatRelayError("This message cannot be edited.");
    const state = await this.fresh(sessionId);
    const result = await this.requireGateway().request<Record<string, unknown>>("session.mutate", {
      session_id: sessionId,
      request_id: crypto.randomUUID(),
      expected_revision: state.revision,
      expected_generation: state.generation,
      operation: "rewind",
      payload: { target_message_id: rowId },
    });
    this.remember(sessionId, result);
    return this.send({ ...frame, sessionId });
  }

  async clarify(frame: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = this.sessionArg(frame);
    const answer = typeof frame.answer === "string" ? frame.answer : "";
    if (!answer.trim()) throw new JChatRelayError("Pick an answer or type one.");
    return this.requireGateway().request("clarify.respond", {
      session_id: sessionId,
      execution_generation: Number(frame.generation),
      prompt_id: String(frame.promptId ?? ""),
      answer,
    });
  }

  async rename(sessionId: string, title: string): Promise<{ title: string }> {
    const clean = title.replace(/\s+/g, " ").trim().slice(0, 120);
    if (!clean) throw new JChatRelayError("Type a name for the chat.");
    const state = await this.fresh(sessionId);
    await this.requireGateway().request("session.mutate", {
      session_id: sessionId,
      request_id: crypto.randomUUID(),
      expected_revision: state.revision,
      operation: "rename",
      payload: { title: clean },
    });
    return { title: clean };
  }

  async remove(sessionId: string): Promise<{ deleted: boolean }> {
    const state = await this.fresh(sessionId);
    await this.requireGateway().request("session.mutate", {
      session_id: sessionId,
      request_id: crypto.randomUUID(),
      expected_revision: state.revision,
      expected_generation: state.generation,
      operation: "delete",
      payload: {},
    });
    this.sessions.delete(sessionId);
    this.deps.index.remove(sessionId);
    this.deps.uploads.removeSession(sessionId);
    return { deleted: true };
  }

  /**
   * One page of the saved rows of a chat, the rows oldest first (change jchat-fast-open, D2). With no
   * cursor it is the newest page. `nextCursor` reads the next older page, and it is null when the page
   * has the first row of the chat. `reset` is true when Hermes did not take the cursor (it compacted or
   * rewound the session) and answered with the newest page.
   */
  async transcript(sessionId: string, cursor: unknown = null): Promise<Record<string, unknown>> {
    if (cursor !== null && cursor !== undefined && (typeof cursor !== "string" || !cursor || cursor.length > HISTORY_CURSOR_MAX_CHARS)) {
      throw new JChatRelayError("The older messages of this chat cannot be read.");
    }
    const started = Date.now();
    const page = await this.page(sessionId, (cursor as string | null | undefined) ?? null);
    this.logRead("transcript", started, page.rows.length, page);
    return page;
  }

  /**
   * Hermes keeps only the words of the owner, so the relay puts the files of each owner message back on
   * its row (change jchat-history-attachments, D1).
   */
  private async page(
    sessionId: string,
    cursor: string | null,
  ): Promise<{ rows: Array<Record<string, unknown>>; nextCursor: string | null; reset: boolean }> {
    const result = await this.requireGateway().request<Record<string, unknown>>("session.transcript", {
      session_id: sessionId,
      order: "latest",
      limit: HISTORY_PAGE_ROWS,
      ...(cursor ? { cursor } : {}),
    });
    let rows = Array.isArray(result.rows) ? (result.rows as Array<Record<string, unknown>>) : [];
    const nextCursor = typeof result.next_cursor === "string" && result.next_cursor ? result.next_cursor : null;
    try {
      rows = this.deps.uploads.attachToRows(sessionId, rows, nextCursor === null);
    } catch (error) {
      this.log(`files of the transcript failed: ${(error as Error).message}`);
    }
    // The first page of a read has `reset` too. It tells the window something only for a read with a cursor.
    return { rows, nextCursor, reset: cursor !== null && result.reset === true };
  }

  // ---- gateway events ----

  private onGatewayEvent(event: GatewayEvent): void {
    const type = String(event.type);
    if (type === "sessions.changed") {
      this.push({ event: "sessions.changed" });
      return;
    }
    if (DROPPED_EVENT.test(type)) return;
    const sessionId = typeof event.session_id === "string" ? event.session_id : "";
    if (!sessionId || !this.sessions.has(sessionId)) return;
    const state = this.sessions.get(sessionId)!;
    const params = event as unknown as Record<string, unknown>;
    if (typeof params.execution_generation === "number") state.generation = params.execution_generation;
    if (typeof params.seq === "number" && params.seq > state.lastSeq) state.lastSeq = params.seq;
    if (typeof params.replay_epoch === "string") state.replayEpoch = params.replay_epoch;
    const payload = (event.payload ?? {}) as Record<string, unknown>;
    if (type === "session.info" || type === "session.updated") {
      if (typeof payload.revision === "number") state.revision = payload.revision;
      if (typeof payload.execution_generation === "number") state.generation = payload.execution_generation;
    }
    this.push({
      event: type,
      sessionId,
      payload,
      generation: params.execution_generation ?? null,
      seq: params.seq ?? null,
      replayed: event.replayed === true,
    });
    if (type === "tool.complete" && String(payload.name ?? payload.tool_name ?? "").replace(/^.*\./, "") === "desktop_open") {
      this.pushDesktopActions(sessionId, payload);
    }
    if (type === "message.complete") {
      this.pushDesktopActions(sessionId);
      const finalText = typeof payload.text === "string" ? payload.text.trim() : "";
      if (finalText) {
        Promise.resolve(this.deps.hooks.onBoxTurn?.({ sessionId, text: finalText })).catch((error) =>
          this.log(`box turn record failed: ${(error as Error).message}`),
        );
      }
    }
  }

  private pushDesktopActions(sessionId: string, toolPayload?: Record<string, unknown>): void {
    const actions = this.deps.hooks.drainDesktopActions?.({ sessionId, toolPayload }) ?? [];
    for (const action of actions) this.push({ event: "desktop_action", sessionId, action });
  }

  private onGatewayClose(error: Error): void {
    this.gateway = null;
    if (this.closed) return;
    this.log(`gateway socket closed: ${error.message}`);
    this.push({ event: "relay.reconnecting" });
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    const delays = this.deps.reconnectDelaysMs ?? [1_000, 2_000, 5_000, 10_000, 30_000];
    const delay = delays[Math.min(this.reconnectAttempt, delays.length - 1)];
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.reconnect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  /** After a reconnect: follow each session again and replay the events missed meanwhile (D3). */
  private async reconnect(): Promise<void> {
    if (this.closed) return;
    try {
      await this.connect();
    } catch (error) {
      this.log(`gateway reconnect failed: ${(error as Error).message}`);
      this.scheduleReconnect();
      return;
    }
    this.reconnectAttempt = 0;
    for (const [sessionId, before] of [...this.sessions.entries()]) {
      const lastSeq = before.lastSeq;
      const epoch = before.replayEpoch;
      try {
        const gateway = this.requireGateway();
        const snapshot = await gateway.request<Record<string, unknown>>("session.resume", { session_id: sessionId, omit_messages: true });
        this.remember(sessionId, snapshot);
        const missed = await gateway.request<{ events?: Array<Record<string, unknown>> }>("session.events.since", {
          session_id: sessionId,
          last_sequence: lastSeq,
          ...(epoch ? { replay_epoch: epoch } : {}),
        });
        for (const replay of missed.events ?? []) {
          const inner = (replay.event ?? replay) as GatewayEvent;
          this.onGatewayEvent({ ...inner, replayed: true } as GatewayEvent);
        }
      } catch (error) {
        this.log(`resume after reconnect failed for ${sessionId}: ${(error as Error).message}`);
        this.push({ event: "transcript.changed", sessionId });
      }
    }
    this.push({ event: "relay.ready" });
  }
}
