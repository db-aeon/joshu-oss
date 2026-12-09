import path from "node:path";
import type { Request, Response, Router } from "express";
import { isDirectLocalhostRequest } from "../httpLocalhost.js";
import { resolveJoshuFilesPaths } from "../joshuFilesPaths.js";
import type { OwnerMessageInput, OwnerMessageRecord } from "../ownerChannel/messageRecord.js";
import { resolveOwnerTimezone } from "../ownerLocalTime.js";
import { ownerTasksService } from "./index.js";
import { buildBlockFor } from "./routes.js";
import { isOwnerProjectsEnabled } from "./switch.js";
import type { OwnerTask, ToolResult } from "./types.js";

/**
 * The pass over the transcript of change owner-projects (capability voice-scribe, design decision 7).
 *
 * When a phone call or a voice chat in jChat ends, the voice service posts the transcript of the
 * talk to POST /api/owner-projects/voice/transcript. The route writes each turn to the owner
 * message record, answers 202 at once, and then starts one Hermes api_server run in the
 * background. The run gets the transcript, the project block, and the tasks that the talk started.
 * It makes a task for each request of the owner that has no task yet, never a second task for a
 * request that has one, and adds the notes of the talk to the journal of each project that the
 * talk was about.
 */

export type VoiceTalkChannel = "voice" | "jchat_voice";

export type VoiceTranscriptTurn = { role: "user" | "assistant"; text: string; at: string };

export type VoiceTranscriptInput = {
  channel: VoiceTalkChannel;
  /** One id for the talk: the call SID, or the voice session id in jChat. */
  callId: string;
  /** The chat of the talk (origin of its tasks): the call SID, or the jChat session. */
  chatId: string;
  transcript: VoiceTranscriptTurn[];
  /** Tasks that the voice agent started during the talk. */
  startedTaskIds: string[];
  /** Titles of the requests that the voice agent sent to start_task (also those still being made). */
  startedTitles: string[];
};

/** Limits of one transcript, the same as in the voice service. */
export const VOICE_TRANSCRIPT_MAX_TURNS = 200;
export const VOICE_TRANSCRIPT_MAX_CHARS = 40_000;
/** The pass may run long: it starts tasks and writes journals. */
const PASS_TIMEOUT_MS = 10 * 60_000;

type ParseResult = { ok: true; value: VoiceTranscriptInput } | { ok: false; error: string };

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : typeof value === "number" ? String(value) : "";
}

function strList(value: unknown, max = 50): string[] {
  return Array.isArray(value) ? value.map(str).filter(Boolean).slice(0, max) : [];
}

/** Read and bound the body of POST /api/owner-projects/voice/transcript. */
export function parseVoiceTranscriptBody(raw: unknown): ParseResult {
  const b = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const channel = str(b.channel);
  if (channel !== "voice" && channel !== "jchat_voice") return { ok: false, error: "channel must be voice or jchat_voice" };
  const callId = str(b.callId ?? b.call_id);
  if (!callId) return { ok: false, error: "callId is required" };
  const turns: VoiceTranscriptTurn[] = [];
  for (const item of Array.isArray(b.transcript) ? b.transcript : []) {
    const t = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
    const role = t.role === "user" ? "user" : t.role === "assistant" ? "assistant" : null;
    const text = str(t.text);
    if (!role || !text) continue;
    const at = str(t.at);
    turns.push({ role, text, at: Number.isNaN(Date.parse(at)) ? new Date().toISOString() : new Date(at).toISOString() });
  }
  // Keep the end of a long talk within the limits.
  let chars = turns.reduce((sum, turn) => sum + turn.text.length, 0);
  while (turns.length > VOICE_TRANSCRIPT_MAX_TURNS || (chars > VOICE_TRANSCRIPT_MAX_CHARS && turns.length > 1)) {
    chars -= turns.shift()?.text.length ?? 0;
  }
  if (turns.length === 0) return { ok: false, error: "transcript is empty" };
  return {
    ok: true,
    value: {
      channel,
      callId,
      chatId: str(b.chatId ?? b.chat_id) || callId,
      transcript: turns,
      startedTaskIds: strList(b.startedTaskIds ?? b.started_task_ids),
      startedTitles: strList(b.startedTitles ?? b.started_titles),
    },
  };
}

/** Task 5.3: each turn of the talk goes to the owner message record (owner turns in, voice agent out). */
export async function recordVoiceTranscript(
  record: Pick<OwnerMessageRecord, "append">,
  input: VoiceTranscriptInput,
): Promise<number> {
  let written = 0;
  for (const turn of input.transcript) {
    const message: OwnerMessageInput = {
      channel: input.channel,
      direction: turn.role === "user" ? "in" : "out",
      chat: input.chatId,
      thread: input.callId,
      text: turn.text,
      at: turn.at,
      ...(turn.role === "assistant" ? { delivered: true } : {}),
    };
    if (await record.append(message)) written += 1;
  }
  return written;
}

