import { HERMES_API_BASE_URL, HERMES_API_KEY, HERMES_MODEL } from "./config.js";
import { buildThinkSystemPrompt, resolveJoshuIdentity } from "./joshuIdentity.js";
import { fetchProjectBlock, projectBlockContext } from "./ownerProjects.js";
import type { DesktopSurfaceAction } from "./voiceSurfaceSync.js";
import { ownerTextVerb } from "./gate/settings.js";
import {
  buildAppAgentSessionKey,
  buildEmbeddedAppThinkMessages,
  drainAppGuiActionsFromJoshu,
  type AppGuiActionWire,
  type EmbeddedAppSurfaceContext,
} from "./voiceAppContext.js";

export type ChatMessage = { role: "system" | "user" | "assistant"; content: string };

export type ThinkParams = {
  callSid: string;
  jobId: string;
  intent: string;
  summary: string;
  userQuote?: string;
  signal?: AbortSignal;
  /** Stream brain tokens to browser chat UI. */
  onDelta?: (delta: string) => void;
  /** Present app/file on the ArozOS desktop (Hermes desktop_open tool). */
  onDesktopAction?: (action: DesktopSurfaceAction) => void;
  /** Execute app_gui_action results in the embedded app shell. */
  onAppAction?: (action: AppGuiActionWire) => void;
  /** Embedded app context — aligns Hermes session + prompts with AG-UI chat. */
  appContext?: EmbeddedAppSurfaceContext;
  /** screen = rich markdown for UI; phone = plain speakable text. */
  presentation?: "screen" | "phone";
  /**
   * Switch `JOSHU_OWNER_PROJECTS` is on (change owner-projects): no realtime-goal broker; the
   * think call gets the project block and the think rules of capability voice-scribe.
   */
  ownerProjects?: boolean;
};

const identity = resolveJoshuIdentity();

const JOSHU_API_BASE = (process.env.JOSHU_API_BASE_URL ?? "http://127.0.0.1:8788/joshu").replace(/\/+$/, "");

/** First non-empty trimmed quote from Realtime tool args, STT pending, or transcript. */
export function resolveThinkUserQuote(...candidates: Array<string | undefined | null>): string | undefined {
  for (const c of candidates) {
    const t = typeof c === "string" ? c.trim() : "";
    if (t) return t;
  }
  return undefined;
}

/**
 * Hermes user message for a voice `think` turn.
 * Always includes Intent + Conversation summary; includes `User said:` whenever we have a
 * verbatim STT / tool quote so Langfuse trace roots show the owner's words (not only the
 * Realtime paraphrase).
 */
export function buildThinkUserMessage(params: {
  intent: string;
  summary: string;
  userQuote?: string;
}): string {
  const lines = [
    `Intent: ${params.intent}`,
    `Conversation summary: ${params.summary}`,
  ];
  const quote = resolveThinkUserQuote(params.userQuote);
  if (quote) lines.push(`User said: ${quote}`);
  return lines.join("\n");
}

export type VoiceThreadOrigin = {
  channel: "browser_voice" | "pstn_voice";
  sessionKey: string;
  sessionId: string;
  messageId: string;
  appId?: string;
};

/** Identifies a voice surface to the goal broker (same keys for think, start_task, context). */
export type VoiceSurfaceRef = {
  callSid: string;
  /** Per-request id (think job / start_task call) — broker idempotency key. */
  jobId: string;
  presentation?: "screen" | "phone";
  appContext?: EmbeddedAppSurfaceContext;
};

/**
 * Broker origin for a voice request. PSTN uses one owner trunk (`pstn:owner`) so
 * queued work and callbacks follow the owner across calls; browser voice uses the
 * same session key as the chat surface it is attached to.
 */
