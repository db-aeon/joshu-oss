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
import { deviceOfFrame, type JChatDevice } from "./devices.js";
import { isLegacyJChatRow, type JChatSessionIndex } from "./sessionIndex.js";
import { UploadLimitError, type JChatUploadStore } from "./uploads.js";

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
  /** The Joshu context of one turn (time, browser state, setup mention, jChat notes), one block each. */
  buildTurnContext(input: { sessionId: string; ownerText: string }): Promise<string[]>;
  onOwnerTurn?(input: { sessionId: string; text: string }): Promise<void> | void;
  /** The device of each owner message: `phone` when jChat runs in the phone home screen (change mobile-view, D9). */
  onOwnerDevice?(input: { sessionId: string; device: JChatDevice }): Promise<void> | void;
  onBoxTurn?(input: { sessionId: string; text: string }): Promise<void> | void;
  /**
   * jChat chats from before the gateway socket (`hermes-chat-*`, source `api_server`). The gateway
   * socket opens them but does not list them, so Joshu lists them from the Hermes SessionDB.
   */
  listLegacySessions?(): Promise<Array<{ id: string; title: string; lastActive: number; messageCount: number }>>;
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
    choices: [...prompt.choices],
    state: prompt.state,
    ...(prompt.choice ? { choice: prompt.choice } : {}),
    ...(prompt.endedBy ? { endedBy: prompt.endedBy } : {}),
    expiresInMs: Math.max(0, Date.parse(prompt.expiresAt) - now),
  };
}

const PROMPT_CHOICES: readonly OwnerPromptChoice[] = ["once", "session", "deny"];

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
  log?: (line: string) => void;
  /** Reconnect delays after the gateway socket drops (ms). */
  reconnectDelaysMs?: number[];
}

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
}

/**
 * Event types that never reach the browser. The approval events of Hermes stay here: the approval
 * transport `joshu` shows no Hermes prompt, and the card comes from the owner prompt store.
 */
const DROPPED_EVENT = /^(approval\.|platforms\.changed$|gateway\.ready$|secret\.|sudo\.|vault\.)/;

const LIST_PAGE = 200;
const LIST_MAX_PAGES = 25;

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
  private readonly onPromptChange = (prompt: OwnerPrompt): void => {
    const sessionId = this.promptSession(prompt);
    if (sessionId) this.push({ event: "prompt", sessionId, payload: jchatOwnerPrompt(prompt) });
  };

  constructor(private readonly browser: BrowserWire, private readonly deps: JChatRelayDeps) {
    deps.prompts?.on("change", this.onPromptChange);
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
        return this.transcript(this.sessionArg(frame));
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

  async list(): Promise<{ sessions: JChatListRow[] }> {
    // The sessions of every channel: the live ones that the gateway holds now (a new chat is only there
    // until Hermes stores it), then the stored ones a page of 200 at a time. jChat keeps only its own.
    const live = await this.requireGateway().request<{ sessions?: Array<Record<string, unknown>> }>("session.list", {
      scope: "live",
      limit: LIST_PAGE,
      picker: true,
      include_hidden: true,
    });
    const rows: Array<Record<string, unknown>> = [...(live.sessions ?? [])];
    const seen = new Set(rows.map((row) => String(row.session_id ?? row.id ?? "")));
    // Page only until every chat of the index is found: usually the first page, because the stored list
    // of every channel is newest first and most jChat chats are recent.
    const wanted = this.deps.index.ids();
    const missing = () => [...wanted].some((id) => !seen.has(id));
    let cursor: string | null = null;
    let complete = false;
    for (let page = 0; page < LIST_MAX_PAGES && missing(); page += 1) {
      const result: { sessions?: Array<Record<string, unknown>>; next_cursor?: string | null } =
        await this.requireGateway().request("session.list", {
          scope: "stored",
          limit: LIST_PAGE,
          picker: true,
          // Sessions that a socket client creates are hidden from other pickers until they have a title.
          include_hidden: true,
          ...(cursor ? { cursor } : {}),
        });
      for (const row of result.sessions ?? []) {
        const id = String(row.session_id ?? row.id ?? "");
        if (seen.has(id)) continue;
        seen.add(id);
        rows.push(row);
      }
      cursor = result.next_cursor ?? null;
      if (!cursor) {
        complete = true;
        break;
      }
    }
    const ids = this.deps.index.ids();
    if (complete) {
      this.deps.index.retain(new Set(rows.map((row) => String(row.session_id ?? row.id ?? ""))));
    }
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
      }))
      .sort((a, b) => (b.lastActiveAt ?? b.startedAt ?? 0) - (a.lastActiveAt ?? a.startedAt ?? 0));
    return { sessions };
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

  /** Resume (and so follow) a session; returns its transcript for display. */
  async open(sessionId: string): Promise<Record<string, unknown>> {
    const snapshot = await this.requireGateway().request<Record<string, unknown>>("session.resume", {
      session_id: sessionId,
    });
    this.remember(sessionId, snapshot);
    return {
      sessionId,
      messages: snapshot.display_messages ?? snapshot.messages ?? [],
      running: snapshot.running === true,
      generation: snapshot.execution_generation ?? 0,
      prompts: snapshot.prompts ?? [],
      ownerPrompts: await this.openOwnerPrompts(sessionId),
      todo: snapshot.todo_state ?? null,
    };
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

  private async create(): Promise<string> {
    const created = await this.requireGateway().request<Record<string, unknown>>("session.create", {
      source: "gui",
      request_id: crypto.randomUUID(),
      client: { name: "joshu-jchat" },
    });
    const sessionId = String(created.session_id ?? "");
    if (!sessionId) throw new Error("session.create returned no session id");
    this.deps.index.add(sessionId);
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
    if (!sessionId) {
      sessionId = await this.create();
    } else if (!this.sessions.has(sessionId)) {
      await this.fresh(sessionId);
    }
    const ownerText = text || "(The owner sent files with no text.)";
    const files = this.deps.uploads.prepareForMessage(uploadIds, sessionId);
    const context = await this.deps.hooks.buildTurnContext({ sessionId, ownerText: text });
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
    try {
      await this.deps.hooks.onOwnerDevice?.({ sessionId, device: deviceOfFrame(frame) });
    } catch (error) {
      // The device count is for the engagement audit only; it never stops a message.
      this.log(`device log failed: ${(error as Error).message}`);
    }
    const receipt = await this.requireGateway().request<Record<string, unknown>>("prompt.submit", params);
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

  async transcript(sessionId: string): Promise<Record<string, unknown>> {
    return this.requireGateway().request("session.transcript", { session_id: sessionId, order: "oldest", limit: 500 });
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
