/**
 * The public app gate (change public-apps, design.md, D5; spec public-app-gate).
 *
 * Caddy sends each request for a public app address to this server. The gate finds the public app by
 * the hostname and decides in this order: state, preview link, app passcode, request limit. Only then
 * it passes the request on to `in.sock` of the public app, also for a WebSocket connection. So the
 * box, and not the code of the public app, decides who gets in.
 *
 * The gate keeps the path prefix `/__joshu/` of each public app address for its own pages, and it
 * removes its own cookies from a request before the public app gets it.
 */
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";

import { CookieSigner, PASSCODE_COOKIE, PASSCODE_COOKIE_MS, PREVIEW_COOKIE, parseCookies, setCookie, withoutGateCookies } from "./cookies.js";
import { passcodePage, tooManyRequestsPage, unavailablePage, waitPage } from "./pages.js";
import { appPaths } from "./shared/paths.js";
import { RateLimiter } from "./shared/rateLimit.js";
import { appByHostname, livePreviewLinks, type PublicApp, type RegistryFile } from "./shared/registryModel.js";
import { hashToken, passcodeMatchesAsync } from "./shared/secrets.js";
import { isOwnSocket } from "./supervisor.js";

/** A visitor gets at most this number of requests to one public app passed on in each minute. */
export const REQUEST_LIMIT = { limit: 120, windowMs: 60_000 } as const;
/** After this number of wrong app passcodes within the window, the gate refuses each try of the visitor for `blockMs`. */
export const WRONG_PASSCODES = { limit: 10, windowMs: 10 * 60_000, blockMs: 10 * 60_000 } as const;

export const GATE_PREFIX = "/__joshu";
const PASSCODE_PATH = `${GATE_PREFIX}/passcode`;
const PREVIEW_PARAM = "__joshu_preview";
const FORM_MAX_BYTES = 4096;

const PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "x-robots-tag": "noindex",
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'",
} as const;

/** The wrong app passcodes of each visitor of each public app. */
export class WrongPasscodes {
  private readonly tries = new Map<string, number[]>();
  private readonly blockedUntil = new Map<string, number>();

  /** The milliseconds for which the gate still refuses each try of `key`, or 0. */
  blockedMs(key: string, now: number): number {
    const until = this.blockedUntil.get(key) ?? 0;
    if (until <= now) {
      this.blockedUntil.delete(key);
      return 0;
    }
    return until - now;
  }

  record(key: string, now: number): void {
    const recent = (this.tries.get(key) ?? []).filter((at) => now - at < WRONG_PASSCODES.windowMs);
    recent.push(now);
    if (recent.length >= WRONG_PASSCODES.limit) {
      this.tries.delete(key);
      this.blockedUntil.set(key, now + WRONG_PASSCODES.blockMs);
    } else {
      this.tries.set(key, recent);
    }
  }

  /** The visitor typed the right app passcode. */
  clear(key: string): void {
    this.tries.delete(key);
    this.blockedUntil.delete(key);
  }
}

export type GateDeps = {
  registry: () => RegistryFile;
  appsRoot: string;
  signer: CookieSigner;
  /** True when the public app has the mark failing. Then the gate shows "This app is not available" and not the wait page. */
  isFailing: (name: string) => boolean;
  countVisitor: (name: string, visitor: string) => void;
  limiter?: RateLimiter;
  now?: () => number;
  /** Check that `in.sock` belongs to the Linux user of the public app. Off in tests that do not run as root. */
  checkSocketOwner?: boolean;
  log?: (line: string) => void;
};

type Respond = { kind: "respond"; status: number; headers: Record<string, string | string[]>; body: string };
/** `address` goes to the public app in `X-Forwarded-For`; `visitor` is the key for the counts (`visitorKey`). */
type Pass = { kind: "pass"; app: PublicApp; address: string; visitor: string };
export type Outcome = Respond | Pass;

function page(status: number, body: string, headers: Record<string, string | string[]> = {}): Respond {
  return { kind: "respond", status, headers: { ...PAGE_HEADERS, ...headers }, body };
}

function redirect(status: number, location: string, headers: Record<string, string | string[]> = {}): Respond {
  return { kind: "respond", status, headers: { location, "cache-control": "no-store", ...headers }, body: "" };
}

/** The address of the visitor: the header of the tunnel, then the first forwarded address, then the socket. */
export function visitorAddress(req: IncomingMessage): string {
  const header = (name: string): string => {
    const value = req.headers[name];
    return (Array.isArray(value) ? value[0] : value)?.split(",")[0]?.trim() ?? "";
  };
  return header("cf-connecting-ip") || header("x-forwarded-for") || req.socket.remoteAddress || "unknown";
}

/**
 * What the gate counts as one visitor for the limits and the visitor count: an IPv4 address, or the
 * /64 network of an IPv6 address. One connection usually gets a whole /64 network, so with the full
 * address a visitor could take a new address for each try and pass every limit.
 */
