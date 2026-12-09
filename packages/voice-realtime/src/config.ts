import { readBoxSecret } from "./boxSecrets.js";
import { buildVoiceSystemPrompt, resolveJoshuIdentity } from "./joshuIdentity.js";

export function envTrim(name: string, fallback = ""): string {
  return process.env[name]?.trim() ?? fallback;
}

const resolvedIdentity = resolveJoshuIdentity();

export const PORT = Number(envTrim("VOICE_REALTIME_PORT", "8792"));
export const HOST = envTrim("VOICE_REALTIME_HOST", "127.0.0.1");
export const MODE = envTrim("JOSHU_VOICE_MODE", "realtime_s2s");

/** `openai` (default) or `gemini_live` for browser + PSTN S2S upstream. */
export type VoiceS2sProvider = "openai" | "gemini_live";

export function parseVoiceS2sProvider(raw: string): VoiceS2sProvider {
  return raw === "gemini_live" ? "gemini_live" : "openai";
}

export const VOICE_S2S_PROVIDER = parseVoiceS2sProvider(envTrim("JOSHU_VOICE_PROVIDER", "openai"));

export const OPENAI_API_KEY =
  envTrim("OPENAI_API_KEY") ||
  envTrim("VOICE_TOOLS_OPENAI_KEY") ||
  envTrim("HINDSIGHT_API_LLM_API_KEY");
export const OPENAI_REALTIME_MODEL = envTrim("OPENAI_REALTIME_MODEL", "gpt-realtime-2");
export const OPENAI_REALTIME_VOICE =
  resolvedIdentity.voiceId || envTrim("OPENAI_REALTIME_VOICE", "alloy");

export function resolveGeminiApiKey(): string {
  return (
    envTrim("GEMINI_API_KEY") ||
    envTrim("GOOGLE_API_KEY") ||
    envTrim("GOOGLE_GENAI_API_KEY") ||
    readBoxSecret("GEMINI_API_KEY")
  );
}

/** @deprecated Prefer resolveGeminiApiKey() — reads box-secrets at call time. */
export const GEMINI_API_KEY = resolveGeminiApiKey();
export const GEMINI_LIVE_MODEL = envTrim("GEMINI_LIVE_MODEL", "gemini-3.1-flash-live-preview");
export const GEMINI_LIVE_VOICE =
  resolvedIdentity.voiceId || envTrim("GEMINI_LIVE_VOICE", "Kore");

/**
 * Gemini 3.8 Live models run tools asynchronously: the conversation keeps going
 * while a tool runs, and the result goes back as a function response the model
 * speaks. 3.1 Flash Live only supports blocking tools, which is why the legacy
 * path fakes async with handler-owned wait lines and injected results.
 * @see https://ai.google.dev/gemini-api/docs/models/gemini-3.8-live-extended-thinking
 */
export function geminiLiveModelUsesAsyncTools(model: string): boolean {
  return /^gemini-3\.8-live/.test(model.trim());
}

/** Only the Extended Thinking variant accepts `thinkingConfig` in setup. */
export function geminiLiveModelSupportsThinkingConfig(model: string): boolean {
  return /^gemini-3\.8-live-extended-thinking/.test(model.trim());
}

export type GeminiThinkingLevel = "low" | "medium" | "high";

/** `MINIMAL` is not supported on 3.8 Live Extended Thinking; empty = model default. */
export function parseGeminiThinkingLevel(raw: string): GeminiThinkingLevel | undefined {
  const value = raw.trim().toLowerCase();
  return value === "low" || value === "medium" || value === "high" ? value : undefined;
}

/** Browser thinking level. Empty: `low` on a model that needs a level (Extended Thinking), else the model default. */
export const GEMINI_LIVE_THINKING_LEVEL = parseGeminiThinkingLevel(envTrim("GEMINI_LIVE_THINKING_LEVEL"));
/** Phone defaults to `low` — background reasoning adds latency a caller hears. */
export const GEMINI_LIVE_PHONE_THINKING_LEVEL: GeminiThinkingLevel =
  parseGeminiThinkingLevel(envTrim("GEMINI_LIVE_PHONE_THINKING_LEVEL")) ??
  GEMINI_LIVE_THINKING_LEVEL ??
  "low";

/**
 * Optional `scheduling` on async function responses (`WHEN_IDLE` | `INTERRUPT` | `SILENT`).
 * Extended Thinking rejects scheduling, so this is opt-in for models that accept it.
 */
