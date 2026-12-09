/**
 * Voice as a scribe (change owner-projects, capability voice-scribe).
 *
 * While switch `JOSHU_OWNER_PROJECTS` is on for the box, the voice agent starts a task with
 * `start_task` and keeps talking, a think call that passes the voice time budget becomes a task,
 * the opener and each think call get the project block, the owner can name a channel for a task on
 * a phone call (change owner-direct-channels), and a pass over the transcript after the talk makes
 * the tasks that the talk missed. While the switch
 * is off, nothing in this module runs, and the voice service keeps the paths of realtime goals.
 *
 * Every call to Joshu here fails open: the call goes on when Joshu is slow or unreachable.
 */
import { HERMES_API_KEY } from "./config.js";
import { readGateSettings } from "./gate/settings.js";

const JOSHU_API_BASE = (process.env.JOSHU_API_BASE_URL ?? "http://127.0.0.1:8788/joshu").replace(/\/+$/, "");

/** `start_task` answers the voice agent within this time, also when Joshu is still making the task. */
export const START_TASK_REPLY_MS = 900;
/** Upper limit for the task request itself. It keeps running after the voice agent got its answer. */
const START_TASK_REQUEST_MS = 20_000;
/** The project block for the opener and for each think call. */
export const PROJECT_BLOCK_TIMEOUT_MS = 1_500;
/** The full transcript of a talk, kept for the pass over the transcript. */
export const TRANSCRIPT_MAX_TURNS = 200;
export const TRANSCRIPT_MAX_CHARS = 40_000;
/** How long the switch state from Joshu stays fresh. */
const SWITCH_TTL_MS = 60_000;

export type VoiceTaskChannel = "voice" | "jchat_voice";

// ---------------------------------------------------------------------------
// Switch

let switchFromJoshu: { at: number; enabled: boolean } | undefined;
let switchOverride: boolean | undefined;

/** True when the env of the voice service turns the switch on. */
export function ownerProjectsEnvOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(1|true|yes|on)$/i.test(String(env.JOSHU_OWNER_PROJECTS ?? "").trim());
}

/**
 * The switch now, without waiting. Joshu is the source when the voice service has read its state
 * in the last minute, because the Joshu routes answer 404 while the switch is off there. Before the
 * first read, the env of the voice service decides.
 */
export function ownerProjectsOn(): boolean {
  if (switchOverride !== undefined) return switchOverride;
  if (switchFromJoshu && Date.now() - switchFromJoshu.at < SWITCH_TTL_MS * 3) return switchFromJoshu.enabled;
  return ownerProjectsEnvOn();
}

