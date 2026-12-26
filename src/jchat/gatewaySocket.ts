/**
 * Connection of the jChat relay to the Hermes gateway socket (`/api/ws`, protocol `hermes-gateway-v1`).
 *
 * The relay finds the gateway through the public local control socket of Hermes
 * (`<hermes home>/gateway.sock`, Hermes docs "Local control socket"): `resolve-profile` names the socket
 * URL, and `session-ticket` mints a ticket that lasts 30 s and works once. The relay dials from loopback
 * with no Origin header, so the gateway credential never leaves the box (change jchat-full-chat, D1, D3).
 */
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import WebSocket from "ws";
import {
  JsonRpcRequestChannel,
  type GatewayEvent,
} from "@joshu/hermes-gateway-client";

export interface GatewayEndpoint {
  wsUrl: string;
  wsProtocol: string;
  ticketPrefix: string;
  profileId: string;
  instanceId: string;
}

const CONTROL_TIMEOUT_MS = 5_000;

/** The canonical Hermes home: control-socket rendezvous paths are resolved like Python's `Path.resolve`. */
export function canonicalHermesHome(home: string): string {
  try {
    return fs.realpathSync(home);
  } catch {
    return path.resolve(home);
  }
}

/** One request on the control socket: one JSON line in, one JSON line out. */
export function controlRequest(
  socketPath: string,
  verb: string,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const conn = net.createConnection(socketPath);
    let buf = "";
    const timer = setTimeout(() => {
      conn.destroy();
      reject(new Error(`hermes control socket: ${verb} timed out`));
    }, CONTROL_TIMEOUT_MS);
    conn.on("connect", () => conn.write(`${JSON.stringify({ protocol: 1, id: 1, verb, params })}\n`));
    conn.on("data", (chunk) => {
      buf += chunk.toString("utf8");
    });
    conn.on("end", () => {
      clearTimeout(timer);
      try {
        const reply = JSON.parse(buf) as Record<string, unknown>;
        if (reply.ok !== true) {
          reject(new Error(`hermes control socket: ${verb} refused: ${String(reply.error ?? "unknown")}`));
          return;
        }
        resolve((reply.result ?? {}) as Record<string, unknown>);
      } catch {
        reject(new Error(`hermes control socket: ${verb} answered no JSON`));
      }
    });
    conn.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

export async function resolveGatewayEndpoint(hermesHome: string): Promise<GatewayEndpoint> {
  const home = canonicalHermesHome(hermesHome);
  const result = await controlRequest(path.join(home, "gateway.sock"), "resolve-profile", { home });
  const endpoint = result.endpoint as Record<string, unknown> | null | undefined;
  if (!endpoint || result.attachable !== true) {
    throw new Error(`hermes gateway not attachable: ${String(result.state ?? "unknown")}`);
  }
  return {
    wsUrl: String(endpoint.ws_url),
    wsProtocol: String(endpoint.ws_protocol),
    ticketPrefix: String(endpoint.ticket_protocol_prefix),
    profileId: String(endpoint.profile_id),
    instanceId: String(endpoint.instance_id),
  };
}

/**
 * How many agent turns the gateway runs now, on every channel (jChat, Telegram, Slack, api_server,
 * cron, side agents). `undefined` when the gateway does not answer.
 */
export async function readActiveGatewayTurns(hermesHome: string): Promise<number | undefined> {
  try {
    const result = await controlRequest(path.join(canonicalHermesHome(hermesHome), "gateway.sock"), "active-work", {});
    const turns = Number(result.active_agents);
    return Number.isFinite(turns) ? turns : undefined;
  } catch {
    return undefined;
  }
}

/** True when the gateway says that its start is finished (Hermes state `running` or `degraded`). */
export async function gatewayStartFinished(hermesHome: string): Promise<boolean> {
  try {
    const result = await controlRequest(path.join(canonicalHermesHome(hermesHome), "gateway.sock"), "status", {});
    return result.gateway_state === "running" || result.gateway_state === "degraded";
  } catch {
    return false;
  }
}

/** Resolve, mint a ticket, and open the gateway socket. Each call mints a new ticket. */
export async function dialGatewaySocket(hermesHome: string): Promise<WebSocket> {
  const home = canonicalHermesHome(hermesHome);
  const endpoint = await resolveGatewayEndpoint(home);
  const ticket = await controlRequest(path.join(home, "gateway.sock"), "session-ticket", {
    profile_id: endpoint.profileId,
    instance_id: endpoint.instanceId,
    purpose: "interactive",
  });
  if (ticket.profile_id !== endpoint.profileId || ticket.instance_id !== endpoint.instanceId) {
    throw new Error("hermes control socket: ticket for another gateway");
  }
  const ws = new WebSocket(endpoint.wsUrl, [endpoint.wsProtocol, `${endpoint.ticketPrefix}${String(ticket.ticket)}`]);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  if (ws.protocol !== endpoint.wsProtocol) {
    ws.close();
    throw new Error(`hermes gateway selected protocol ${ws.protocol || "none"}`);
  }
  return ws;
}

/** The part of a WebSocket that the gateway connection uses; tests pass a fake. */
export interface GatewayWire {
  send(text: string): void;
  close(): void;
  on(event: "message", listener: (data: WebSocket.RawData | string) => void): unknown;
  on(event: "close", listener: () => void): unknown;
}

export interface GatewayConnectionOptions {
  dial: () => Promise<GatewayWire>;
  onEvent: (event: GatewayEvent) => void;
  onClose?: (error: Error) => void;
  requestTimeoutMs?: number;
}

/**
 * A JSON-RPC connection to the gateway on one wire. The channel of Hermes (`JsonRpcRequestChannel`)
 * keeps request ids, timeouts, error mapping, event decoding, and the `gateway.ping` heartbeat. It also
 * answers each unhandled server request with -32601, so the gateway does not wait on the relay.
 */
export class GatewayConnection {
  private readonly channel: JsonRpcRequestChannel;
  private wire: GatewayWire | null = null;
  private closed = false;

  constructor(private readonly options: GatewayConnectionOptions) {
    this.channel = new JsonRpcRequestChannel({
      onEvent: (event) => {
        if (event.type === "gateway.ready") {
          const heartbeat = (event.payload as { heartbeat?: unknown } | undefined)?.heartbeat;
          if (heartbeat) this.channel.startHeartbeat();
        }
        options.onEvent(event);
      },
      onHeartbeatFailure: (error) => this.drop(error),
      requestTimeoutMs: options.requestTimeoutMs ?? 120_000,
      unrefTimers: true,
      heartbeatLiveness: "any-inbound",
      clientIdentity: () => ({ name: "joshu-jchat" }),
    });
  }

  async start(): Promise<void> {
    const wire = await this.options.dial();
    if (this.closed) {
      wire.close();
      return;
    }
    this.wire = wire;
    const transport = { send: (text: string) => wire.send(`${text}\n`) };
    this.channel.attach(transport);
    wire.on("message", (data) => {
      const text = typeof data === "string" ? data : Buffer.isBuffer(data) ? data.toString("utf8") : String(data);
      for (const line of text.split("\n")) {
        if (line.trim()) this.channel.handleFrame(line);
      }
    });
    wire.on("close", () => this.drop(new Error("hermes gateway socket closed")));
  }

  request<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    return this.channel.request<T>(method, params);
  }

  close(): void {
    this.closed = true;
    this.drop(new Error("jchat relay closed the gateway socket"));
  }

  private drop(error: Error): void {
    const wire = this.wire;
    if (!wire) return;
    this.wire = null;
    this.channel.detach(error);
    try {
      wire.close();
    } catch {
      /* already closed */
    }
    this.options.onClose?.(error);
  }
}