export function buildVoiceOrigin(ref: VoiceSurfaceRef): VoiceThreadOrigin {
  const appCtx = ref.appContext;
  const forScreen = ref.presentation === "screen";
  const sessionKey = appCtx
    ? buildAppAgentSessionKey(appCtx.appId, appCtx.threadId)
    : `joshu-hermes-chat:${ref.callSid}`;
  return {
    channel: forScreen ? "browser_voice" : "pstn_voice",
    sessionKey: forScreen ? sessionKey : "pstn:owner",
    sessionId: appCtx?.threadId ?? ref.callSid,
    messageId: ref.jobId,
    ...(appCtx?.appId ? { appId: appCtx.appId } : {}),
  };
}

/** POST to an internal realtime-goals endpoint (voice-realtime → Joshu, localhost + service key). */
async function postRealtimeGoals(path: string, body: unknown, timeoutMs: number): Promise<Response> {
  return fetch(`${JOSHU_API_BASE}/api/realtime-goals/${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${HERMES_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

async function fetchBrokerContext(origin: VoiceThreadOrigin): Promise<string | undefined> {
  try {
    // The turn answers the owner: the context can carry the setup mention (change owner-setup-board).
    const res = await postRealtimeGoals("context", { origin, setupMention: true }, 5_000);
    if (!res.ok) return undefined;
    const json = (await res.json()) as { context?: string | null };
    return typeof json.context === "string" && json.context.trim() ? json.context : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Broker snapshot (active, blocked, recently finished background work) framed for the
 * voice model. Native path: the model answers "how's that going?" from it and knows
 * not to re-queue work that is already running.
 */
export async function fetchVoiceSessionContext(ref: VoiceSurfaceRef): Promise<string | undefined> {
  const context = await fetchBrokerContext(buildVoiceOrigin(ref));
  if (!context) return undefined;
  return `[Background work context — for your awareness. Mention results marked NOT yet heard briefly once; read the rest only if the owner asks]\n${context}`;
}

async function recordVoiceThreadBox(origin: VoiceThreadOrigin, text: string): Promise<void> {
  try {
    await postRealtimeGoals("thread/box", { origin, text, source: "hermes" }, 5_000);
  } catch {
    /* fail open */
  }
}

export type VoiceTaskParams = VoiceSurfaceRef & {
  title?: string;
  objective: string;
  userQuote?: string;
};

export type VoiceTaskResult =
  | { ok: true; goalId: string; reply: string }
  | { ok: false; error: string };

/**
 * `start_task`: queue long work as a durable background goal. The voice model already
 * decided this is long, so it goes straight to broker `defer` instead of back through
 * the classifier. Text carries the same Intent / User said shape as think, so the
 * worker and Langfuse see the owner's words.
 */
export async function startVoiceTask(params: VoiceTaskParams): Promise<VoiceTaskResult> {
  const text = buildThinkUserMessage({
    intent: params.title?.trim() || "background task",
    summary: params.objective,
    userQuote: params.userQuote,
  });
  try {
    const res = await postRealtimeGoals(
      "defer",
      { origin: buildVoiceOrigin(params), text, title: params.title?.trim() || undefined },
      10_000,
    );
    const json = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      goalId?: string;
      reply?: string;
      error?: string;
    };
    if (!res.ok || !json.ok || !json.goalId) {
      return { ok: false, error: json.error ?? `defer HTTP ${res.status}` };
    }
    return { ok: true, goalId: json.goalId, reply: json.reply ?? "Queued." };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

async function drainDesktopActionsFromJoshu(sessionKey: string): Promise<DesktopSurfaceAction[]> {
  try {
    const url = `${JOSHU_API_BASE}/api/desktop-actions/drain?sessionKey=${encodeURIComponent(sessionKey)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(5_000) });
    if (!res.ok) return [];
    const json = (await res.json()) as { actions?: DesktopSurfaceAction[] };
    return Array.isArray(json.actions) ? json.actions : [];
  } catch {
    return [];
  }
}