export function visitorKey(address: string): string {
  const ip = address.toLowerCase().replace(/%.*$/, "");
  if (net.isIP(ip) !== 6) return ip;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (mapped) return mapped[1] as string;
  // An IPv4 address at the end stands for the last two of the eight groups.
  const [head = "", tail] = ip.replace(/\d+\.\d+\.\d+\.\d+$/, "0:0").split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right];
  return `${groups.slice(0, 4).map((group) => parseInt(group, 16).toString(16)).join(":")}::/64`;
}

/** A path of the same public app to go to after the passcode page. Another website is never the next place. */
export function safeNext(value: string | null | undefined): string {
  const next = (value ?? "").slice(0, 2000);
  if (!next.startsWith("/") || next.startsWith("//") || next.includes("\\") || /[\r\n]/.test(next)) return "/";
  return next === GATE_PREFIX || next.startsWith(`${GATE_PREFIX}/`) ? "/" : next;
}

const HOP_HEADERS = new Set(["connection", "keep-alive", "proxy-connection", "te", "trailer", "upgrade"]);
const REPLACED_HEADERS = new Set(["cookie", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip"]);

export class Gate {
  private readonly limiter: RateLimiter;
  private readonly wrong = new WrongPasscodes();
  private readonly now: () => number;

  constructor(private readonly deps: GateDeps) {
    this.limiter = deps.limiter ?? new RateLimiter(deps.now);
    this.now = deps.now ?? Date.now;
  }

  /** What the gate does with a request. `form` is the body of a POST to the passcode path. */
  async evaluate(req: IncomingMessage, form?: string): Promise<Outcome> {
    const now = this.now();
    const host = String(req.headers.host ?? "").toLowerCase().replace(/:\d+$/, "");
    const app = appByHostname(this.deps.registry(), host);
    if (!app || app.state === "offline") return page(404, unavailablePage());

    const url = new URL(req.url ?? "/", "http://gate.invalid");
    const gatePath = url.pathname === GATE_PREFIX || url.pathname.startsWith(`${GATE_PREFIX}/`);
    const cookies = parseCookies(req.headers.cookie);
    const address = visitorAddress(req);
    const visitor = visitorKey(address);

    if (app.state === "preview") {
      if (gatePath) return page(404, unavailablePage());
      const live = livePreviewLinks(app, now);
      const token = url.searchParams.get(PREVIEW_PARAM);
      if (token) {
        const link = live.find((l) => l.tokenHash === hashToken(token));
        if (!link) return page(404, unavailablePage());
        url.searchParams.delete(PREVIEW_PARAM);
        const value = this.deps.signer.sign({ a: app.name, h: link.tokenHash });
        // The next pages open with the cookie, so the address bar and the links of the app do not carry the token.
        return redirect(302, `${url.pathname}${url.search}`, { "set-cookie": setCookie(PREVIEW_COOKIE, value, Date.parse(link.expiresAt) - now) });
      }
      const preview = this.deps.signer.verify(cookies[PREVIEW_COOKIE]);
      if (!preview || preview.a !== app.name || !live.some((l) => l.tokenHash === preview.h)) return page(404, unavailablePage());
    } else {
      // Online. Without a setting of who gets in, nobody gets in.
      if (app.access === "passcode") {
        if (!app.passcode) return page(404, unavailablePage());
        if (url.pathname === PASSCODE_PATH && req.method === "POST") return this.passcodeTry(app, visitor, form ?? "", now);
        const cookie = this.deps.signer.verify(cookies[PASSCODE_COOKIE]);
        const valid = cookie && cookie.a === app.name && cookie.v === app.passcode.version && typeof cookie.e === "number" && cookie.e > now;
        if (!valid) return page(401, passcodePage({ next: safeNext(`${url.pathname}${url.search}`) }));
      } else if (app.access !== "anyone") {
        return page(404, unavailablePage());
      }
      if (gatePath) return page(404, unavailablePage());
    }

    const limit = this.limiter.check(`${app.name}\n${visitor}`, REQUEST_LIMIT);
    if (!limit.allowed) return page(429, tooManyRequestsPage(), { "retry-after": String(limit.retryAfterSec) });
    return { kind: "pass", app, address, visitor };
  }

  private async passcodeTry(app: PublicApp, visitor: string, form: string, now: number): Promise<Respond> {
    const key = `${app.name}\n${visitor}`;
    const fields = new URLSearchParams(form);
    const next = safeNext(fields.get("next"));
    const blocked = (ms: number) =>
      page(429, passcodePage({ next, blockedMinutes: Math.max(1, Math.ceil(ms / 60_000)) }), { "retry-after": String(Math.ceil(ms / 1000)) });
    const waitMs = this.wrong.blockedMs(key, now);
    if (waitMs > 0) return blocked(waitMs);
    // Count the try before the check, which takes time: tries that come at the same moment count too.
    this.wrong.record(key, now);
    if (app.passcode && (await passcodeMatchesAsync(fields.get("passcode") ?? "", app.passcode))) {
      this.wrong.clear(key);
      const value = this.deps.signer.sign({ a: app.name, v: app.passcode.version, e: now + PASSCODE_COOKIE_MS });
      return redirect(303, next, { "set-cookie": setCookie(PASSCODE_COOKIE, value, PASSCODE_COOKIE_MS) });
    }
    const nowBlocked = this.wrong.blockedMs(key, now);
    return nowBlocked > 0 ? blocked(nowBlocked) : page(401, passcodePage({ next, wrong: true }));
  }

  /** The socket of the public app, or null when the public app has no socket of its own now. */
  private socketOf(app: PublicApp): string | null {
    const { inSock } = appPaths(this.deps.appsRoot, app.name);
    return isOwnSocket(inSock, this.deps.checkSocketOwner === false ? undefined : app.uid) ? inSock : null;
  }

  private notReady(app: PublicApp): Respond {
    return this.deps.isFailing(app.name) ? page(404, unavailablePage()) : page(503, waitPage(), { "retry-after": "4" });
  }

  private send(res: ServerResponse, outcome: Respond): void {
    res.writeHead(outcome.status, outcome.headers).end(outcome.body);
  }

  /** The headers of the request for the public app: without the cookies of the gate, and with the address of the visitor. */
  private forwardedHeaders(req: IncomingMessage, address: string, keepUpgrade: boolean): Array<[string, string]> {
    const headers: Array<[string, string]> = [];
    for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i] as string;
      const lower = name.toLowerCase();
      if (REPLACED_HEADERS.has(lower) || (!keepUpgrade && HOP_HEADERS.has(lower))) continue;
      headers.push([name, req.rawHeaders[i + 1] as string]);
    }
    const cookie = withoutGateCookies(req.headers.cookie);
    if (cookie) headers.push(["Cookie", cookie]);
    headers.push(["X-Forwarded-For", address]);
    headers.push(["X-Forwarded-Host", String(req.headers.host ?? "")]);
    headers.push(["X-Forwarded-Proto", String(req.headers["x-forwarded-proto"] ?? "https").split(",")[0]?.trim() || "https"]);
    return headers;
  }

  /** Handle one HTTP request. */
  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let form: string | undefined;
    if (req.method === "POST" && (req.url ?? "").split("?")[0] === PASSCODE_PATH) form = await readForm(req);
    const outcome = await this.evaluate(req, form);
    if (outcome.kind === "respond") {
      this.send(res, outcome);
      return;
    }
    const { app, address, visitor } = outcome;
    const socketPath = this.socketOf(app);
    if (!socketPath) {
      this.send(res, this.notReady(app));
      return;
    }
    this.deps.countVisitor(app.name, visitor);
    const headers: Record<string, string | string[]> = {};
    for (const [name, value] of this.forwardedHeaders(req, address, false)) {
      const existing = headers[name];
      headers[name] = existing === undefined ? value : [...(Array.isArray(existing) ? existing : [existing]), value];
    }
    const upstream = http.request({ socketPath, method: req.method, path: req.url, headers }, (answer) => {
      const answerHeaders = { ...answer.headers };
      delete answerHeaders.connection;
      delete answerHeaders["keep-alive"];
      res.writeHead(answer.statusCode ?? 502, answerHeaders);
      answer.pipe(res);
    });
    upstream.on("error", () => {
      if (res.headersSent) res.destroy();
      else this.send(res, this.notReady(app));
    });
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  }

  /** Handle one WebSocket connection: the same decision, then bytes both ways. */
  async handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    socket.on("error", () => undefined);
    const refuse = (status: number) => socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status] ?? ""}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    const outcome = await this.evaluate(req);
    if (outcome.kind === "respond") {
      refuse(outcome.status >= 300 && outcome.status < 400 ? 403 : outcome.status);
      return;
    }
    const { app, address, visitor } = outcome;
    const socketPath = this.socketOf(app);
    if (!socketPath) {
      refuse(503);
      return;
    }
    this.deps.countVisitor(app.name, visitor);
    const upstream = net.connect({ path: socketPath });
    upstream.on("connect", () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`, ...this.forwardedHeaders(req, address, true).map(([name, value]) => `${name}: ${value}`)];
      upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("close", () => upstream.destroy());
    upstream.on("close", () => socket.destroy());
  }
}

/** The body of a small form. A longer body is cut, and the passcode check then fails. */
function readForm(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= FORM_MAX_BYTES) chunks.push(chunk);
    });
    req.on("end", () => resolve(size <= FORM_MAX_BYTES ? Buffer.concat(chunks).toString("utf8") : ""));
    req.on("error", () => resolve(""));
  });
}

/** The HTTP server of the gate. The caller lets it listen on a loopback port. */
export function createGateServer(gate: Gate, log: (line: string) => void = () => undefined): http.Server {
  const server = http.createServer((req, res) => {
    gate.handle(req, res).catch((error) => {
      log(`gate request failed: ${(error as Error).message}`);
      if (res.headersSent) res.destroy();
      else res.writeHead(500, { "content-type": "text/plain" }).end("The gate had an error.\n");
    });
  });
  server.on("upgrade", (req, socket, head) => {
    gate.handleUpgrade(req, socket, head).catch((error) => {
      log(`gate upgrade failed: ${(error as Error).message}`);
      socket.destroy();
    });
  });
  server.on("clientError", (_error, socket) => socket.destroy());
  return server;
}
