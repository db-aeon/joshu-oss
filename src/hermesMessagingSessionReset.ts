/**
 * The idle window of an owner SMS session. The Joshu SMS gateway rotates the SMS session key
 * `sms:<e164>:<epoch>` after this many minutes without a message (`twilioSmsSession.ts`).
 *
 * Until Hermes v0.20 Joshu also wrote a 30 minute idle reset for Slack and Telegram into the Hermes
 * config. Hermes v0.23 retired timed session resets and reads nothing under `session_reset`, so
 * Slack and Telegram sessions now continue until /new or /reset (change hermes-v0234-upgrade).
 */

export const DEFAULT_JOSHU_MESSAGING_IDLE_MINUTES = 30;

/** `null` = owner SMS sessions never rotate (`JOSHU_HERMES_MESSAGING_IDLE_MINUTES=0`). */
export function resolveJoshuMessagingIdleMinutes(
  env: NodeJS.ProcessEnv = process.env,
): number | null {
  const raw = env.JOSHU_HERMES_MESSAGING_IDLE_MINUTES?.trim();
  if (raw === "0" || /^none$/i.test(raw ?? "") || /^off$/i.test(raw ?? "")) return null;
  if (!raw) return DEFAULT_JOSHU_MESSAGING_IDLE_MINUTES;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_JOSHU_MESSAGING_IDLE_MINUTES;
  return Math.floor(n);
}