/** The tasks that the talk started: by id from the voice service, or by the origin of the talk. */
export function tasksStartedByTalk(tasks: OwnerTask[], input: VoiceTranscriptInput): OwnerTask[] {
  const ids = new Set(input.startedTaskIds);
  const requestPrefix = `${input.callId}:`;
  return tasks.filter(
    (task) =>
      ids.has(task.taskId) ||
      (task.origin?.channel === input.channel && (task.origin.messageId ?? "").startsWith(requestPrefix)),
  );
}

/** YYYY-MM-DD of an instant in a time zone. */
export function localDate(at: Date, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
  } catch {
    return at.toISOString().slice(0, 10);
  }
}

export type VoicePassMessage = { role: "system" | "user"; content: string };

/** The messages of the pass over the transcript (one api_server run). */
export function buildVoicePassMessages(params: {
  input: VoiceTranscriptInput;
  block: string;
  started: OwnerTask[];
  filesRoot: string | null;
  journalDate: string;
}): VoicePassMessage[] {
  const { input, started } = params;
  const talk = input.channel === "voice" ? "phone call" : "voice chat in jChat";
  const projectsDir = params.filesRoot ? path.join(params.filesRoot, "Projects") : "<files>/Projects";
  const origin = JSON.stringify({ channel: input.channel, chatId: input.chatId, messageId: `${input.callId}:pass` });
  const instructions = [
    `A ${talk} with the owner just ended. This run is the pass over its transcript. Nobody reads your reply: do not send any message to the owner, and do not start the work of a task yourself.`,
    "1. Read the transcript and find each request of the owner that needs work by the box, also a request said in passing (\"oh, and I need to renew my passport\").",
    "2. For each such request that has no task yet, start exactly one task with the tool task_start (mcp__joshu_connectors__task_start): a short title; an objective with every detail that the owner gave, in the owner's words where possible; the project that it belongs to (a project from the project block, newProjectName for a new project, or neither for project other); createdBy \"owner\"; and origin " +
      origin +
      ".",
    "3. Never start a task for a request that a task in the list \"Tasks that the talk started\" already covers, also when the words differ. Never start a second task for one request. Start no task for a question that the talk already answered, for small talk, or for a request that the owner took back.",
    `4. For each project that the talk was about, add the notes of the talk to the journal of that project: append a short section to ${projectsDir}/<project slug>/journal_${params.journalDate}.md, and make the file when it does not exist. The section starts with a line "## ${talk} (${input.callId})" and says in plain sentences what the owner said, asked, and decided about that project, and which tasks started. Write no journal for project other.`,
    "5. End with a short report: the id and title of each task that you started, and the journals that you wrote. Write \"nothing to do\" when the talk had no new request and no project.",
  ].join("\n");

  const startedLines = started.map(
    (task) => `- ${task.taskId}: ${task.title} (project ${task.projectName || task.project}, status ${task.status})`,
  );
  const knownIds = new Set(started.map((task) => task.taskId));
  const knownTitles = new Set(started.map((task) => task.title.toLowerCase()));
  for (const title of input.startedTitles) {
    if (!knownTitles.has(title.toLowerCase())) startedLines.push(`- (being filed): ${title}`);
  }
  for (const id of input.startedTaskIds) {
    if (!knownIds.has(id)) startedLines.push(`- ${id}`);
  }

  const transcript = input.transcript
    .map((turn) => `[${turn.at}] ${turn.role === "user" ? "Owner" : "Voice agent"}: ${turn.text}`)
    .join("\n");

  return [
    { role: "system", content: instructions },
    { role: "system", content: `[Project block]\n${params.block.trim() || "(no projects yet)"}` },
    {
      role: "user",
      content: [
        `Tasks that the talk started (make no task for these requests):\n${startedLines.length ? startedLines.join("\n") : "(none)"}`,
        `Transcript of the ${talk}:\n${transcript}`,
      ].join("\n\n"),
    },
  ];
}

/** One api_server run (session `voice-pass:<callId>`). Returns the final text of the run. */
export type VoicePassRunner = (run: { sessionId: string; messages: VoicePassMessage[] }) => Promise<string>;

async function defaultRunHermes(run: { sessionId: string; messages: VoicePassMessage[] }): Promise<string> {
  const { getJoshuHermesModel } = await import("../hermesApi.js");
  const base = (process.env.HERMES_API_BASE_URL?.trim() || "http://127.0.0.1:8642").replace(/\/+$/, "");
  const key = process.env.HERMES_API_KEY?.trim() || process.env.API_SERVER_KEY?.trim() || "";
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      "X-Hermes-Session-Id": run.sessionId,
      "X-Hermes-Session-Key": run.sessionId,
    },
    body: JSON.stringify({ model: getJoshuHermesModel(), messages: run.messages, stream: false }),
    signal: AbortSignal.timeout(PASS_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Hermes run HTTP ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
  const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
  return json.choices?.[0]?.message?.content ?? "";
}