/** Read the switch from Joshu (GET /api/owner-projects/status). Keeps the old state on a failure. */
export async function refreshOwnerProjectsSwitch(timeoutMs = 2_000): Promise<boolean> {
  try {
    const res = await fetch(`${JOSHU_API_BASE}/api/owner-projects/status`, {
      headers: { Authorization: `Bearer ${HERMES_API_KEY}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.ok) {
      const json = (await res.json().catch(() => ({}))) as { enabled?: unknown };
      switchFromJoshu = { at: Date.now(), enabled: json.enabled === true };
    } else if (res.status === 404) {
      // An older Joshu without the route: the switch is off.
      switchFromJoshu = { at: Date.now(), enabled: false };
    }
  } catch {
    /* Joshu unreachable: keep the last state, or the env before the first read */
  }
  return ownerProjectsOn();
}

/** Read the switch from Joshu now and then each minute (the voice service calls this once at start). */
export function watchOwnerProjectsSwitch(intervalMs = SWITCH_TTL_MS): () => void {
  void refreshOwnerProjectsSwitch();
  const timer = setInterval(() => void refreshOwnerProjectsSwitch(), intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

/** Tests only: force the switch on or off (undefined goes back to Joshu and the env). */
export function setOwnerProjectsSwitchForTest(value: boolean | undefined): void {
  switchOverride = value;
  switchFromJoshu = undefined;
}

// ---------------------------------------------------------------------------
// Joshu task API

async function joshuRequest(
  path: string,
  init: { method?: "GET" | "POST"; body?: unknown; timeoutMs: number },
): Promise<{ status: number; json: Record<string, unknown> }> {
  const method = init.method ?? "GET";
  const res = await fetch(`${JOSHU_API_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${HERMES_API_KEY}`,
      ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
    },
    ...(method === "POST" ? { body: JSON.stringify(init.body ?? {}) } : {}),
    signal: AbortSignal.timeout(init.timeoutMs),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, json };
}

/** A task that a talk started. */
export type VoiceTaskRef = {
  taskId: string;
  title: string;
  project: string;
  projectName: string;
};

export type StartOwnerTaskInput = {
  title: string;
  objective: string;
  userQuote?: string;
  channel: VoiceTaskChannel;
  /** The chat of the talk: the call SID on a phone call, the jChat session in jChat. */
  chatId: string;
  /** One id for each request of the voice agent (Kanban idempotency key and message id of the origin). */
  requestId: string;
  /** The channel that the owner named for the task on the call (Joshu `namedChannel`). */
  namedChannel?: VoiceNamedChannel;
};

/**
 * The result of a task start. `warning` is set when the owner named a channel that is not set up on
 * the box: the task started without it.
 */
export type StartOwnerTaskResult = { ok: true; task: VoiceTaskRef; warning?: string } | { ok: false; error: string };

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** The objective of a task from a talk: what the voice agent wrote, then the words of the owner. */
export function voiceTaskObjective(objective: string, userQuote?: string): string {
  const goal = objective.trim();
  const quote = userQuote?.trim();
  if (!quote || goal.includes(quote)) return goal || quote || "";
  return `${goal}\n\nThe owner said on the call: "${quote}"`.trim();
}

/** POST /api/owner-projects/tasks for a request of the owner by voice. */
export async function startOwnerTask(input: StartOwnerTaskInput, timeoutMs = START_TASK_REQUEST_MS): Promise<StartOwnerTaskResult> {
  const title = input.title.trim() || input.userQuote?.trim().slice(0, 100) || "Request from a call";
  try {
    const { status, json } = await joshuRequest("/api/owner-projects/tasks", {
      method: "POST",
      timeoutMs,
      body: {
        title,
        objective: voiceTaskObjective(input.objective, input.userQuote),
        origin: { channel: input.channel, chatId: input.chatId, messageId: input.requestId },
        createdBy: "owner",
        idempotencyKey: `voice-task:${input.requestId}`,
        ...(input.namedChannel ? { namedChannel: input.namedChannel } : {}),
      },
    });
    const task = json.task as Record<string, unknown> | undefined;
    if (status >= 300 || json.ok !== true || !task || !text(task.taskId)) {
      return { ok: false, error: text(json.error) || `task API HTTP ${status}` };
    }
    const warning = text(task.namedChannelWarning);
    return {
      ok: true,
      task: {
        taskId: text(task.taskId),
        title: text(task.title) || title,
        project: text(task.project),
        projectName: text(task.projectName) || text(task.project),
      },
      ...(warning ? { warning } : {}),
    };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

// ---------------------------------------------------------------------------
// Named channel and route of a task (change owner-direct-channels)

/** A channel that the owner can name on a call: text, email, or a callback. */
export type VoiceNamedChannel = "sms" | "email" | "call";

/** What the voice agent passes: a channel, or "dont_call" for "don't call me". */
export type VoiceChannelRequest = VoiceNamedChannel | "dont_call";

/**
 * The first text channel of the channel order of the owner: the first of `sms` and `email`.
 * `settings` is what `readGateSettings` returns; a field that is missing falls back to the
 * channel choice, and then to `sms`.
 */
export function firstTextChannel(settings: unknown): "sms" | "email" {
  const s = (settings && typeof settings === "object" ? settings : {}) as Record<string, unknown>;
  if (Array.isArray(s.ownerChannelOrder)) {
    const first = s.ownerChannelOrder.find((c) => c === "sms" || c === "email");
    if (first === "sms" || first === "email") return first;
  }
  const choice = s.channelChoice ?? s.ownerChannelChoice;
  return choice === "email" ? "email" : "sms";
}

/** "Don't call me" becomes the first text channel of the order; the Telephone settings are read now. */
export function namedChannelFor(
  request: VoiceChannelRequest,
  readSettings: () => unknown = readGateSettings,
): VoiceNamedChannel {
  if (request !== "dont_call") return request;
  let settings: unknown;
  try {
    settings = readSettings();
  } catch {
    settings = undefined;
  }
  return firstTextChannel(settings);
}

/** A channel request from a tool argument, or undefined when the value is not one. */
export function voiceChannelRequestOf(value: unknown): VoiceChannelRequest | undefined {
  const raw = typeof value === "string" ? value.trim().toLowerCase().replace(/[\s-]+/g, "_") : "";
  if (raw === "sms" || raw === "text") return "sms";
  if (raw === "email" || raw === "call") return raw;
  if (raw === "dont_call" || raw === "don't_call" || raw === "no_call") return "dont_call";
  return undefined;
}

/** POST /api/owner-projects/tasks/:id/channel. A 409 means that the channel is not set up on the box. */
export async function recordTaskChannel(
  taskId: string,
  channel: VoiceNamedChannel,
  timeoutMs = 5_000,
): Promise<{ ok: true } | { ok: false; notSetUp: boolean; error: string }> {
  try {
    const { status, json } = await joshuRequest(`/api/owner-projects/tasks/${encodeURIComponent(taskId)}/channel`, {
      method: "POST",
      timeoutMs,
      body: { channel },
    });
    if (status < 300 && json.ok === true) return { ok: true };
    return { ok: false, notSetUp: status === 409, error: text(json.error) || `HTTP ${status}` };
  } catch (error) {
    return { ok: false, notSetUp: false, error: (error as Error).message };
  }
}

/** The route of a task that the owner outbox would use now (Joshu `GET .../tasks/:id/route`). */
export type TaskRoute = "callback" | "sms" | "email" | "slack" | "telegram" | "jchat" | "none";

const TASK_ROUTES: readonly TaskRoute[] = ["callback", "sms", "email", "slack", "telegram", "jchat", "none"];

/** GET /api/owner-projects/tasks/:id/route, or undefined when Joshu is slow, old, or fails. */
export async function fetchTaskRoute(taskId: string, timeoutMs: number): Promise<TaskRoute | undefined> {
  if (timeoutMs <= 0) return undefined;
  try {
    const { status, json } = await joshuRequest(`/api/owner-projects/tasks/${encodeURIComponent(taskId)}/route`, { timeoutMs });
    const route = text(json.route) as TaskRoute;
    return status < 300 && TASK_ROUTES.includes(route) ? route : undefined;
  } catch {
    return undefined;
  }
}

/** When the route is not known: the default of a task from a call, with the way out. */
export const UNKNOWN_ROUTE_PHRASE = "I'll call you back when it's done, or text you if you'd rather.";

/** What the voice agent tells the owner about how the result comes, for the route of the task. */
export function routePhrase(route: TaskRoute | undefined): string {
  switch (route) {
    case "callback":
      return "I'll call you back when it's done or if I need you, or text you if you'd rather.";
    case "sms":
      return "I'll text you when it's done or if I need you.";
    case "email":
      return "I'll email you when it's done or if I need you.";
    case undefined:
      return UNKNOWN_ROUTE_PHRASE;
    default:
      return "You'll get it in writing when it's done or if I need you.";
  }
}

/** The project block of the box (at most 4,000 characters), or undefined when Joshu is slow or off. */
export async function fetchProjectBlock(timeoutMs = PROJECT_BLOCK_TIMEOUT_MS): Promise<string | undefined> {
  try {
    const { status, json } = await joshuRequest("/api/owner-projects/block", { timeoutMs });
    if (status >= 300) return undefined;
    const block = text(json.text);
    return block || undefined;
  } catch {
    return undefined;
  }
}

/** The project block framed for the voice agent and for a think call. */
export function projectBlockContext(block: string | undefined): string | undefined {
  if (!block?.trim()) return undefined;
  return (
    "[Projects and tasks of the owner — use them to answer status questions, and never start a second task for work that already has one. Do not read this list aloud unless the owner asks]\n" +
    block.trim()
  );
}

// ---------------------------------------------------------------------------
// Tasks that one talk started

type StartedEntry = {
  requestId: string;
  title: string;
  task?: VoiceTaskRef;
  pending?: Promise<StartOwnerTaskResult>;
};

/** The tasks that one talk started, also those still being made when the voice agent got its answer. */
export class VoiceTaskLog {
  private readonly entries: StartedEntry[] = [];

  add(requestId: string, title: string, pending: Promise<StartOwnerTaskResult>): void {
    const entry: StartedEntry = { requestId, title, pending };
    this.entries.push(entry);
    void pending.then((out) => {
      if (out.ok) entry.task = out.task;
      entry.pending = undefined;
    });
  }

  /** The task of `taskId`, or the latest task of the talk when no id is given. */
  async resolve(taskId?: string): Promise<VoiceTaskRef | undefined> {
    const id = taskId?.trim();
    if (id) {
      for (const entry of this.entries) {
        if (entry.pending) await entry.pending.catch(() => undefined);
        if (entry.task?.taskId === id) return entry.task;
      }
      return { taskId: id, title: "", project: "", projectName: "" };
    }
    const latest = this.entries.at(-1);
    if (!latest) return undefined;
    if (latest.pending) await latest.pending.catch(() => undefined);
    return latest.task;
  }

  /** The ids of the tasks made so far, waiting a short time for the ones still being made. */
  async settled(waitMs = 3_000): Promise<{ taskIds: string[]; titles: string[]; requestIds: string[] }> {
    const pending = this.entries.flatMap((entry) => (entry.pending ? [entry.pending] : []));
    if (pending.length) {
      await Promise.race([Promise.allSettled(pending), new Promise((resolve) => setTimeout(resolve, waitMs).unref?.())]);
    }
    return {
      taskIds: this.entries.flatMap((entry) => (entry.task ? [entry.task.taskId] : [])),
      titles: this.entries.map((entry) => entry.task?.title || entry.title).filter(Boolean),
      requestIds: this.entries.map((entry) => entry.requestId),
    };
  }

  get size(): number {
    return this.entries.length;
  }
}

/** What the voice service knows about the talk while the switch is on. */
export type OwnerProjectsVoiceContext = {
  channel: VoiceTaskChannel;
  /** The chat of the talk (origin of its tasks). */
  chatId: string;
  /** One id for the talk (call SID or voice session id); the pass over the transcript uses it. */
  callId: string;
  tasks: VoiceTaskLog;
};

/**
 * The phone instruction after a task started (change owner-direct-channels, design decision 7):
 * no callback offer. `{route}` is the sentence of `routePhrase` for the route of the task.
 */
export const QUEUED_PHONE_INSTRUCTION =
  "Tell the owner in one short sentence that you started on it{project}, and say how the result comes: \"{route}\" Then keep the conversation going. " +
  "Do not offer a callback as a choice. If the owner names a channel for it later in the call (\"text me\", \"email me\", \"call me back\", \"don't call me\"), call task_channel, and say the channel only after it returns. " +
  "Never promise a channel that this result or task_channel did not record. Never wait on the work, and never say it is done.";
const QUEUED_SCREEN_INSTRUCTION =
  "Tell the owner in one short sentence that you started on it{project}, and that the result comes here in the chat. " +
  "Then keep the conversation going. Never wait on the work, and never say it is done.";

function projectPhrase(task?: VoiceTaskRef): string {
  const name = task?.projectName || task?.project;
  if (!name || name === "other") return "";
  return ` in project ${name}`;
}

/** The function result for the voice agent after a task started (or is still being made). */
export function queuedTaskResult(
  ctx: Pick<OwnerProjectsVoiceContext, "channel">,
  outcome: { task?: VoiceTaskRef; filing?: boolean; error?: string; route?: TaskRoute; warning?: string },
  reason?: "think_budget",
): Record<string, unknown> {
  const onPhone = ctx.channel === "voice";
  const template = onPhone ? QUEUED_PHONE_INSTRUCTION : QUEUED_SCREEN_INSTRUCTION;
  const prefix =
    reason === "think_budget"
      ? "The quick look took longer than a call can wait, so Joshu started a task for this request instead. "
      : "";
  const notSetUp = onPhone && outcome.warning
    ? ` The owner named a channel that is not set up on this box (${outcome.warning}) Tell the owner, and do not promise that channel.`
    : "";
  const instruction =
    prefix +
    template.replace("{project}", projectPhrase(outcome.task)).replace("{route}", routePhrase(outcome.route)) +
    notSetUp;
  return {
    status: "queued",
    ...(reason ? { reason } : {}),
    ...(outcome.task
      ? {
          task_id: outcome.task.taskId,
          title: outcome.task.title,
          project: outcome.task.projectName || outcome.task.project,
        }
      : {}),
    ...(onPhone ? { route: outcome.route ?? "unknown" } : {}),
    ...(outcome.filing
      ? {
          note: onPhone
            ? "Joshu is still filing the task. Its id comes later; task_channel without a task_id uses the latest task of this call."
            : "Joshu is still filing the task. Its id comes later.",
        }
      : {}),
    instruction,
  };
}

/**
 * Start a task for a request by voice and answer within `replyMs`. The task request keeps running
 * past that time; the task log keeps it, so a later `task_channel` and the pass over the transcript
 * still find it. On a phone call, the time that is left after the start reads the route of the task,
 * so that the voice agent can say how the result comes; without it, the agent says the default.
 */
export async function startVoiceOwnerTask(
  ctx: OwnerProjectsVoiceContext,
  input: { title: string; objective: string; userQuote?: string; requestId: string; sendBy?: VoiceChannelRequest },
  options: { replyMs?: number; reason?: "think_budget"; readSettings?: () => unknown } = {},
): Promise<{ result: Record<string, unknown>; ok: boolean; task?: VoiceTaskRef; spoken: string }> {
  const deadline = Date.now() + (options.replyMs ?? START_TASK_REPLY_MS);
  const { sendBy, ...rest } = input;
  // A named channel only counts on a phone call: a task from jChat comes back in jChat.
  const namedChannel = sendBy && ctx.channel === "voice" ? namedChannelFor(sendBy, options.readSettings) : undefined;
  const pending = startOwnerTask({
    ...rest,
    channel: ctx.channel,
    chatId: ctx.chatId,
    requestId: `${ctx.callId}:${input.requestId}`,
    ...(namedChannel ? { namedChannel } : {}),
  });
  ctx.tasks.add(`${ctx.callId}:${input.requestId}`, input.title || input.userQuote || "", pending);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const raced = await Promise.race([
    pending,
    new Promise<"filing">((resolve) => {
      timer = setTimeout(() => resolve("filing"), options.replyMs ?? START_TASK_REPLY_MS);
    }),
  ]);
  if (timer) clearTimeout(timer);
  if (raced === "filing") {
    return {
      ok: true,
      result: queuedTaskResult(ctx, { filing: true }, options.reason),
      spoken: `Started on it: ${input.title || input.userQuote || "your request"}.`,
    };
  }
  if (!raced.ok) {
    return {
      ok: false,
      result: {
        status: "error",
        error: raced.error.slice(0, 300),
        instruction:
          "Tell the owner briefly that you could not start that just now, and that you noted it, so it is picked up after the call. Do not read out technical details.",
      },
      spoken: "",
    };
  }
  const where = projectPhrase(raced.task);
  const route = ctx.channel === "voice" ? await fetchTaskRoute(raced.task.taskId, deadline - Date.now()) : undefined;
  return {
    ok: true,
    task: raced.task,
    result: queuedTaskResult(ctx, { task: raced.task, route, warning: raced.warning }, options.reason),
    spoken: `Started on it${where}: ${raced.task.title}.`,
  };
}

// ---------------------------------------------------------------------------
// task_channel (phone only, change owner-direct-channels)

export const TASK_CHANNEL_TOOL_NAME = "task_channel";

/** Native phone tool while the switch is on: the owner named a channel for a task later in the call. */
export const TASK_CHANNEL_TOOL = {
  type: "function" as const,
  name: TASK_CHANNEL_TOOL_NAME,
  description:
    "Record the channel that the owner named for a task that you started on this call, for example \"just text me when you're done\" (sms), \"email me\" (email), \"call me back\" (call), or \"don't call me\" (dont_call). Say the channel to the owner only after this tool returns. If the owner names the channel together with the request, pass send_by to start_task instead.",
  parameters: {
    type: "object",
    properties: {
      task_id: {
        type: "string",
        description: "The task_id from the start_task result. Leave it out when the result had none; the latest task of the call is used.",
      },
      channel: {
        type: "string",
        enum: ["sms", "email", "call", "dont_call"],
        description: "sms for a text, email, call for a callback, dont_call when the owner does not want a call (the first text channel of the owner is used).",
      },
    },
    required: ["channel"],
  },
};

const CHANNEL_WORD: Record<VoiceNamedChannel, string> = { sms: "text", email: "email", call: "call" };
const CHANNEL_NOUN: Record<VoiceNamedChannel, string> = { sms: "texting", email: "email", call: "calling back" };

/** Run `task_channel` and build its function result. */
export async function runTaskChannel(
  ctx: OwnerProjectsVoiceContext,
  args: Record<string, unknown>,
  readSettings: () => unknown = readGateSettings,
): Promise<Record<string, unknown>> {
  const request = voiceChannelRequestOf(args.channel);
  if (!request) {
    return {
      status: "error",
      error: "channel must be sms, email, call, or dont_call",
      instruction: "Ask the owner in one short sentence whether they want a text, an email, or a call. Do not promise a channel yet.",
    };
  }
  const task = await ctx.tasks.resolve(typeof args.task_id === "string" ? args.task_id : undefined);
  if (!task?.taskId) {
    return {
      status: "error",
      error: "no task of this call",
      instruction: "Tell the owner briefly that you could not note that just now. Do not promise a channel.",
    };
  }
  const channel = namedChannelFor(request, readSettings);
  const out = await recordTaskChannel(task.taskId, channel);
  if (!out.ok) {
    return {
      status: out.notSetUp ? "not_set_up" : "error",
      task_id: task.taskId,
      error: out.error.slice(0, 200),
      instruction: out.notSetUp
        ? `Tell the owner in one short sentence that ${CHANNEL_NOUN[channel]} is not set up on this box, so the task keeps its earlier channel. Do not promise that channel.`
        : "Tell the owner briefly that you could not note that just now. Do not promise that channel.",
    };
  }
  return {
    status: "recorded",
    task_id: task.taskId,
    channel,
    instruction: `Confirm in one short sentence that you will ${CHANNEL_WORD[channel]} the owner when it is done or if you need them, then keep the conversation going.`,
  };
}

// ---------------------------------------------------------------------------
// Transcript of the talk

export type VoiceTranscriptTurn = { role: "user" | "assistant"; text: string; at: string };

/** The full transcript of one talk, for the pass over the transcript (bounded). */
export class VoiceTranscript {
  private turns: VoiceTranscriptTurn[] = [];
  private chars = 0;

  constructor(
    private readonly maxTurns = TRANSCRIPT_MAX_TURNS,
    private readonly maxChars = TRANSCRIPT_MAX_CHARS,
  ) {}

  push(role: "user" | "assistant", text: string, at = new Date()): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    this.turns.push({ role, text: trimmed, at: at.toISOString() });
    this.chars += trimmed.length;
    while (this.turns.length > this.maxTurns || (this.chars > this.maxChars && this.turns.length > 1)) {
      const dropped = this.turns.shift();
      this.chars -= dropped?.text.length ?? 0;
    }
  }

  get all(): VoiceTranscriptTurn[] {
    return [...this.turns];
  }

  get ownerSpoke(): boolean {
    return this.turns.some((turn) => turn.role === "user");
  }
}

/**
 * The talk ended: hand the transcript to Joshu (POST /api/owner-projects/voice/transcript), which
 * records the owner turns and runs the pass over the transcript in the background.
 */
export async function postVoiceTranscript(
  ctx: OwnerProjectsVoiceContext,
  transcript: VoiceTranscript,
  timeoutMs = 10_000,
): Promise<boolean> {
  if (!transcript.ownerSpoke) return false;
  const started = await ctx.tasks.settled();
  try {
    const { status, json } = await joshuRequest("/api/owner-projects/voice/transcript", {
      method: "POST",
      timeoutMs,
      body: {
        channel: ctx.channel,
        callId: ctx.callId,
        chatId: ctx.chatId,
        transcript: transcript.all,
        startedTaskIds: started.taskIds,
        startedTitles: started.titles,
        startedRequestIds: started.requestIds,
      },
    });
    return status < 300 && json.ok === true;
  } catch {
    return false;
  }
}


// ---------------------------------------------------------------------------
// task_status: a fast read of the task list for a status question on a call

export const TASK_STATUS_TOOL_NAME = "task_status";

const TASK_STATUS_REQUEST_MS = 6_000;
const RECENT_DONE_MS = 24 * 60 * 60_000;

export const TASK_STATUS_TOOL = {
  type: "function" as const,
  name: TASK_STATUS_TOOL_NAME,
  description:
    "Read the owner's open tasks and the tasks done in the last 24 hours, with their results, in under a second. Use it when the owner asks how a task or a project is going (\"anything on Chicago yet?\", \"how's the flight search?\"), instead of think. Answer once, in one or two short sentences, from what it returns.",
  parameters: {
    type: "object",
    properties: {
      project: { type: "string", description: "Optional slug or name of one project." },
    },
    required: [],
  },
};

type StatusTask = {
  taskId?: string;
  title?: string;
  projectName?: string;
  status?: string;
  nextStep?: string;
  waitsOn?: string;
  question?: string | null;
  result?: string | null;
  completedAt?: string | null;
  createdAt?: string | null;
};

function clipText(value: unknown, max: number): string {
  const one = String(value ?? "").replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** One line for each task the owner may ask about: open, or done in the last 24 hours. */
export function taskStatusLines(tasks: StatusTask[], now = Date.now()): string[] {
  const lines: string[] = [];
  for (const t of tasks) {
    const project = t.projectName || "other";
    const title = clipText(t.title, 90);
    if (t.status === "done") {
      const at = Date.parse(String(t.completedAt ?? t.createdAt ?? ""));
      if (Number.isFinite(at) && now - at > RECENT_DONE_MS) continue;
      lines.push(`${project}: "${title}" is done. Result: ${clipText(t.result || "(no summary)", 400)}`);
    } else if (t.status === "archived") {
      continue;
    } else if (t.nextStep === "owner") {
      lines.push(`${project}: "${title}" waits on the owner: ${clipText(t.question || "a question", 200)}`);
    } else if (t.nextStep === "other_person") {
      lines.push(`${project}: "${title}" waits on ${clipText(t.waitsOn || "another person", 60)}.`);
    } else if (t.nextStep === "none") {
      lines.push(`${project}: "${title}" is a to-do; nobody works on it until the owner says to start it.`);
    } else {
      lines.push(`${project}: "${title}" is in work.`);
    }
  }
  return lines;
}

/** Run `task_status` and build its function result. */
export async function runTaskStatus(args: Record<string, unknown>, timeoutMs = TASK_STATUS_REQUEST_MS): Promise<Record<string, unknown>> {
  const project = typeof args.project === "string" ? args.project.trim() : "";
  const q = new URLSearchParams({ includeClosed: "true" });
  if (project) q.set("project", project);
  try {
    const { status, json } = await joshuRequest(`/api/owner-projects/tasks?${q}`, { timeoutMs });
    if (status !== 200 || !Array.isArray(json.tasks)) {
      return { status: "error", instruction: "The task list did not load. Say that you will text the status, and do not guess." };
    }
    const lines = taskStatusLines(json.tasks as StatusTask[]);
    return {
      status: "done",
      tasks: lines.length ? lines : ["No open task and nothing done in the last 24 hours."],
      instruction:
        "Answer the owner once, in one or two short sentences, from these lines. Do not repeat it, do not call think for it, and do not start a task for it.",
    };
  } catch (error) {
    return { status: "error", instruction: `The task list did not load (${(error as Error).message}). Say that you will text the status.` };
  }
}
