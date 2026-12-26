import type { Request, Response, Router } from "express";
import { isDirectLocalhostRequest } from "../httpLocalhost.js";
import { isSetupMentionChannel, setupMentionInstruction, takeSetupMention } from "../onboarding/setupMention.js";
import type { OwnerMessageInput } from "../ownerChannel/messageRecord.js";
import { OwnerReminderStore, ownerReminderStateDir } from "../ownerReminders/store.js";
import type { OwnerReminder } from "../ownerReminders/types.js";
import { buildProjectBlock } from "./block.js";
import type { OwnerTasksService } from "./service.js";
import { isDirectChannel, OWNER_CHANNELS, type DirectChannel, type OwnerChannel, type TaskOrigin, type ToolResult } from "./types.js";

/**
 * Joshu API of change owner-projects: the task tools and the project tools of the connectors MCP
 * server, the project block of the plugin `joshu-owner-projects` and the voice service, and the
 * owner message record. Localhost only. Route `/status` stays for
 * one release, for a service that still runs the code of release 0.1.70.
 */
function channelOf(value: unknown, fallback: OwnerChannel = "system"): OwnerChannel {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  return (OWNER_CHANNELS as readonly string[]).includes(raw) ? (raw as OwnerChannel) : fallback;
}

function originOf(raw: unknown): TaskOrigin | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const s = (v: unknown) => (typeof v === "string" || typeof v === "number" ? String(v).trim() : "");
  return {
    channel: channelOf(r.channel),
    ...(s(r.chatId ?? r.chat_id) ? { chatId: s(r.chatId ?? r.chat_id) } : {}),
    ...(s(r.threadId ?? r.thread_id) ? { threadId: s(r.threadId ?? r.thread_id) } : {}),
    ...(s(r.messageId ?? r.message_id) ? { messageId: s(r.messageId ?? r.message_id) } : {}),
  };
}

/**
 * The named channel in a request body: a direct channel, null for `none` (or no value), or
 * undefined for a value that is not a channel.
 */
export function namedChannelOf(value: unknown): DirectChannel | null | undefined {
  if (value === undefined || value === null) return null;
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (raw === "" || raw === "none") return null;
  return isDirectChannel(raw) ? raw : undefined;
}

function send<T>(res: Response, out: ToolResult<T>, key: string): void {
  if (out.ok) res.status(out.status).json({ ok: true, [key]: out.value });
  else res.status(out.status).json({ ok: false, error: out.error });
}

