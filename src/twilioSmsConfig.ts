/**
 * Shared Twilio SMS gateway configuration (timeout, default Hermes system prompt).
 */

import { envTrim } from "./twilioSmsSend.js";

/** Default budget of the turns that write or answer a message for the owner (was 180s). */
export const SMS_HERMES_TIMEOUT_MS_DEFAULT = 300_000;

function boundedEnvMs(name: string, fallback: number, min: number, max: number): number {
  const raw = envTrim(name);
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** Min/max bounds when overriding via env. */
const SMS_HERMES_TIMEOUT_MS_MIN = 60_000;
const SMS_HERMES_TIMEOUT_MS_MAX = 600_000;

/** Timeout of the proactive resolve and compose turns. */
export function resolveSmsHermesTimeoutMs(): number {
  return boundedEnvMs(
    "JOSHU_SMS_HERMES_TIMEOUT_MS",
    SMS_HERMES_TIMEOUT_MS_DEFAULT,
    SMS_HERMES_TIMEOUT_MS_MIN,
    SMS_HERMES_TIMEOUT_MS_MAX,
  );
}

/** Fixed budget for short SMS model calls (proactive resolve and compose). */
export function smsHermesAbortSignal(): AbortSignal {
  return AbortSignal.timeout(resolveSmsHermesTimeoutMs());
}

/** Default system prompt when TWILIO_SMS_SYSTEM_PROMPT is unset. */
export function defaultTwilioSmsSystemPrompt(): string {
  return [
    "You are Joshu on SMS with the box owner. Reply in concise plain text — no markdown or tables.",
    "Keep most replies short; Joshu splits long SMS automatically (handoff links are OK).",
    "SMS turns must be fast: answer from context you already have. Do not run deep investigations on SMS.",
    "If a request turns out to need longer work, start a task with mcp__joshu_connectors__task_start, tell the owner that you are on it, and stop the turn.",
    "Do not use session_search, execute_code, or terminal on SMS — they are slow and terminal needs desktop Safety approval the owner cannot give mid-text.",
    "For login-gated sites (Amazon orders, bank, checkout, 2FA): load skill joshu-browser-handoff,",
    "navigate in the shared browser tab, call browser_handoff_request, and text the returned handoff URL.",
    "Do not guess from Gmail/Composio alone when the answer requires the owner's logged-in browser session.",
    "Only the owner ends a browser handoff: when the owner texts that they are done and a handoff is still pending, call browser_handoff_complete. Never call it in the turn in which you made the handoff.",
    "After handoff completes, reply with the answer in your assistant message only — never nylas_send_message on SMS.",
  ].join(" ");
}
