/**
 * The browser side of the jChat relay socket (`/joshu/api/jchat/ws`, change jchat-full-chat).
 * Each request `{id, op, ...}` gets one reply `{id, ok, result | error}`; other frames are events.
 * The client reconnects with a growing delay when the socket closes.
 *
 * The relay sends `relay.ping` every 15 seconds (change jchat-fast-open, D6). A request waits as long as
 * the connection is alive, with no time limit of its own: a step of the companion can take minutes. After
 * 45 seconds with no message from the relay, the client takes the connection as dead, fails the waiting
 * requests with a connection error, and connects again.
 */
import type { RelayEvent } from "./chatStore";

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void };

export type RelayStatus = "connecting" | "ready" | "reconnecting" | "unavailable";

/** With no message from the relay for this long, the connection is dead: three missed keep-alive messages. */
export const RELAY_SILENCE_MS = 45_000;
/** How often the client looks at the time of the last message. */
const SILENCE_CHECK_MS = 5_000;
/** After the tab comes back into view, the relay has this long to send a message before the client judges the silence. */
const BACK_IN_VIEW_MS = 20_000;

/** What the owner reads when the connection dropped. `useJChat` shows it over the chat until the relay is ready again. */
export const CONNECTION_DROPPED = "The connection to your box dropped. Connecting again.";

export class RelayClient {
  private ws: WebSocket | null = null;
  private nextId = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Set<(ev: RelayEvent) => void>();
  private readonly statusListeners = new Set<(status: RelayStatus) => void>();
  private attempt = 0;
  private closed = false;
  private readyWaiters: Array<() => void> = [];
  /** The time of the last message from the relay, or of the moment that the socket opened. */
  private lastHeard = 0;
  /** The time that the tab came into view. A browser slows the timers of a hidden tab, so the silence is judged only in view. */
  private inViewSince = 0;
  private silenceTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private readonly onVisibility = (): void => {
    if (typeof document !== "undefined" && document.visibilityState === "visible") {
      this.inViewSince = Date.now();
      this.checkSilence();
    }
  };
  status: RelayStatus = "connecting";

  constructor(private readonly url: string) {}

  static forApiBase(apiBase: string): RelayClient {
    const loc = window.location;
    const proto = loc.protocol === "https:" ? "wss:" : "ws:";
    const root = apiBase.replace(/\/hermes-chat\/?$/, "");
    return new RelayClient(`${proto}//${loc.host}${root}/jchat/ws`);
  }

  /** Open the socket. Safe to call again after close(), as React StrictMode does with effects. */
  start(): void {
    this.closed = false;
    if (this.silenceTimer === null) {
      this.silenceTimer = window.setInterval(() => this.checkSilence(), SILENCE_CHECK_MS);
      if (typeof document !== "undefined") document.addEventListener("visibilitychange", this.onVisibility);
    }
    if (!this.ws && this.reconnectTimer === null) this.connect();
  }

  close(): void {
    this.closed = true;
    if (this.silenceTimer !== null) window.clearInterval(this.silenceTimer);
    this.silenceTimer = null;
    if (this.reconnectTimer !== null) window.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", this.onVisibility);
    const ws = this.ws;
    this.ws = null;
    ws?.close();
  }

