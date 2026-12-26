/**
 * Native async-tool path (Gemini 3.8 Live), shared by phone and browser sessions.
 *
 * The voice model calls `think` (a quick answer about the owner) or `start_task` (a task)
 * as NON_BLOCKING tools and keeps the conversation going. This module runs
 * the tool and builds the function response the model then speaks — replacing the
 * legacy wait lines, progress ticks, silent acks, and injected results.
 */

import { runJoshuThink, speakableWithLinksTexted, type ThinkParams, type VoiceTaskParams } from "./brainThink.js";
import { VOICE_THINK_BUDGET_MS } from "./config.js";
import {
  runTaskChannel,
  runTaskStatus,
  startVoiceOwnerTask,
  TASK_CHANNEL_TOOL_NAME,
  TASK_STATUS_TOOL_NAME,
  voiceChannelRequestOf,
  voiceTaskObjective,
  type OwnerProjectsVoiceContext,
} from "./ownerProjects.js";

/** Tools the native runner owns (dictation / open_desktop / app tools stay session-local). */
export const NATIVE_JOB_TOOL_NAMES: ReadonlySet<string> = new Set(["think", "start_task", TASK_CHANNEL_TOOL_NAME, TASK_STATUS_TOOL_NAME]);

/**
 * `start_task` makes a task through the Joshu task API, a think call past the budget becomes a
 * task (change owner-projects), and `task_channel` records a channel that the owner named for a
 * task on a phone call (change owner-direct-channels). `ownerProjects` is the context of the talk,
 * and `sendBy` is the `send_by` argument of `start_task` on the phone.
 */
export type NativeToolRequest =
  | { kind: "think"; think: ThinkParams; ownerProjects: OwnerProjectsVoiceContext; budgetMs?: number }
  | { kind: "start_task"; task: VoiceTaskParams; ownerProjects: OwnerProjectsVoiceContext; sendBy?: unknown }
  | { kind: "task_channel"; args: Record<string, unknown>; ownerProjects: OwnerProjectsVoiceContext }
  | { kind: "task_status"; args: Record<string, unknown> };

export type NativeToolOutcome = {
  /** Function response for `sendFunctionResult`. */
  result: Record<string, unknown>;
  /** Unprocessed answer text (screen transcript, or texting after a phone hang-up). */
  rawText: string;
  source: "hermes" | "task" | "error";
};

const RELAY_EXACT =
  "Keep every time, price, and name exactly as given. Do not add details that are not in the answer.";

/** How the model should voice a think result on this surface. */
function thinkRelayInstruction(presentation: ThinkParams["presentation"]): string {
  if (presentation === "screen") {
    return `The full answer is already on the owner's screen. Speak a brief 1–3 sentence summary. ${RELAY_EXACT}`;
  }
  return `Relay this answer to the caller in plain, natural speech — they have no screen. ${RELAY_EXACT}`;
}

function errorOutcome(message: string): NativeToolOutcome {
  return {
    result: {
      status: "error",
      error: message.slice(0, 300),
      instruction:
        "Tell the owner briefly that you couldn't finish that just now. Do not read out technical details.",
    },
    rawText: "",
    source: "error",
  };
}

/**
 * Run one native tool call.
 * @param isDetached phone only — the caller hung up; skip speech post-processing
 *   (the session texts `rawText` instead, so links must not be texted twice).
 */
export async function runNativeVoiceTool(
  request: NativeToolRequest,
  isDetached: () => boolean = () => false,
): Promise<NativeToolOutcome> {
  if (request.kind === "task_status") {
    const result = await runTaskStatus(request.args);
    return { result, rawText: "", source: result.status === "done" ? "task" : "error" };
  }
  if (request.kind === "task_channel") {
    const result = await runTaskChannel(request.ownerProjects, request.args);
    return { result, rawText: "", source: result.status === "recorded" ? "task" : "error" };
  }
  if (request.kind === "start_task") {
    const task = request.task;
    const started = await startVoiceOwnerTask(request.ownerProjects, {
      title: task.title?.trim() || "",
      objective: task.objective,
      userQuote: task.userQuote,
      requestId: task.jobId,
      sendBy: voiceChannelRequestOf(request.sendBy),
    });
    return { result: started.result, rawText: started.spoken, source: started.ok ? "task" : "error" };
  }
  // A think call in an app has no time budget: the owner waits for the answer on the screen.
  if (!request.think.appContext) {
    return runThinkWithinBudget(request.think, request.ownerProjects, request.budgetMs ?? VOICE_THINK_BUDGET_MS, isDetached);
  }
  try {
    return await answeredOutcome(request.think, await runJoshuThink(request.think), isDetached);
  } catch (error) {
    return errorOutcome(error instanceof Error ? error.message : String(error));
  }
}

