import fs from "node:fs/promises";
import path from "node:path";
import { isDirectChannel, type DirectChannel, type TaskFile, type TaskKind, type TaskOrigin } from "./types.js";

/**
 * Task files (design decision 1 of change owner-projects): one small JSON file for each task with
 * the fields that Kanban has no place for. Kanban stays the record of the state.
 */
export class TaskFileStore {
  constructor(private readonly dir: string) {}

  private file(taskId: string): string {
    const safe = taskId.replace(/[^A-Za-z0-9_-]/g, "");
    if (!safe) throw new Error("task id is required");
    return path.join(this.dir, `${safe}.json`);
  }

  async read(taskId: string): Promise<TaskFile | null> {
    try {
      const raw = JSON.parse(await fs.readFile(this.file(taskId), "utf8")) as unknown;
      return normalizeTaskFile(raw, taskId);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      // A broken file counts as missing: the task works with the defaults.
      if (error instanceof SyntaxError) return null;
      throw error;
    }
  }

  async write(file: TaskFile): Promise<TaskFile> {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const next = { ...file, updatedAt: new Date().toISOString() };
    const target = this.file(file.taskId);
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(tmp, target);
    return next;
  }

  async update(taskId: string, fallback: () => TaskFile, change: (file: TaskFile) => TaskFile): Promise<TaskFile> {
    const current = (await this.read(taskId)) ?? fallback();
    return this.write(change(current));
  }

  async remove(taskId: string): Promise<void> {
    await fs.rm(this.file(taskId), { force: true });
  }

  async list(): Promise<TaskFile[]> {
    let names: string[];
    try {
      names = await fs.readdir(this.dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const out: TaskFile[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const file = await this.read(name.slice(0, -".json".length));
      if (file) out.push(file);
    }
    return out;
  }
}

/** Defaults of a task without a task file: next step the owner, not held, origin unknown. */
export function defaultTaskFile(taskId: string, board: string, project: string, createdBy = "unknown"): TaskFile {
  const now = new Date().toISOString();
  return {
    version: 1,
    taskId,
    board,
    project,
    kind: "work",
    createdBy,
    origin: null,
    waitsOn: "",
    held: false,
    namedChannel: null,
    linked: null,
    createdAt: now,
    updatedAt: now,
  };
}

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeOrigin(raw: unknown): TaskOrigin | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const channel = str(r.channel);
  if (!channel) return null;
  return {
    channel: channel as TaskOrigin["channel"],
    ...(str(r.chatId) ? { chatId: str(r.chatId) } : {}),
    ...(str(r.threadId) ? { threadId: str(r.threadId) } : {}),
    ...(str(r.messageId) ? { messageId: str(r.messageId) } : {}),
  };
}

/**
 * The named channel of a raw task file (change owner-direct-channels, design decision 3): a valid
 * `namedChannel`, else `call` for an old file with `callbackYes: true`, else null. The old field is
 * not kept, so the next write drops it.
 */
function namedChannelOf(r: Record<string, unknown>): DirectChannel | null {
  if (isDirectChannel(r.namedChannel)) return r.namedChannel;
  if (r.namedChannel === undefined && r.callbackYes === true) return "call";
  return null;
}

export function normalizeTaskFile(raw: unknown, taskId: string): TaskFile | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const linked = r.linked && typeof r.linked === "object" ? (r.linked as Record<string, unknown>) : null;
  const kind: TaskKind = r.kind === "question" ? "question" : r.kind === "todo" ? "todo" : "work";
  const now = new Date().toISOString();
  return {
    version: 1,
    taskId: str(r.taskId) || taskId,
    board: str(r.board),
    project: str(r.project),
    kind,
    createdBy: str(r.createdBy) || "unknown",
    origin: normalizeOrigin(r.origin),
    waitsOn: str(r.waitsOn),
    held: r.held === true,
    namedChannel: namedChannelOf(r),
    linked: linked && str(linked.board) && str(linked.taskId) ? { board: str(linked.board), taskId: str(linked.taskId) } : null,
    createdAt: str(r.createdAt) || now,
    updatedAt: str(r.updatedAt) || now,
  };
}