function parseSseEvent(raw: string): { name: string; data: string } {
  let name = "message";
  let data = "";
  for (const line of raw.split("\n")) {
    if (line.startsWith("event:")) name = line.slice(6).trim();
    else if (line.startsWith("data:")) data += line.slice(5).trim();
  }
  return { name, data };
}

/** Where a think answer came from: the goal broker's quick routed reply, or Hermes. */
export type ThinkResult = { text: string; source: "broker" | "hermes" };

/**
 * Hermes session of one think call on a call (change hermes-v0234-upgrade). Since v0.23 the
 * api_server of Hermes runs the calls of one session one after another, and an aborted request
 * does not stop its run. A call cancels a think and starts the next one, so with one session per
 * call the next answer would wait for the old run. Each think call gets its own session; the
 * summary in the think message carries what was said on the call.
 */
export function phoneThinkSessionId(params: Pick<ThinkParams, "callSid" | "jobId">): string {
  return `${params.callSid}:${params.jobId}`;
}

export async function runJoshuThink(params: ThinkParams): Promise<string> {
  return (await runJoshuThinkDetailed(params)).text;
}

export async function runJoshuThinkDetailed(params: ThinkParams): Promise<ThinkResult> {
  const base = HERMES_API_BASE_URL.replace(/\/+$/, "");
  const appCtx = params.appContext;
  const hermesSessionId = appCtx?.threadId ?? phoneThinkSessionId(params);
  const sessionKey = appCtx
    ? buildAppAgentSessionKey(appCtx.appId, appCtx.threadId)
    : `joshu-hermes-chat:${params.callSid}`;
  const voiceThinkKey = `voice-think:${params.callSid}:${params.jobId}`;
  const forScreen = params.presentation === "screen";
  const voiceOrigin = buildVoiceOrigin(params);
  const ownerText =
    resolveThinkUserQuote(params.userQuote) ||
    [params.intent, params.summary].filter(Boolean).join("\n");
  // Same structured payload Hermes sees — Realtime paraphrases alone look vague to
  // the goal classifier (canary PSTN flight booking passed at 0.62 vs SMS queue 0.90).
  const brokerText = buildThinkUserMessage({
    intent: params.intent,
    summary: params.summary,
    userQuote: params.userQuote,
  });

  if (brokerText.trim() && !params.ownerProjects) {
    try {
      const admission = await postRealtimeGoals(
        "route",
        { origin: voiceOrigin, text: brokerText },
        10_000,
      );
      if (admission.ok) {
        const result = (await admission.json()) as {
          action?: string;
          text?: string;
        };
        if (result.action === "reply" && result.text) {
          if (forScreen) params.onDelta?.(result.text);
          return { text: result.text, source: "broker" };
        }
      }
    } catch (error) {
      console.warn(
        `[voice-think] realtime goal admission failed open: ${(error as Error).message}`,
      );
    }
  }

  // Switch on: the project block replaces the broker snapshot (capability voice-scribe).
  const brokerContext = params.ownerProjects
    ? projectBlockContext(await fetchProjectBlock())
    : await fetchBrokerContext(voiceOrigin);
  const messages: ChatMessage[] = [
    {
      role: "system",
      content: buildThinkSystemPrompt(identity, forScreen ? "screen" : "phone", {
        ownerProjects: params.ownerProjects === true,
      }),
    },
    ...(brokerContext ? [{ role: "system" as const, content: brokerContext }] : []),
    ...(appCtx ? buildEmbeddedAppThinkMessages(appCtx) : []),
    {
      role: "user",
      content: buildThinkUserMessage({
        intent: params.intent,
        summary: params.summary,
        userQuote: params.userQuote,
      }),
    },
  ];

  const res = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${HERMES_API_KEY}`,
      "Content-Type": "application/json",
      "X-Hermes-Session-Id": hermesSessionId,
      "X-Hermes-Session-Key": sessionKey,
    },
    body: JSON.stringify({
      model: HERMES_MODEL,
      messages,
      stream: true,
    }),
    signal: params.signal ?? AbortSignal.timeout(600_000),
  });

  if (!res.ok || !res.body) {
    throw new Error(`Joshu think failed: ${res.status} ${await res.text().catch(() => "")}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let finalText = "";

  const flushDesktopActions = async (): Promise<void> => {
    if (!params.onDesktopAction) return;
    const keys = [sessionKey, voiceThinkKey];
    if (appCtx) keys.push(`joshu-hermes-chat:${appCtx.threadId}`);
    const seen = new Set<string>();
    for (const key of keys) {
      const actions = await drainDesktopActionsFromJoshu(key);
      for (const action of actions) {
        const sig = `${action.kind}:${action.target}`;
        if (seen.has(sig)) continue;
        seen.add(sig);
        params.onDesktopAction(action);
      }
    }
  };

  const flushAppGuiActions = async (): Promise<void> => {
    if (!params.onAppAction || !appCtx) return;
    const keys = [
      sessionKey,
      `joshu-hermes-chat:${appCtx.threadId}`,
      voiceThinkKey,
      `joshu-hermes-chat:${params.callSid}`,
    ];
    const seen = new Set<string>();
    for (const key of keys) {
      const actions = await drainAppGuiActionsFromJoshu(key);
      for (const action of actions) {
        const sig = `${action.appId}:${action.action}:${JSON.stringify(action.args ?? {})}`;
        if (seen.has(sig)) continue;
        seen.add(sig);
        params.onAppAction(action);
      }
    }
  };

  const flushSurfaceActions = async (): Promise<void> => {
    await flushDesktopActions();
    await flushAppGuiActions();
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const parts = buffer.split("\n\n");
    buffer = parts.pop() ?? "";

    for (const raw of parts) {
      const event = parseSseEvent(raw);
      if (!event.data || event.data === "[DONE]") continue;

      if (event.name === "hermes.tool.progress" || event.name === "claude.tool.progress") {
        try {
          const parsed = JSON.parse(event.data) as { tool?: string; status?: string };
          const toolName = parsed.tool?.replace(/^.*\./, "") ?? "";
          if (toolName === "desktop_open" && parsed.status === "completed") {
            await flushSurfaceActions();
          }
          if (toolName === "app_gui_action" && parsed.status === "completed") {
            await flushAppGuiActions();
          }
        } catch {
          /* ignore */
        }
        continue;
      }

      if (!event.data.startsWith("{")) continue;
      try {
        const json = JSON.parse(event.data) as {
          choices?: Array<{ delta?: { content?: string } }>;
        };
        const delta = json.choices?.[0]?.delta?.content ?? "";
        if (delta) {
          finalText += delta;
          params.onDelta?.(delta);
        }
      } catch {
        /* ignore malformed SSE */
      }
    }
  }

  await flushSurfaceActions();

  const name = identity.name;
  const spoken = finalText.trim() || `(No response from ${name}.)`;
  // Switch on: the pass over the transcript writes the talk to the owner message record instead.
  if (!params.ownerProjects) await recordVoiceThreadBox(voiceOrigin, spoken);
  return { text: spoken, source: "hermes" };
}