export const GEMINI_LIVE_RESULT_SCHEDULING = (() => {
  const value = envTrim("GEMINI_LIVE_RESULT_SCHEDULING").toUpperCase();
  return value === "WHEN_IDLE" || value === "INTERRUPT" || value === "SILENT" ? value : undefined;
})();

/** True when this process runs the native async-tool voice path (Gemini 3.8 Live). */
export const VOICE_NATIVE_ASYNC_TOOLS =
  VOICE_S2S_PROVIDER === "gemini_live" && geminiLiveModelUsesAsyncTools(GEMINI_LIVE_MODEL);

/** gpt-realtime-2 internal reasoning; OpenAI recommends `low` for production voice agents. */
export const OPENAI_REALTIME_REASONING_EFFORT = envTrim(
  "OPENAI_REALTIME_REASONING_EFFORT",
  "low",
);

/** PSTN turn detection: semantic_vad (default) or server_vad — see OpenAI Realtime VAD guide. */
export type PhoneVadMode = "semantic_vad" | "server_vad";
export type PhoneVadEagerness = "low" | "medium" | "high" | "auto";

function parsePhoneVadMode(raw: string): PhoneVadMode {
  return raw === "server_vad" ? "server_vad" : "semantic_vad";
}

function parsePhoneVadEagerness(raw: string): PhoneVadEagerness {
  if (raw === "medium" || raw === "high" || raw === "auto") return raw;
  return "low";
}

/** Default server_vad — predictable ~500ms silence; semantic_vad is opt-in (see eagerness). */
export const PHONE_VAD_MODE = parsePhoneVadMode(envTrim("VOICE_PHONE_VAD_MODE", "server_vad"));
/** semantic_vad only: `low` waits longer before end-of-turn; use `high` when optimizing latency. */
export const PHONE_VAD_EAGERNESS = parsePhoneVadEagerness(
  envTrim("VOICE_PHONE_VAD_EAGERNESS", "high"),
);
/** server_vad only: OpenAI default is 500ms; raise on noisy PSTN lines. */
export const PHONE_VAD_SILENCE_MS = Number(envTrim("VOICE_PHONE_VAD_SILENCE_MS", "500"));
export const PHONE_VAD_THRESHOLD = Number(envTrim("VOICE_PHONE_VAD_THRESHOLD", "0.62"));

export const JOSHU_IDENTITY = resolvedIdentity;

export const HERMES_API_BASE_URL = envTrim("HERMES_API_BASE_URL", "http://127.0.0.1:8642");
export const HERMES_API_KEY = envTrim("HERMES_API_KEY") || envTrim("API_SERVER_KEY");
/** Match JOSHU_OPENROUTER_DEFAULT_MODEL in src/joshuOpenRouterDefaults.ts */
export const HERMES_MODEL = envTrim("JOSHU_HERMES_MODEL", "deepseek/deepseek-v4.1-flash-1017");

export const MEDIA_STREAM_SECRET =
  envTrim("TWILIO_MEDIA_STREAM_SECRET") ||
  envTrim("JOSHU_WEB_VOICE_TOKEN") ||
  envTrim("HERMES_API_KEY") ||
  envTrim("API_SERVER_KEY");

export const WEB_VOICE_ENABLED =
  envTrim("JOSHU_WEB_VOICE_ENABLED", "true").toLowerCase() !== "false";

export const WEB_SYSTEM_PROMPT = envTrim(
  "JOSHU_WEB_VOICE_SYSTEM_PROMPT",
  buildVoiceSystemPrompt(resolvedIdentity, "web", { nativeAsyncTools: VOICE_NATIVE_ASYNC_TOOLS }),
);

/**
 * Voice prompt of a surface for one session. While switch `JOSHU_OWNER_PROJECTS` is on, the native
 * prompt has the rules of capability voice-scribe. A prompt set in the env wins, as before.
 */
export function voiceSystemPromptFor(surface: "web" | "phone", ownerProjects: boolean): string {
  if (surface === "web") {
    if (!ownerProjects || envTrim("JOSHU_WEB_VOICE_SYSTEM_PROMPT")) return WEB_SYSTEM_PROMPT;
  } else if (!ownerProjects || envTrim("TWILIO_PHONE_SYSTEM_PROMPT")) {
    return PHONE_SYSTEM_PROMPT;
  }
  return buildVoiceSystemPrompt(resolvedIdentity, surface, {
    nativeAsyncTools: VOICE_NATIVE_ASYNC_TOOLS,
    ownerProjects: true,
  });
}

export function geminiLiveConfigured(): boolean {
  return Boolean(resolveGeminiApiKey());
}