export function registerOwnerProjectsRoutes(
  router: Router,
  service: () => OwnerTasksService,
  projectRoot = process.cwd(),
): void {
  const guard = (req: Request, res: Response): boolean => {
    // A change of a task or a project makes the cached project block and task list old.
    if (req.method !== "GET") {
      clearProjectBlockCache();
      service().invalidateTaskSnapshot();
    }
    if (!isDirectLocalhostRequest(req)) {
      res.status(403).json({ ok: false, error: "owner projects API is localhost-only" });
      return false;
    }
    return true;
  };
  const body = (req: Request): Record<string, unknown> => (req.body && typeof req.body === "object" ? req.body : {});
  const str = (v: unknown) => (typeof v === "string" ? v : v === undefined || v === null ? "" : String(v));

  // Always on. An older voice service or connectors MCP server still asks, and reads a 404 as "off".
  router.get("/api/owner-projects/status", (req, res) => {
    if (!isDirectLocalhostRequest(req)) {
      res.status(403).json({ ok: false, error: "owner projects API is localhost-only" });
      return;
    }
    res.json({ ok: true, enabled: true });
  });

  // Tasks
  router.post("/api/owner-projects/tasks", async (req, res) => {
    if (!guard(req, res)) return;
    const b = body(req);
    const linked = b.linked && typeof b.linked === "object" ? (b.linked as Record<string, unknown>) : null;
    // A value that is not a channel is left out: the task starts without a named channel.
    const namedChannel = namedChannelOf(b.namedChannel ?? b.named_channel) ?? null;
    send(res, await service().startTask({
      title: str(b.title),
      objective: str(b.objective),
      project: str(b.project),
      newProjectName: str(b.newProjectName ?? b.new_project_name),
      origin: originOf(b.origin),
      createdBy: str(b.createdBy ?? b.created_by),
      kind: b.kind === "question" ? "question" : b.kind === "todo" ? "todo" : "work",
      question: str(b.question),
      linked: linked && str(linked.board) && str(linked.taskId ?? linked.task_id)
        ? { board: str(linked.board), taskId: str(linked.taskId ?? linked.task_id) }
        : null,
      waitsOn: str(b.waitsOn ?? b.waits_on),
      board: str(b.board),
      idempotencyKey: str(b.idempotencyKey ?? b.idempotency_key),
      namedChannel,
    }), "task");
  });

  router.get("/api/owner-projects/tasks", async (req, res) => {
    if (!guard(req, res)) return;
    const project = str(req.query.project);
    const includeClosed = str(req.query.includeClosed) === "true";
    if (!project) {
      // The warm snapshot answers at once (the voice tool task_status has a few seconds at most).
      const all = await service().allTasksSnapshot();
      res.json({ ok: true, tasks: includeClosed ? all : all.filter((t) => t.nextStep !== "closed") });
      return;
    }
    send(res, await service().listTasks({ project, includeClosed }), "tasks");
  });

  router.get("/api/owner-projects/tasks/:id", async (req, res) => {
    if (!guard(req, res)) return;
    send(res, await service().getTask(req.params.id), "task");
  });

  router.post("/api/owner-projects/tasks/:id/answer", async (req, res) => {
    if (!guard(req, res)) return;
    const b = body(req);
    send(res, await service().answer(req.params.id, str(b.answer ?? b.text), channelOf(b.channel)), "task");
  });

  router.post("/api/owner-projects/tasks/:id/detail", async (req, res) => {
    if (!guard(req, res)) return;
    const b = body(req);
    send(res, await service().addDetail(req.params.id, str(b.detail ?? b.text), channelOf(b.channel)), "task");
  });

  router.post("/api/owner-projects/tasks/:id/wait-on", async (req, res) => {
    if (!guard(req, res)) return;
    const b = body(req);
    send(res, await service().waitOn(req.params.id, str(b.person), str(b.note), channelOf(b.channel)), "task");
  });

  router.post("/api/owner-projects/tasks/:id/complete", async (req, res) => {
    if (!guard(req, res)) return;
    const b = body(req);
    send(res, await service().complete(req.params.id, str(b.note), channelOf(b.channel)), "task");
  });

  router.post("/api/owner-projects/tasks/:id/delete", async (req, res) => {
    if (!guard(req, res)) return;
    const b = body(req);
    send(res, await service().remove(req.params.id, str(b.note), channelOf(b.channel)), "task");
  });

  router.post("/api/owner-projects/tasks/:id/begin", async (req, res) => {
    if (!guard(req, res)) return;
    const b = body(req);
    send(res, await service().beginTodo(req.params.id, str(b.words ?? b.text), channelOf(b.channel), originOf(b.origin)), "task");
  });

  router.post("/api/owner-projects/tasks/:id/hold", async (req, res) => {
    if (!guard(req, res)) return;
    const b = body(req);
    send(res, await service().hold(req.params.id, b.held !== false, channelOf(b.channel)), "task");
  });

  // The channel that the owner named for a task (change owner-direct-channels, task 1.2).
  router.post("/api/owner-projects/tasks/:id/channel", async (req, res) => {
    if (!guard(req, res)) return;
    const raw = body(req).channel;
    const channel = raw === undefined ? undefined : namedChannelOf(raw);
    if (channel === undefined) {
      res.status(400).json({ ok: false, error: "channel must be one of sms, email, call, slack, telegram, or none" });
      return;
    }
    send(res, await service().setNamedChannel(req.params.id, channel), "task");
  });

  // Kept for one release for an older voice service: a yes is the named channel `call`.
  router.post("/api/owner-projects/tasks/:id/callback", async (req, res) => {
    if (!guard(req, res)) return;
    send(res, await service().setCallback(req.params.id, body(req).yes !== false), "task");
  });

  router.post("/api/owner-projects/tasks/cleanup", async (req, res) => {
    if (!guard(req, res)) return;
    res.json({ ok: true, ...(await service().cleanupTaskFiles()) });
  });

  // Projects
  router.get("/api/owner-projects/projects", async (req, res) => {
    if (!guard(req, res)) return;
    res.json({ ok: true, projects: await service().listProjects({ includeArchived: str(req.query.includeArchived) === "true" }) });
  });

  router.post("/api/owner-projects/projects", async (req, res) => {
    if (!guard(req, res)) return;
    send(res, await service().createProject(str(body(req).name)), "project");
  });

  router.post("/api/owner-projects/projects/:slug/rename", async (req, res) => {
    if (!guard(req, res)) return;
    send(res, await service().renameProject(req.params.slug, str(body(req).name)), "project");
  });

  router.post("/api/owner-projects/projects/:slug/merge", async (req, res) => {
    if (!guard(req, res)) return;
    send(res, await service().mergeProject(req.params.slug, str(body(req).into)), "project");
  });

  // Project block and owner message record
  router.get("/api/owner-projects/block", async (req, res) => {
    if (!guard(req, res)) return;
    // `setup_mention=<channel>`: the turn answers the owner on that channel, so it gets the setup
    // mention of the day too. jChat adds its own (src/server.ts).
    const channel = str(req.query.setup_mention);
    const [block, mention] = await Promise.all([
      cachedBlockFor(service()),
      isSetupMentionChannel(channel) ? takeSetupMention(projectRoot, channel).catch(() => null) : null,
    ]);
    res.json({ ok: true, text: [block, mention ? setupMentionInstruction(mention) : ""].filter(Boolean).join("\n\n") });
  });

  router.post("/api/owner-projects/messages", async (req, res) => {
    if (!guard(req, res)) return;
    const b = body(req);
    const direction = b.direction === "out" ? "out" : "in";
    const input: OwnerMessageInput = {
      channel: channelOf(b.channel),
      direction,
      chat: str(b.chat),
      thread: str(b.thread),
      text: str(b.text),
      project: str(b.project),
      taskId: str(b.taskId),
      ...(typeof b.delivered === "boolean" ? { delivered: b.delivered } : {}),
    };
    const saved = await service().record.append(input);
    res.status(saved ? 201 : 500).json({ ok: Boolean(saved), message: saved });
  });
}