/** The result of a think call that Hermes answered. */
async function answeredOutcome(params: ThinkParams, answer: string, isDetached: () => boolean): Promise<NativeToolOutcome> {
  // Links cannot be spoken: Joshu texts them and returns speakable text.
  const spoken = params.presentation !== "screen" && !isDetached() ? await speakableWithLinksTexted(answer) : answer;
  return {
    result: { status: "done", source: "hermes", answer: spoken, instruction: thinkRelayInstruction(params.presentation) },
    rawText: answer,
    source: "hermes",
  };
}

/** The title of a task that a slow think call becomes: the words of the owner, or the intent. */
export function thinkTaskTitle(params: Pick<ThinkParams, "userQuote" | "intent">): string {
  const quote = params.userQuote?.trim().replace(/\s+/g, " ") ?? "";
  if (quote) return quote.length > 100 ? `${quote.slice(0, 97)}...` : quote;
  return params.intent.replace(/_/g, " ").trim() || "Request from a call";
}

/** Extra wait for a think call about a task that exists, past the voice time budget. */
const FOLLOW_UP_EXTRA_MS = 15_000;

/** A think call about a task that exists: its status, an answer to its question, or a change. */
export function isTaskFollowUp(params: Pick<ThinkParams, "intent">): boolean {
  return /follow|status|task_|check/i.test(String(params.intent ?? ""));
}

/**
 * A think call gets the voice time budget. Within it, the answer comes back as usual. Past it, the
 * think request is dropped and a task starts with the words of the owner, so the voice agent can
 * say that it started on it and keep talking (capability voice-scribe).
 */
async function runThinkWithinBudget(
  params: ThinkParams,
  ctx: OwnerProjectsVoiceContext,
  budgetMs: number,
  isDetached: () => boolean,
): Promise<NativeToolOutcome> {
  const local = new AbortController();
  const onOuterAbort = (): void => local.abort();
  params.signal?.addEventListener("abort", onOuterAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const think = runJoshuThink({ ...params, signal: local.signal }).then(
      (answer) => ({ kind: "done" as const, answer }),
      (error: unknown) => ({ kind: "error" as const, error }),
    );
    const raced = await Promise.race([
      think,
      new Promise<{ kind: "budget" }>((resolve) => {
        timer = setTimeout(() => resolve({ kind: "budget" }), budgetMs);
      }),
    ]);
    if (raced.kind === "error") {
      const error = raced.error;
      return errorOutcome(error instanceof Error ? error.message : String(error));
    }
    if (raced.kind === "done") return await answeredOutcome(params, raced.answer, isDetached);
    // A follow-up on a task that exists (its status, an answer, a change) never becomes a new task:
    // it waits a little longer, and past that the voice agent answers from the list in its context.
    if (isTaskFollowUp(params)) {
      const late = await Promise.race([
        think,
        new Promise<{ kind: "budget" }>((resolve) => {
          timer = setTimeout(() => resolve({ kind: "budget" }), FOLLOW_UP_EXTRA_MS);
        }),
      ]);
      if (late.kind === "done") return await answeredOutcome(params, late.answer, isDetached);
      local.abort();
      return {
        result: {
          status: "slow",
          instruction:
            "The lookup took too long. Answer from the list of projects and tasks in your context, in your own words, and do not start a task for it.",
        },
        rawText: "",
        source: "error",
      };
    }
    // Past the budget: drop the think request and start a task with the words of the owner.
    local.abort();
    const started = await startVoiceOwnerTask(
      ctx,
      {
        title: thinkTaskTitle(params),
        objective: voiceTaskObjective(params.summary, params.userQuote),
        requestId: params.jobId,
      },
      { reason: "think_budget" },
    );
    return { result: started.result, rawText: started.spoken, source: started.ok ? "task" : "error" };
  } finally {
    if (timer) clearTimeout(timer);
    params.signal?.removeEventListener("abort", onOuterAbort);
  }
}