  onEvent(listener: (ev: RelayEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onStatus(listener: (status: RelayStatus) => void): () => void {
    this.statusListeners.add(listener);
    listener(this.status);
    return () => this.statusListeners.delete(listener);
  }

  private setStatus(status: RelayStatus): void {
    this.status = status;
    for (const listener of this.statusListeners) listener(status);
    if (status === "ready") {
      const waiters = this.readyWaiters;
      this.readyWaiters = [];
      for (const w of waiters) w();
    }
  }

  /** Take the connection as dead when the relay sent nothing for 45 seconds while the tab is in view. */
  private checkSilence(): void {
    const ws = this.ws;
    if (!ws || this.closed) return;
    if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
    const now = Date.now();
    const heard = Math.max(this.lastHeard, this.inViewSince - (RELAY_SILENCE_MS - BACK_IN_VIEW_MS));
    if (now - heard < RELAY_SILENCE_MS) return;
    // A dead socket can take minutes to report its close, so the client does not wait for it.
    this.drop(ws);
    try {
      ws.close();
    } catch {
      /* already gone */
    }
  }

  /** The socket is gone: fail the waiting requests and connect again. */
  private drop(ws: WebSocket): void {
    if (this.ws !== ws) return;
    this.ws = null;
    ws.onmessage = null;
    ws.onclose = null;
    ws.onopen = null;
    for (const [id, pending] of this.pending) {
      pending.reject(new Error(CONNECTION_DROPPED));
      this.pending.delete(id);
    }
    if (this.closed) return;
    this.setStatus(this.attempt === 0 ? "reconnecting" : "unavailable");
    const delays = [1000, 2000, 5000, 10000, 20000];
    const delay = delays[Math.min(this.attempt, delays.length - 1)];
    this.attempt += 1;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private connect(): void {
    if (this.closed) return;
    const ws = new WebSocket(this.url);
    this.ws = ws;
    this.lastHeard = Date.now();
    ws.onopen = () => {
      this.lastHeard = Date.now();
    };
    ws.onmessage = (message) => {
      this.lastHeard = Date.now();
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(String(message.data)) as Record<string, unknown>;
      } catch {
        return;
      }
      if (typeof frame.id === "number" && this.pending.has(frame.id)) {
        const pending = this.pending.get(frame.id)!;
        this.pending.delete(frame.id);
        if (frame.ok) pending.resolve(frame.result);
        else pending.reject(new Error(String(frame.error ?? "The request failed.")));
        return;
      }
      const event = String(frame.event ?? "");
      if (event === "relay.ping") return;
      if (event === "relay.ready") {
        this.attempt = 0;
        this.setStatus("ready");
      } else if (event === "relay.reconnecting") {
        this.setStatus("reconnecting");
      } else if (event === "relay.unavailable") {
        this.setStatus("unavailable");
      }
      for (const listener of this.listeners) listener(frame as unknown as RelayEvent);
    };
    ws.onclose = () => this.drop(ws);
  }

  private waitReady(timeoutMs: number): Promise<void> {
    if (this.status === "ready") return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error("Your box is not connected yet. Try again in a moment.")), timeoutMs);
      this.readyWaiters.push(() => {
        window.clearTimeout(timer);
        resolve();
      });
    });
  }

  /** Send one request and wait for its reply. The wait ends with the reply or with the connection. */
  async request<T = unknown>(op: string, args: Record<string, unknown> = {}): Promise<T> {
    await this.waitReady(30_000);
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) throw new Error(CONNECTION_DROPPED);
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      ws.send(JSON.stringify({ id, op, ...args }));
    });
  }
}

export type UploadResult = { id: string; name: string; mime: string; size: number };

export async function uploadFile(apiBase: string, file: File, signal?: AbortSignal): Promise<UploadResult> {
  const root = apiBase.replace(/\/hermes-chat\/?$/, "");
  const response = await fetch(`${root}/jchat/uploads`, {
    method: "POST",
    headers: { "Content-Type": file.type || "application/octet-stream", "X-File-Name": encodeURIComponent(file.name) },
    body: file,
    signal,
  });
  const json = (await response.json().catch(() => ({}))) as Partial<UploadResult> & { error?: string };
  if (!response.ok || !json.id) throw new Error(json.error || "The file could not be added.");
  return json as UploadResult;
}

/** The link to the file of an upload on the box (change jchat-history-attachments). */
export function uploadFileUrl(apiBase: string, id: string): string {
  const root = apiBase.replace(/\/hermes-chat\/?$/, "");
  return `${root}/jchat/uploads/${encodeURIComponent(id)}/file`;
}
