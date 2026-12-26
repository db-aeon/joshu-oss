import type { Request } from "express";

function isLoopbackIp(ip: string): boolean {
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
}

/**
 * True only for direct loopback clients (cron, instance-agent, docker-internal curl).
 *
 * Plain `req.ip === 127.0.0.1` is **not** enough on VPS: Caddy reverse-proxies to
 * :8788, so every public request looks local. Reject when proxy headers are present
 * and require Host to be loopback / localhost.
 */
export function isDirectLocalhostRequest(req: Request): boolean {
  if (
    req.headers["x-forwarded-for"] ||
    req.headers["x-forwarded-host"] ||
    req.headers["x-real-ip"]
  ) {
    return false;
  }

  const remote = req.socket.remoteAddress ?? "";
  const ip = req.ip ?? "";
  if (!isLoopbackIp(remote) && !isLoopbackIp(ip)) return false;

  const hostHeader = (req.headers.host ?? "").toLowerCase();
  const host = hostHeader.split(":")[0] ?? "";
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

/** A direct loopback request with the internal service key (Bearer), for example from a Hermes plugin. */
export function isInternalServiceRequest(req: Request, apiKey: string): boolean {
  if (!isDirectLocalhostRequest(req)) return false;
  return Boolean(apiKey && String(req.headers.authorization ?? "") === `Bearer ${apiKey}`);
}

/**
 * Browser desktop APIs (files, CWM) must stay reachable via public Host through Caddy.
 * Gate: same-origin Sec-Fetch-Site + Cookie present (ArozOS login), or direct localhost.
 *
 * This blocks anonymous internet probes. It is **not** full ArozOS session validation —
 * a forged Cookie + Sec-Fetch-Site still passes. Follow-up: verify ArozOS session server-side.
 */
export function isDesktopBrowserOrLocalRequest(req: Request): boolean {
  if (isDirectLocalhostRequest(req)) return true;

  const customer = (process.env.CUSTOMER_DOMAIN ?? "").trim().toLowerCase();
  const host = (req.headers.host ?? "").toLowerCase().split(":")[0] ?? "";
  if (!customer || host !== customer) return false;

  const site = String(req.headers["sec-fetch-site"] ?? "")
    .trim()
    .toLowerCase();
  if (site !== "same-origin" && site !== "same-site") return false;

  const cookie = String(req.headers.cookie ?? "").trim();
  return cookie.length >= 8;
}

/**
 * Authoritative desktop-session gate for privileged browser APIs.
 *
 * Caddy terminates the public request before Joshu, so validate the presented
 * cookie against ArozOS's own session store over loopback instead of trusting
 * header shape alone.
 */
export async function verifyArozosDesktopSession(req: Request): Promise<boolean> {
  if (isDirectLocalhostRequest(req)) return true;
  if (!isDesktopBrowserOrLocalRequest(req)) return false;
  return arozosCookieIsSignedIn(String(req.headers.cookie ?? "").trim());
}

/**
 * True only when the request has the cookie of a signed-in desktop session, also on localhost.
 *
 * A shell command on the box is a direct localhost request, so `verifyArozosDesktopSession` lets
 * it through. A route that changes a rule for the companion itself, for example the action guard,
 * needs this gate in its place (change safety-settings-owner-only). On a local install the browser
 * sends the cookie to localhost too, so the Safety app works there.
 */
export async function verifySignedInDesktopOwner(req: Request): Promise<boolean> {
  if (!isDesktopBrowserOrLocalRequest(req)) return false;
  const cookie = String(req.headers.cookie ?? "").trim();
  return cookie.length >= 8 && arozosCookieIsSignedIn(cookie);
}

/**
 * The desktop-session gate for a page that the owner opens from a link, for example the
 * whiteboard view from a text message (change media-studio-board, D11).
 *
 * A link from another app is a top-level navigation, and the browser sends Sec-Fetch-Site: none
 * or cross-site for it. So this gate does not look at Sec-Fetch-Site: it takes the box hostname as
 * Host and a cookie that ArozOS accepts. Use it only for a GET route that reads: the browser does
 * not let another site read the answer, and a route that changes something needs
 * `verifyArozosDesktopSession`. Direct localhost is allowed for tests.
 */
export async function verifyArozosDesktopPageSession(req: Request): Promise<boolean> {
  if (isDirectLocalhostRequest(req)) return true;
  const customer = (process.env.CUSTOMER_DOMAIN ?? "").trim().toLowerCase();
  const host = (req.headers.host ?? "").toLowerCase().split(":")[0] ?? "";
  if (!customer || host !== customer) return false;
  const cookie = String(req.headers.cookie ?? "").trim();
  if (cookie.length < 8) return false;
  return arozosCookieIsSignedIn(cookie);
}

/**
 * The desktop-session gate for a WebSocket upgrade (the jChat relay, change jchat-full-chat).
 *
 * A browser does not reliably send Sec-Fetch-Site on a WebSocket handshake, but it always sends
 * Origin. So the socket gate takes the box hostname as Host, an Origin of the same host (no
 * cross-site WebSocket), and a cookie that ArozOS accepts. Direct localhost is allowed for tests.
 */
export async function verifyArozosDesktopSocket(req: Request): Promise<boolean> {
  if (isDirectLocalhostRequest(req)) return true;
  const customer = (process.env.CUSTOMER_DOMAIN ?? "").trim().toLowerCase();
  const host = String(req.headers.host ?? "").trim().toLowerCase();
  if (!customer || (host.split(":")[0] ?? "") !== customer) return false;
  let origin: URL;
  try {
    origin = new URL(String(req.headers.origin ?? ""));
  } catch {
    return false;
  }
  if (origin.host.toLowerCase() !== host) return false;
  const cookie = String(req.headers.cookie ?? "").trim();
  if (cookie.length < 8) return false;
  return arozosCookieIsSignedIn(cookie);
}

/**
 * True when the request has the cookie of a signed-in desktop session, also on localhost. For a socket
 * that `verifyArozosDesktopSocket` let in: that gate takes each direct localhost client, and a shell
 * command of the companion is one. An action that only the owner may take needs this check too.
 */
export async function hasSignedInDesktopCookie(req: Pick<Request, "headers">): Promise<boolean> {
  const cookie = String(req.headers.cookie ?? "").trim();
  return cookie.length >= 8 && arozosCookieIsSignedIn(cookie);
}

/** Ask ArozOS over loopback whether the cookie belongs to a signed-in desktop session. */
async function arozosCookieIsSignedIn(cookie: string): Promise<boolean> {
  const port = (process.env.PUBLIC_AROZ_PORT ?? "8787").trim() || "8787";
  try {
    const response = await fetch(
      `http://127.0.0.1:${port}/system/auth/checkLogin`,
      {
        headers: { Cookie: cookie, Accept: "application/json" },
        signal: AbortSignal.timeout(3_000),
      },
    );
    if (!response.ok) return false;
    const value = await response.json().catch(() => false);
    return value === true || value === "true";
  } catch {
    return false;
  }
}

/**
 * ArozOS desktop session cookie on the box hostname.
 *
 * SMS / iMessage opens send Sec-Fetch-Site: none, so isDesktopBrowserOrLocalRequest
 * cannot be used for handoff. Cookie + Host is the gate; pair it with the signed
 * handoff token. Direct localhost (no proxy headers) is allowed for tests.
 */
export function hasBoxOwnerSessionCookie(req: Request): boolean {
  if (isDirectLocalhostRequest(req)) return true;

  const customer = (process.env.CUSTOMER_DOMAIN ?? "").trim().toLowerCase();
  const host = (req.headers.host ?? "").toLowerCase().split(":")[0] ?? "";
  if (customer && host !== customer) return false;

  const cookie = String(req.headers.cookie ?? "").trim();
  return cookie.length >= 8;
}