export type VoiceScribeOptions = {
  projectRoot: string;
  /** The task service (tests pass a fake). */
  listTasks?: () => Promise<ToolResult<OwnerTask[]>>;
  record?: () => Pick<OwnerMessageRecord, "append">;
  block?: () => Promise<string>;
  runHermes?: VoicePassRunner;
  filesRoot?: () => string | null;
  timeZone?: () => string;
  /** Called when a pass ends (tests wait on it). */
  onPassDone?: (callId: string, out: { ok: boolean; text?: string; error?: string }) => void;
};

/** Run the pass over one transcript (background part of the route). */
export async function runVoiceTranscriptPass(
  input: VoiceTranscriptInput,
  deps: Required<Pick<VoiceScribeOptions, "listTasks" | "block" | "runHermes" | "filesRoot" | "timeZone">>,
): Promise<string> {
  const [tasks, block] = await Promise.all([
    deps.listTasks().catch(() => null),
    deps.block().catch(() => ""),
  ]);
  const started = tasksStartedByTalk(tasks && tasks.ok ? tasks.value : [], input);
  const firstAt = new Date(input.transcript[0]?.at ?? Date.now());
  const messages = buildVoicePassMessages({
    input,
    block,
    started,
    filesRoot: deps.filesRoot(),
    journalDate: localDate(firstAt, deps.timeZone()),
  });
  return deps.runHermes({ sessionId: `voice-pass:${input.callId}`, messages });
}

/** Request from the co-located voice service: localhost and the service key. */
function voiceServiceAuthorized(req: Request): boolean {
  if (!isDirectLocalhostRequest(req)) return false;
  const expected = process.env.HERMES_API_KEY?.trim() || process.env.API_SERVER_KEY?.trim();
  return Boolean(expected && String(req.headers.authorization ?? "") === `Bearer ${expected}`);
}

/** Routes of the voice scribe. While switch `JOSHU_OWNER_PROJECTS` is off, each route answers 404. */
export function registerVoiceScribeRoutes(router: Router, options: VoiceScribeOptions): void {
  const service = () => ownerTasksService(options.projectRoot);
  const listTasks = options.listTasks ?? (() => service().listTasks({ includeClosed: true }));
  const block = options.block ?? (() => buildBlockFor(service()));
  const record = options.record ?? (() => service().record);
  // Resolved for each pass: the files folder can be set up after Joshu starts.
  const filesRoot = options.filesRoot ?? (() => resolveJoshuFilesPaths(options.projectRoot)?.filesRoot ?? null);
  const timeZone = options.timeZone ?? (() => resolveOwnerTimezone(options.projectRoot));
  const runHermes = options.runHermes ?? defaultRunHermes;
  /** One pass for each talk, also when the voice service posts twice. */
  const passed = new Set<string>();

  router.post("/api/owner-projects/voice/transcript", async (req: Request, res: Response) => {
    if (!voiceServiceAuthorized(req)) {
      res.status(403).json({ ok: false, error: "voice service only" });
      return;
    }
    if (!isOwnerProjectsEnabled()) {
      res.status(404).json({ ok: false, error: "owner projects are off on this box (JOSHU_OWNER_PROJECTS)" });
      return;
    }
    const parsed = parseVoiceTranscriptBody(req.body);
    if (!parsed.ok) {
      res.status(400).json({ ok: false, error: parsed.error });
      return;
    }
    const input = parsed.value;
    const key = `${input.channel}:${input.callId}`;
    if (passed.has(key)) {
      res.status(200).json({ ok: true, duplicate: true });
      return;
    }
    passed.add(key);
    if (passed.size > 500) passed.delete(passed.values().next().value as string);
    res.status(202).json({ ok: true, turns: input.transcript.length });

    void (async () => {
      try {
        await recordVoiceTranscript(record(), input);
        if (!input.transcript.some((turn) => turn.role === "user")) {
          options.onPassDone?.(input.callId, { ok: true, text: "no owner turn" });
          return;
        }
        const text = await runVoiceTranscriptPass(input, { listTasks, block, runHermes, filesRoot, timeZone });
        console.info(`[voice-scribe] pass over ${key} done: ${text.replace(/\s+/g, " ").slice(0, 200)}`);
        options.onPassDone?.(input.callId, { ok: true, text });
      } catch (error) {
        const message = (error as Error).message;
        console.warn(`[voice-scribe] pass over ${key} failed: ${message}`);
        options.onPassDone?.(input.callId, { ok: false, error: message });
      }
    })();
  });
}