let blockCache: { at: number; text: string } | null = null;
const BLOCK_CACHE_MS = 15_000;

/** The project block, at most 15 seconds old: each owner turn reads it, and a task change clears it. */
export async function cachedBlockFor(service: OwnerTasksService, now = Date.now()): Promise<string> {
  if (blockCache && now - blockCache.at < BLOCK_CACHE_MS) return blockCache.text;
  const text = await buildBlockFor(service);
  blockCache = { at: Date.now(), text };
  return text;
}

export function clearProjectBlockCache(): void {
  blockCache = null;
}

/** A turn gets its project block also when the owner reminders cannot be read. */
async function readOwnerReminders(projectRoot: string): Promise<OwnerReminder[]> {
  try {
    return (await new OwnerReminderStore(ownerReminderStateDir(projectRoot)).read()).reminders;
  } catch (error) {
    console.warn(`[owner-projects] owner reminders not read for the project block: ${(error as Error).message}`);
    return [];
  }
}

/** The project block of the box now. */
export async function buildBlockFor(service: OwnerTasksService): Promise<string> {
  const [projects, tasks, messages, reminders] = await Promise.all([
    service.listProjects(),
    service.allTasksSnapshot(),
    service.record.recent(300),
    readOwnerReminders(service.projectRoot),
  ]);
  return buildProjectBlock({ projects, tasks, messages, reminders });
}