export function voiceS2sApiConfigured(): boolean {
  return VOICE_S2S_PROVIDER === "gemini_live" ? geminiLiveConfigured() : Boolean(OPENAI_API_KEY);
}

export function webVoiceConfigured(): boolean {
  if (!WEB_VOICE_ENABLED) return false;
  return Boolean(voiceS2sApiConfigured()) && Boolean(HERMES_API_KEY) && Boolean(MEDIA_STREAM_SECRET);
}

export function webRealtimeEnabled(): boolean {
  return MODE === "realtime_s2s" && webVoiceConfigured();
}

/** Speech-to-speech enabled for phone and browser (OpenAI or Gemini Live). */
export function voiceEnabled(): boolean {
  if (MODE !== "realtime_s2s" || !HERMES_API_KEY) return false;
  return voiceS2sApiConfigured();
}

/** @deprecated Use voiceEnabled() */
export function speechToSpeechEnabled(): boolean {
  return voiceEnabled();
}

/*
 * Handler-owned progress ticks — legacy tool path only (OpenAI Realtime, Gemini 3.1).
 * The native async path (Gemini 3.8) lets the model narrate waits itself.
 */
/** Delay after the initial "checking" ack finishes before first progress line (default 10s). */
export const HERMES_PROGRESS_FIRST_DELAY_MS = Number(
  envTrim("VOICE_HERMES_PROGRESS_FIRST_DELAY_MS", "10000"),
);
/** Gap between progress lines — measured from end of previous phrase (default 10s). */
export const HERMES_PROGRESS_INTERVAL_MS = Number(
  envTrim("VOICE_HERMES_PROGRESS_INTERVAL_MS", "10000"),
);
/** Extra buffer after response.done so Twilio can finish playing audio (default 2s). */
export const HERMES_PROGRESS_POST_SPEECH_MS = Number(
  envTrim("VOICE_HERMES_PROGRESS_POST_SPEECH_MS", "2000"),
);
/** Max progress ticks before a long-wait message (default 12). */
export const HERMES_PROGRESS_MAX_TICKS = Number(envTrim("VOICE_HERMES_PROGRESS_MAX_TICKS", "12"));

export const PHONE_SYSTEM_PROMPT = envTrim(
  "TWILIO_PHONE_SYSTEM_PROMPT",
  buildVoiceSystemPrompt(resolvedIdentity, "phone", { nativeAsyncTools: VOICE_NATIVE_ASYNC_TOOLS }),
);

/**
 * `think` time budget (native path). Past it the model says it is still
 * working and the answer is spoken when it lands — or, after a hang-up,
 * delivered by Joshu's owner outbox. While switch `JOSHU_OWNER_PROJECTS` is on,
 * a think call past the budget becomes a task instead, on the phone and in
 * jChat (change owner-projects, capability voice-scribe).
 */
export const VOICE_THINK_BUDGET_MS = 10_000;

/** Call-gate passphrase: Telephone app override, then TWILIO_THINK_PASSWORD. */
export { resolveTwilioThinkPassword } from "./thinkPassword.js";

/** Human-readable reasons when speech-to-speech is off (startup logs). */
export function speechToSpeechDisableReasons(): string[] {
  const reasons: string[] = [];
  if (MODE !== "realtime_s2s") {
    reasons.push(`JOSHU_VOICE_MODE=${MODE || "(unset)"} (need realtime_s2s)`);
  }
  if (VOICE_S2S_PROVIDER === "gemini_live") {
    if (!geminiLiveConfigured()) {
      reasons.push("GEMINI_API_KEY missing (JOSHU_VOICE_PROVIDER=gemini_live)");
    }
  } else if (!OPENAI_API_KEY) {
    reasons.push("OPENAI_API_KEY missing (or VOICE_TOOLS_OPENAI_KEY in ~/.hermes/.env)");
  }
  if (!HERMES_API_KEY) reasons.push("HERMES_API_KEY missing");
  return reasons;
}

export function webVoiceDisableReasons(): string[] {
  const reasons: string[] = [];
  if (!WEB_VOICE_ENABLED) reasons.push("JOSHU_WEB_VOICE_ENABLED=false");
  if (!voiceS2sApiConfigured()) {
    if (VOICE_S2S_PROVIDER === "gemini_live") {
      reasons.push("GEMINI_API_KEY missing");
    } else {
      reasons.push("OPENAI_API_KEY missing");
    }
  }
  if (!HERMES_API_KEY) reasons.push("HERMES_API_KEY missing");
  if (!MEDIA_STREAM_SECRET) reasons.push("voice WSS token missing");
  return reasons;
}