async function postOwnerText(
  body: { text: string; mode: "links" | "full" },
): Promise<{ texted?: boolean; spoken?: string } | undefined> {
  try {
    const res = await postRealtimeGoals("voice/owner-text", body, 15_000);
    if (!res.ok) return undefined;
    return (await res.json()) as { texted?: boolean; spoken?: string };
  } catch {
    return undefined;
  }
}

const URL_IN_TEXT = /https?:\/\/\S+/i;

/**
 * Phone answers cannot carry links. Joshu texts them to the owner and returns
 * the answer rewritten for speech (links removed, honest "I texted it" note).
 */
export async function speakableWithLinksTexted(text: string): Promise<string> {
  if (!URL_IN_TEXT.test(text)) return text;
  const result = await postOwnerText({ text, mode: "links" });
  if (result?.spoken?.trim()) return result.spoken;
  // Joshu unreachable: still never read a URL aloud or claim it was sent.
  return `${text.replace(/https?:\/\/\S+/gi, "").trim()}\n\nI couldn't ${ownerTextVerb()} you the link just now.`;
}

/** Text a finished answer to the owner after they hung up mid-think. */
export async function textAnswerToOwner(text: string): Promise<boolean> {
  const result = await postOwnerText({
    text: `Here's the answer from our call:\n${text}`,
    mode: "full",
  });
  return result?.texted === true;
}

