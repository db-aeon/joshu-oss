/**
 * The origin of a Hermes approval prompt (change owner-prompt-store, design.md, decision 4).
 *
 * A Hermes session key has the shape `agent:<profile>:<platform>:<chat type>:...` (task 1.2). A jChat
 * session has platform `local`, as Kanban, cron, and desktop sessions do, so a `local` session is
 * jChat only when its session id is in the jChat session index.
 */
import type { OriginChannel } from "./types.js";

export type ParsedSessionKey = { profile: string; platform: string; chatType: string; rest: string[] };

export function parseSessionKey(sessionKey: string): ParsedSessionKey | null {
  const parts = sessionKey.trim().split(":");
  if (parts.length < 4 || parts[0] !== "agent" || !parts[1] || !parts[2]) return null;
  return { profile: parts[1], platform: parts[2], chatType: parts[3] ?? "", rest: parts.slice(4) };
}

const PLATFORM_CHANNEL: Record<string, OriginChannel> = {
  joshu_sms: "sms",
  slack: "slack",
  telegram: "telegram",
  joshu_email: "email",
};

/**
 * The origin channel of a Hermes approval prompt. `isJChatSession` is the check of the jChat session
 * index of the relay. An unknown or missing session key maps to `other`, so the owner still gets an SMS.
 */
export function originChannel(
  input: { sessionKey?: string; sessionId?: string },
  isJChatSession: (sessionId: string) => boolean,
): OriginChannel {
  const parsed = parseSessionKey(input.sessionKey ?? "");
  if (!parsed) return "other";
  if (parsed.platform === "local") {
    const id = (input.sessionId ?? parsed.rest[parsed.rest.length - 1] ?? "").trim();
    return id && isJChatSession(id) ? "jchat" : "other";
  }
  return PLATFORM_CHANNEL[parsed.platform] ?? "other";
}
