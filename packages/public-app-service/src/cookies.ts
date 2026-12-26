/**
 * The cookies of the public app gate (change public-apps, design.md, D5). A cookie holds a small
 * JSON value and an HMAC of it with a key that only the public app service has, so a visitor cannot
 * make one. The key is in a file of the Joshu state folder, so a cookie stays valid after a restart
 * and after a new release.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export const PASSCODE_COOKIE = "__joshu_pc";
export const PREVIEW_COOKIE = "__joshu_pv";
/** Each cookie of the gate starts with this prefix. The gate removes them from a request before the public app gets it. */
export const GATE_COOKIE_PREFIX = "__joshu_";
export const PASSCODE_COOKIE_MS = 30 * 24 * 60 * 60 * 1000;

/** The key of the gate cookies. The first call makes the file. */
export function loadGateKey(file: string): Buffer {
  try {
    const key = Buffer.from(readFileSync(file, "utf8").trim(), "hex");
    if (key.length >= 32) return key;
  } catch {
    // No key file yet.
  }
  const key = randomBytes(32);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${key.toString("hex")}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  return key;
}

export class CookieSigner {
  constructor(private readonly key: Buffer) {}

  private mac(payload: string): Buffer {
    return createHmac("sha256", this.key).update(payload, "utf8").digest();
  }

  sign(value: Record<string, unknown>): string {
    const payload = Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
    return `${payload}.${this.mac(payload).toString("base64url")}`;
  }

  /** The value of a cookie that this signer made, or null. */
  verify(cookie: string | undefined): Record<string, unknown> | null {
    if (!cookie) return null;
    const dot = cookie.lastIndexOf(".");
    if (dot <= 0) return null;
    const payload = cookie.slice(0, dot);
    const given = Buffer.from(cookie.slice(dot + 1), "base64url");
    const expected = this.mac(payload);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    try {
      const value = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as unknown;
      return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
}

/** The cookies of a request, by name. */
export function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    cookies[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return cookies;
}

/** The Cookie header for the public app: without the cookies of the gate. Undefined when nothing is left. */
export function withoutGateCookies(header: string | undefined): string | undefined {
  const kept = (header ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part && !part.startsWith(GATE_COOKIE_PREFIX));
  return kept.length ? kept.join("; ") : undefined;
}

/**
 * A Set-Cookie value of the gate. `SameSite=None` with `Partitioned` lets a browser keep the cookie
 * when the public app shows in a frame of another website, apart for each such website.
 */
export function setCookie(name: string, value: string, maxAgeMs: number): string {
  const seconds = Math.max(0, Math.floor(maxAgeMs / 1000));
  return `${name}=${value}; Path=/; Max-Age=${seconds}; Secure; HttpOnly; SameSite=None; Partitioned`;
}
