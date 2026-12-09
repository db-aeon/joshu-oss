/**
 * The browser side of the jChat relay socket (`/joshu/api/jchat/ws`, change jchat-full-chat).
 * Each request `{id, op, ...}` gets one reply `{id, ok, result | error}`; other frames are events.
 * The client reconnects with a growing delay when the socket closes.
 */
import type { RelayEvent } from "./chatStore";

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: number };

export type RelayStatus = "connecting" | "ready" | "reconnecting" | "unavailable";

export class RelayClient {
  private ws: WebSocket | null = null;
  private nextId = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Set<(ev: RelayEvent) => void>();
  private readonly statusListeners = new Set<(status: RelayStatus) => void>();
  private attempt = 0;
  private closed = false;
  private readyWaiters: Array<() => void> = [];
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
    if (!this.ws) this.connect();
  }

  close(): void {
    this.closed = true;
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

  private connect(): void {
    if (this.closed) return;
    const ws = new WebSocket(this.url);
    this.ws = ws;
    ws.onmessage = (message) => {
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(String(message.data)) as Record<string, unknown>;
      } catch {
        return;
      }
      if (typeof frame.id === "number" && this.pending.has(frame.id)) {
        const pending = this.pending.get(frame.id)!;
        this.pending.delete(frame.id);
        window.clearTimeout(pending.timer);
        if (frame.ok) pending.resolve(frame.result);
        else pending.reject(new Error(String(frame.error ?? "The request failed.")));
        return;
      }
      const event = String(frame.event ?? "");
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
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      for (const [id, pending] of this.pending) {
        window.clearTimeout(pending.timer);
        pending.reject(new Error("The connection to your companion dropped. Try again."));
        this.pending.delete(id);
      }
      if (this.closed) return;
      this.setStatus(this.attempt === 0 ? "reconnecting" : "unavailable");
      const delays = [1000, 2000, 5000, 10000, 20000];
      const delay = delays[Math.min(this.attempt, delays.length - 1)];
      this.attempt += 1;
      window.setTimeout(() => this.connect(), delay);
    };
  }

  private waitReady(timeoutMs: number): Promise<void> {
    if (this.status === "ready") return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error("Your companion is starting. Try again in a moment.")), timeoutMs);
      this.readyWaiters.push(() => {
        window.clearTimeout(timer);
        resolve();
      });
    });
  }

  async request<T = unknown>(op: string, args: Record<string, unknown> = {}, timeoutMs = 120_000): Promise<T> {
    await this.waitReady(30_000);
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) throw new Error("Your companion is not connected. Try again.");
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("Your companion did not answer in time."));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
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