/** Something Joshu actually sent for the owner (see Joshu realtimeGoals/inlineJobs.ts). */
export type DeliveredFact = {
  what: "link" | "answer";
  via: "sms" | "email";
  ok: boolean;
  at: string;
  count?: number;
};

/** A phone think run by Joshu as an inline job (time-budgeted, survives hang-up). */
export type PhoneThinkJob = {
  jobId: string;
  status: "running" | "done" | "failed";
  source?: "broker" | "hermes";
  /** Speakable answer (links already texted) once claimed; raw while unclaimed. */
  answer?: string;
  error?: string;
  delivered: DeliveredFact[];
  /** Delivered by the owner outbox instead (the call could not take it). */
  deliveredElsewhere?: boolean;
  claimed?: boolean;
};

async function jobsRequest(path: string, init: { method?: "GET" | "POST"; body?: unknown; timeoutMs: number }): Promise<PhoneThinkJob> {
  const method = init.method ?? "GET";
  const res = await fetch(`${JOSHU_API_BASE}/api/realtime-goals/jobs${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${HERMES_API_KEY}`,
      ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
    },
    ...(method === "POST" ? { body: JSON.stringify(init.body ?? {}) } : {}),
    signal: AbortSignal.timeout(init.timeoutMs),
  });
  if (!res.ok) throw new Error(`jobs${path || ""} HTTP ${res.status}`);
  const json = (await res.json()) as Partial<PhoneThinkJob>;
  if (!json.jobId || !json.status) throw new Error("malformed job response");
  return { delivered: [], ...json } as PhoneThinkJob;
}

/**
 * Phone think through Joshu's inline jobs: routed by the goal broker, run by
 * Hermes, answered within `budgetMs` or reported as still running.
 */
export async function startPhoneThinkJob(params: ThinkParams, budgetMs: number): Promise<PhoneThinkJob> {
  return jobsRequest("", {
    method: "POST",
    timeoutMs: budgetMs + 15_000,
    body: {
      origin: buildVoiceOrigin(params),
      text: buildThinkUserMessage({ intent: params.intent, summary: params.summary, userQuote: params.userQuote }),
      title: resolveThinkUserQuote(params.userQuote)?.slice(0, 100) || params.intent,
      systemPrompt: buildThinkSystemPrompt(identity, "phone"),
      hermesSessionId: phoneThinkSessionId(params),
      hermesSessionKey: `joshu-hermes-chat:${params.callSid}`,
      presentation: "phone",
      budgetMs,
    },
  });
}

export function waitPhoneThinkJob(jobId: string, waitMs: number): Promise<PhoneThinkJob> {
  return jobsRequest(`/${encodeURIComponent(jobId)}?waitMs=${waitMs}`, { timeoutMs: waitMs + 10_000 });
}

/** The call is about to speak this answer (Joshu texts its links now). */
export function claimPhoneThinkJob(jobId: string): Promise<PhoneThinkJob> {
  return jobsRequest(`/${encodeURIComponent(jobId)}/claim`, { method: "POST", timeoutMs: 20_000, body: { presentation: "phone" } });
}

/** The caller hung up: Joshu delivers the answer through the owner outbox. */
export async function detachPhoneThinkJob(jobId: string): Promise<boolean> {
  try {
    await jobsRequest(`/${encodeURIComponent(jobId)}/detach`, { method: "POST", timeoutMs: 10_000 });
    return true;
  } catch {
    return false;
  }
}
