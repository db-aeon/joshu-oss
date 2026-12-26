import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { ensureProjectBoard } from "../ea/mailCron.js";
import { normalizeProjectSlug, projectBoardSlug } from "../ea/mailTypes.js";
import {
  callKanbanBridge,
  eaSchedulingKanbanAssignee,
  OWNER_QUESTION_BLOCK_KIND,
  type KanbanBoardActivity,
  type KanbanBridgeCall,
  type KanbanBridgeResult,
  type KanbanTaskSummary,
} from "../hermesKanbanBridge.js";
import { OwnerMessageRecord } from "../ownerChannel/messageRecord.js";
import { listKanbanBoardSlugs } from "../proactive/boards.js";
import {
  finishedTaskEntry,
  hasFinishedTaskEntry,
  isQuietProjectBoard,
  finishedTaskMemoryItem,
  journalFileFor,
  nextFinishedTasksToSave,
  projectBoardArchiveDays,
} from "./finishedTasks.js";
import { saveHindsightMemories, type HindsightMemoryItem } from "../hindsightClient.js";
import { projectsStatePath, taskFilesDir } from "./paths.js";
import { ProjectsStore, resolveMergedProject, type ProjectsState } from "./projectsStore.js";
import { defaultTaskFile, TaskFileStore } from "./taskFile.js";
import {
  errorResult,
  isDirectChannel,
  okResult,
  OTHER_PROJECT_SLUG,
  OWNER_TASK_TENANT,
  type NextStep,
  type OwnerChannel,
  type OwnerProject,
  type OwnerTask,
  type TaskFile,
  type TaskKind,
  type TaskOrigin,
  type ToolResult,
  type DirectChannel,
} from "./types.js";

/** Platform and chat of the owner inbox (design decision 5): Kanban wakes the companion there. */
export const OWNER_INBOX_PLATFORM = "joshu_inbox";
export const OWNER_INBOX_CHAT_ID = "owner";

const CLOSED_STATUSES = new Set(["done", "archived"]);
const TEAM_BOARD_PREFIX = "team-";
const PROJECT_BOARD_PREFIX = "project-";

export type StartTaskInput = {
  title: string;
  /** What the owner wants, in the owner's words where possible. */
  objective?: string;
  /** Slug or name of a project that exists. */
  project?: string;
  /** Name of a new project when no project fits. */
  newProjectName?: string;
  origin?: TaskOrigin | null;
  /** owner, companion, a worker, or `team:<team slug>`. */
  createdBy?: string;
  kind?: TaskKind;
  /** The question to the owner (kind question). */
  question?: string;
  /** A Kanban task that waits on the answer (kind question). */
  linked?: { board: string; taskId: string } | null;
  waitsOn?: string;
  /** A board of the team project, for a team task (capability team-standup). */
  board?: string;
  idempotencyKey?: string;
  /**
   * The channel that the owner named for the task ("text me when it's done"). A channel that is
   * not set up on the box is not saved, and the start result says so in `namedChannelWarning`.
   */
  namedChannel?: DirectChannel | null;
};

/** The outcome of one run of `writeFinishedTaskEntries` (change box-history-cleanup). */
export type FinishedTaskEntriesRun = {
  /** Ids of the tasks that got a finished task entry in this run. */
  written: string[];
  /** Ids of the tasks whose finished task entry could not be written. */
  failed: string[];
  /**
   * Epoch seconds of the newest finished task that has a finished task entry. When a write
   * failed, the time that the run started from, so the next run tries the same tasks again.
   */
  through: number | null;
  /** The report of action `board_activity` for the project boards, for the archive. */
  boards: KanbanBoardActivity[];
};

/** The outcome of one run of `saveFinishedTaskEntries` (change finished-task-lessons). */
export type FinishedTaskSavesRun = {
  /** Ids of the tasks whose finished task entry Hindsight took in this run. */
  saved: string[];
  /** The error of the save, when Hindsight did not take the finished task entries. */
  error: string | null;
  /**
   * Epoch seconds of the newest finished task whose finished task entry Hindsight took. When the
   * save failed, the time that the run started from, so the next run sends the same tasks again.
   */
  through: number | null;
};

export type TeamNotice = (input: { teamSlug: string; task: OwnerTask; text: string }) => Promise<void>;

export type OwnerTasksServiceOptions = {
  projectRoot: string;
  filesRoot: () => string | null;
  bridge?: KanbanBridgeCall;
  /** The assignee of a new task. Default: the assignee of the default profile. */
  assignee?: () => string;
  boards?: () => string[];
  record?: OwnerMessageRecord;
  /** Tells the team room that the owner said no to a task of a team member (task 2.5). */
  teamNotice?: TeamNotice;
  now?: () => number;
  /** Saves memory items to Hindsight memory. Default: `saveHindsightMemories` (src/hindsightClient.ts). */
  saveMemories?: (items: HindsightMemoryItem[]) => Promise<void>;
  /** Whether a direct channel is set up on the box. Default: `directChannelSetUp` (channelSetup.ts). */
  channelSetUp?: (channel: DirectChannel) => boolean | Promise<boolean>;
};

/** Names of the direct channels for the owner and the companion. */
const CHANNEL_LABEL: Record<DirectChannel, string> = {
  sms: "Text messages",
  email: "Email",
  call: "Phone callbacks",
  slack: "Slack",
  telegram: "Telegram",
};

function notSetUp(channel: DirectChannel): string {
  return `${CHANNEL_LABEL[channel]} ${channel === "sms" || channel === "call" ? "are" : "is"} not set up on this box`;
}

/** The plain error when a named channel is not set up on the box. */
export function channelNotSetUpError(channel: DirectChannel): string {
  return `${notSetUp(channel)}, so the task keeps its channel.`;
}

type TaskChannelListener = (taskId: string, channel: DirectChannel | null) => void;
const taskChannelListeners = new Set<TaskChannelListener>();

/**
 * Register a listener for a change of the named channel of a task (change owner-direct-channels,
 * task 1.2). The owner outbox uses it to drop its cached state of the task, so the next pass reads
 * the new channel. Returns a function that removes the listener.
 */
export function onTaskChannelChanged(listener: TaskChannelListener): () => void {
  taskChannelListeners.add(listener);
  return () => {
    taskChannelListeners.delete(listener);
  };
}

function emitTaskChannelChanged(taskId: string, channel: DirectChannel | null): void {
  for (const listener of taskChannelListeners) {
    try {
      listener(taskId, channel);
    } catch (error) {
      console.warn(`[owner-tasks] task channel listener failed: ${(error as Error).message}`);
    }
  }
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function projectFromBoard(board: string, state: ProjectsState): string {
  for (const [slug, entry] of Object.entries(state.projects)) {
    if (entry.board && entry.board === board) return slug;
  }
  if (board.startsWith(PROJECT_BOARD_PREFIX)) return board.slice(PROJECT_BOARD_PREFIX.length) || OTHER_PROJECT_SLUG;
  return board;
}

/** Name that the owner sees for a slug without a stored name: "chicago-trip" → "Chicago trip". */
export function displayNameFromSlug(slug: string): string {
  if (slug === OTHER_PROJECT_SLUG) return "other";
  const words = slug.replace(/^team-/, "team ").split("-").filter(Boolean).join(" ");
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : slug;
}

export function nextStepOf(summary: KanbanTaskSummary, file: TaskFile | null): NextStep {
  const status = text(summary.status);
  if (CLOSED_STATUSES.has(status)) return "closed";
  // A to-do waits for the owner to start it: nobody acts on it, and nobody asks about it.
  if (file?.kind === "todo") return "none";
  if (status === "blocked") {
    const asksOwner = summary.block_kind === OWNER_QUESTION_BLOCK_KIND || summary.block_cause?.source === "worker";
    if (asksOwner || file?.kind === "question") return file?.waitsOn ? "other_person" : "owner";
    // A capability or a transient block, or a system stop: the companion acts next (or says why).
    return "companion";
  }
  if (file?.waitsOn) return "other_person";
  return "companion";
}

function questionOf(summary: KanbanTaskSummary): string | null {
  const reason = text(summary.block_cause?.reason) || text(summary.block_reason);
  return reason || null;
}

function createdAtIso(value: number | string | undefined): string | null {
  if (value === undefined || value === null || value === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  if (Number.isFinite(n)) return new Date(n < 1e12 ? n * 1000 : n).toISOString();
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

/**
 * Whether the person a task waits on is the sender of an email: the address, or a name in the
 * display name of the sender ("Sam" and "Sam Lee <sam@x.example>").
 */
export function waitsOnSender(waitsOn: string | undefined, sender: string): boolean {
  const wait = text(waitsOn).toLowerCase();
  if (!wait) return false;
  const from = sender.toLowerCase();
  const address = /<([^>]+)>/.exec(from)?.[1]?.trim() ?? (from.includes("@") ? from.trim() : "");
  const name = from.replace(/<[^>]*>/g, " ").replace(/["']/g, " ").trim();
  if (address && (wait.includes(address) || address.split("@")[0] === wait)) return true;
  const words = new Set(name.split(/\s+/).filter((w) => w.length > 1));
  return wait.split(/[\s,]+/).some((w) => w.length > 1 && words.has(w)) || Boolean(name && wait.includes(name));
}

export class OwnerTasksService {
  private readonly bridge: KanbanBridgeCall;
  private readonly files: TaskFileStore;
  private readonly projects: ProjectsStore;
  readonly record: OwnerMessageRecord;
  readonly projectRoot: string;

  constructor(private readonly opts: OwnerTasksServiceOptions) {
    this.bridge = opts.bridge ?? callKanbanBridge;
    this.projectRoot = opts.projectRoot;
    this.files = new TaskFileStore(taskFilesDir(opts.projectRoot));
    this.projects = new ProjectsStore(projectsStatePath(opts.projectRoot));
    this.record = opts.record ?? OwnerMessageRecord.forProject(opts.projectRoot);
  }

  private assignee(): string {
    return (this.opts.assignee ?? eaSchedulingKanbanAssignee)().trim();
  }

  private boards(): string[] {
    return (this.opts.boards ?? listKanbanBoardSlugs)();
  }

  private async call(payload: Parameters<KanbanBridgeCall>[0]): Promise<KanbanBridgeResult> {
    try {
      const out = await this.bridge(payload);
      if (!out || out.success === false) return { success: false, error: out?.error || `kanban ${payload.action} failed` };
      return out;
    } catch (error) {
      return { success: false, error: (error as Error).message || `kanban ${payload.action} failed` };
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Projects

  async listProjects(opts: { includeArchived?: boolean } = {}): Promise<OwnerProject[]> {
    const state = await this.projects.read();
    const slugs = new Set<string>(Object.keys(state.projects));
    const filesRoot = this.opts.filesRoot();
    if (filesRoot) {
      try {
        for (const entry of await fs.readdir(path.join(filesRoot, "Projects"), { withFileTypes: true })) {
          if (entry.isDirectory() && !entry.name.startsWith(".")) slugs.add(entry.name);
        }
      } catch {
        // No Projects folder yet.
      }
    }
    for (const board of this.boards()) {
      if (board.startsWith(PROJECT_BOARD_PREFIX) || board.startsWith(TEAM_BOARD_PREFIX)) slugs.add(projectFromBoard(board, state));
    }
    slugs.add(OTHER_PROJECT_SLUG);
    const out: OwnerProject[] = [];
    for (const slug of [...slugs].sort()) {
      const entry = state.projects[slug];
      const archived = Boolean(entry?.archived || entry?.mergedInto);
      if (archived && !opts.includeArchived) continue;
      out.push({
        slug,
        name: entry?.name || displayNameFromSlug(slug),
        board: this.boardOf(state, slug),
        archived,
        mergedInto: entry?.mergedInto || null,
        createdAt: entry?.createdAt ?? null,
        updatedAt: filesRoot ? await projectFilesUpdatedAt(path.join(filesRoot, "Projects", slug)) : null,
      });
    }
    return out;
  }

  private boardOf(state: ProjectsState, slug: string): string {
    const entry = state.projects[slug];
    if (entry?.board) return entry.board;
    if (slug.startsWith(TEAM_BOARD_PREFIX)) return slug;
    return projectBoardSlug(slug);
  }

  /** Find a project by slug or by name, following merges. */
  async findProject(ref: string): Promise<OwnerProject | null> {
    const wanted = ref.trim();
    if (!wanted) return null;
    const state = await this.projects.read();
    const all = await this.listProjects({ includeArchived: true });
    const lower = wanted.toLowerCase();
    const bySlug = all.find((p) => p.slug === wanted || p.slug === normalizeProjectSlug(wanted));
    const hit = bySlug ?? all.find((p) => p.name.toLowerCase() === lower);
    if (!hit) return null;
    const live = resolveMergedProject(state, hit.slug);
    return all.find((p) => p.slug === live) ?? hit;
  }

  /**
   * Make the board of a project that has none yet. Project other always exists, and a folder in
   * Projects is a project, so a project can be there before its first Kanban task.
   */
  private async ensureBoard(project: OwnerProject): Promise<void> {
    const dir = this.projectDir(project.slug);
    if (!dir || this.boards().includes(project.board)) return;
    await fs.mkdir(dir, { recursive: true });
    const made = await this.call({ action: "ensure_board", slug: project.board, name: project.name, description: "Joshu EA project track", default_workdir: dir });
    if (made.success === false) console.warn(`[owner-projects] board ${project.board} not made: ${made.error}`);
  }

  async createProject(name: string, opts: { slug?: string; board?: string } = {}): Promise<ToolResult<OwnerProject>> {
    const cleanName = name.trim();
    if (!cleanName) return errorResult("name is required");
    const filesRoot = this.opts.filesRoot();
    if (!filesRoot) return errorResult("the files folder of the owner is not set up", 503);
    const slug = normalizeProjectSlug(opts.slug || cleanName);
    const existing = await this.findProject(slug);
    if (existing && !existing.archived) {
      await this.ensureBoard(existing);
      return okResult(existing);
    }
    let board = opts.board || "";
    if (!board) {
      board = await ensureProjectBoard(filesRoot, slug, cleanName, this.bridge);
    } else {
      await fs.mkdir(path.join(filesRoot, "Projects", slug), { recursive: true });
      await this.call({ action: "ensure_board", slug: board, name: cleanName, description: "Joshu team project", default_workdir: path.join(filesRoot, "Projects", slug) });
    }
    const now = new Date(this.now()).toISOString();
    await this.projects.transaction((state) => {
      state.projects[slug] = {
        name: cleanName,
        board: opts.board || "",
        archived: false,
        mergedInto: "",
        createdAt: state.projects[slug]?.createdAt || now,
      };
      return { result: undefined, changed: true };
    });
    const created = await this.findProject(slug);
    return created ? okResult(created, 201) : errorResult("project was not created", 500);
  }

  /**
   * Rename: make a project with the new name and merge the old project into it (design decision 2:
   * a board slug cannot change, and the folder and the board keep the same slug for mail ingress).
   * A new name with the same slug only changes the name.
   */
  async renameProject(ref: string, newName: string): Promise<ToolResult<OwnerProject>> {
    const from = await this.findProject(ref);
    if (!from) return errorResult(`no project ${ref}`, 404);
    const name = newName.trim();
    if (!name) return errorResult("name is required");
    if (from.slug === OTHER_PROJECT_SLUG) return errorResult("project other cannot be renamed");
    const newSlug = normalizeProjectSlug(name);
    if (newSlug === from.slug || from.board.startsWith(TEAM_BOARD_PREFIX)) {
      await this.projects.transaction((state) => {
        const entry = state.projects[from.slug] ?? { name: "", board: "", archived: false, mergedInto: "", createdAt: new Date(this.now()).toISOString() };
        state.projects[from.slug] = { ...entry, name };
        return { result: undefined, changed: true };
      });
      const renamed = await this.findProject(from.slug);
      return renamed ? okResult(renamed) : errorResult("rename failed", 500);
    }
    const target = await this.createProject(name, { slug: newSlug });
    if (!target.ok) return target;
    return this.mergeProject(from.slug, target.value.slug);
  }

  /**
   * Merge `fromRef` into `intoRef`: each open Kanban task of the first board is made again on the
   * second board and archived on the first (Hermes Kanban cannot move a task between boards), the
   * files move, and the first project and its board are archived.
   */
  async mergeProject(fromRef: string, intoRef: string): Promise<ToolResult<OwnerProject>> {
    const from = await this.findProject(fromRef);
    const into = await this.findProject(intoRef);
    if (!from) return errorResult(`no project ${fromRef}`, 404);
    if (!into) return errorResult(`no project ${intoRef}`, 404);
    if (from.slug === into.slug) return errorResult("a project cannot be merged into itself");
    if (from.slug === OTHER_PROJECT_SLUG) return errorResult("project other cannot be merged");
    if (from.board.startsWith(TEAM_BOARD_PREFIX)) return errorResult("a team project cannot be merged");

    await this.ensureBoard(from);
    await this.ensureBoard(into);
    const listed = await this.call({ action: "list", board: from.board, limit: 500, include_body: true, include_activity: true });
    if (listed.success === false) return errorResult(listed.error || "could not read the project board", 502);
    const failures: string[] = [];
    for (const task of listed.tasks ?? []) {
      const id = text(task.task_id);
      if (!id || CLOSED_STATUSES.has(text(task.status))) continue;
      const moved = await this.recreateOnBoard(task, from, into);
      if (!moved) failures.push(id);
    }
    if (failures.length) return errorResult(`could not move Kanban tasks ${failures.join(", ")}`, 502);

    const filesRoot = this.opts.filesRoot();
    if (filesRoot) await moveProjectFiles(filesRoot, from.slug, into.slug, from.name);
    await this.projects.transaction((state) => {
      const entry = state.projects[from.slug] ?? { name: from.name, board: "", archived: false, mergedInto: "", createdAt: new Date(this.now()).toISOString() };
      state.projects[from.slug] = { ...entry, name: entry.name || from.name, archived: true, mergedInto: into.slug };
      return { result: undefined, changed: true };
    });
    await this.call({ action: "archive_board", slug: from.board });
    const result = await this.findProject(into.slug);
    return result ? okResult(result) : errorResult("merge failed", 500);
  }

  private async recreateOnBoard(task: KanbanTaskSummary, from: OwnerProject, into: OwnerProject): Promise<boolean> {
    const id = text(task.task_id);
    const comments = (task.recent_comments ?? [])
      .map((c) => `- ${text(c.author) || "comment"}: ${text(c.body)}`)
      .filter((line) => line.length > 4)
      .join("\n");
    const body = [
      text(task.body),
      `(Moved from project ${from.name} when the owner put it into ${into.name}. Earlier Kanban task ${id}.)`,
      comments ? `Earlier comments:\n${comments}` : "",
    ].filter(Boolean).join("\n\n");
    if (text(task.status) === "running") await this.call({ action: "reclaim", board: from.board, task_id: id, reason: "project merge" });
    const created = await this.call({
      action: "create",
      board: into.board,
      title: text(task.title) || "Task",
      body,
      assignee: text(task.assignee) || undefined,
      skills: task.skills ?? undefined,
      tenant: text(task.tenant) || undefined,
      created_by: text(task.created_by) || undefined,
      goal_mode: Boolean(task.goal_mode),
      workspace_kind: "dir",
      workspace_path: this.projectDir(into.slug) ?? undefined,
    });
    const newId = text(created.task_id);
    if (created.success === false || !newId) return false;
    if (text(task.status) === "blocked") {
      await this.call({
        action: "block",
        board: into.board,
        task_id: newId,
        reason: questionOf(task) || "blocked",
        ...(task.block_kind ? { kind: task.block_kind } : {}),
      });
    }
    const file = await this.files.read(id);
    if (file) {
      await this.files.write({ ...file, taskId: newId, board: into.board, project: into.slug });
      await this.files.remove(id);
    }
    if (text(task.tenant) === OWNER_TASK_TENANT) await this.subscribeInbox(into.board, newId);
    const archived = await this.call({ action: "cancel", board: from.board, task_id: id, reason: `Moved to project ${into.slug} as ${newId}` });
    return archived.success !== false;
  }

  private projectDir(slug: string): string | null {
    const filesRoot = this.opts.filesRoot();
    return filesRoot ? path.join(filesRoot, "Projects", slug) : null;
  }

  // ---------------------------------------------------------------------------------------------
  // Tasks

  private async subscribeInbox(board: string, taskId: string): Promise<boolean> {
    const out = await this.call({
      action: "notify_subscribe",
      board,
      task_id: taskId,
      platform: OWNER_INBOX_PLATFORM,
      chat_id: OWNER_INBOX_CHAT_ID,
      // The gateway authorizes the wake turn by the subscriber: chat id and user id are both "owner".
      user_id: OWNER_INBOX_CHAT_ID,
      chat_type: "dm",
      delivery_mode: "wake",
    });
    return out.success !== false;
  }

  async startTask(
    input: StartTaskInput,
  ): Promise<ToolResult<OwnerTask & { subscribed: boolean; projectIsNew: boolean; namedChannelWarning?: string }>> {
    const title = text(input.title);
    if (!title) return errorResult("title is required");
    const kind: TaskKind = input.kind === "question" ? "question" : input.kind === "todo" ? "todo" : "work";
    if (kind === "question" && !text(input.question)) return errorResult("question is required for a question task");
    const filesRoot = this.opts.filesRoot();
    if (!filesRoot) return errorResult("the files folder of the owner is not set up", 503);

    // The project: one that exists, a new one that the companion names, or project other.
    let project: OwnerProject | null = null;
    let projectIsNew = false;
    if (input.board) {
      const state = await this.projects.read();
      project = await this.findProject(projectFromBoard(input.board, state));
      if (!project) {
        const made = await this.createProject(displayNameFromSlug(projectFromBoard(input.board, state)), {
          slug: projectFromBoard(input.board, state),
          board: input.board,
        });
        if (!made.ok) return made;
        project = made.value;
      }
    } else if (text(input.project)) {
      project = await this.findProject(text(input.project));
      if (!project && !text(input.newProjectName)) return errorResult(`no project ${text(input.project)}; pass newProjectName to make one`, 404);
    }
    if (!project && text(input.newProjectName)) {
      const before = await this.findProject(normalizeProjectSlug(text(input.newProjectName)));
      const made = await this.createProject(text(input.newProjectName));
      if (!made.ok) return made;
      project = made.value;
      projectIsNew = !before;
    }
    if (!project) {
      const other = await this.createProject("other", { slug: OTHER_PROJECT_SLUG });
      if (!other.ok) return other;
      project = other.value;
    }

    await this.ensureBoard(project);

    const assignee = kind === "work" ? this.assignee() : "";
    if (kind === "work" && !assignee) return errorResult("no assignee: a Kanban task without an assignee never runs", 500);
    const origin = input.origin ?? null;
    const createdBy = text(input.createdBy) || "companion";
    const body = taskBody({ title, objective: text(input.objective), origin, kind, question: text(input.question), linked: input.linked ?? null });
    const idempotencyKey = text(input.idempotencyKey) || (origin?.messageId
      ? `owner-task:${origin.channel}:${origin.messageId}:${createHash("sha256").update(title).digest("hex").slice(0, 12)}`
      : undefined);

    const created = await this.call({
      action: "create",
      board: project.board,
      title,
      body,
      ...(assignee ? { assignee } : {}),
      tenant: OWNER_TASK_TENANT,
      created_by: createdBy,
      goal_mode: kind === "work",
      workspace_kind: "dir",
      workspace_path: path.join(filesRoot, "Projects", project.slug),
      ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
    });
    const taskId = text(created.task_id);
    if (created.success === false || !taskId) return errorResult(created.error || "the Kanban task was not created", 502);

    if (kind === "question") {
      const blocked = await this.call({ action: "block", board: project.board, task_id: taskId, reason: text(input.question), kind: OWNER_QUESTION_BLOCK_KIND });
      if (blocked.success === false) return errorResult(blocked.error || "the question was not recorded", 502);
    }
    const now = new Date(this.now()).toISOString();
    // A named channel that is not set up does not stop the start: the task starts without it.
    let namedChannel: DirectChannel | null = null;
    let namedChannelWarning: string | undefined;
    if (input.namedChannel && isDirectChannel(input.namedChannel)) {
      if (await this.isChannelSetUp(input.namedChannel)) namedChannel = input.namedChannel;
      else namedChannelWarning = `${notSetUp(input.namedChannel)}, so the task started without a named channel.`;
    }
    await this.files.write({
      ...defaultTaskFile(taskId, project.board, project.slug, createdBy),
      kind,
      origin,
      waitsOn: text(input.waitsOn),
      namedChannel,
      linked: input.linked ?? null,
      createdAt: now,
    });
    if (namedChannel) emitTaskChannelChanged(taskId, namedChannel);
    const subscribed = kind === "work" ? await this.subscribeInbox(project.board, taskId) : true;
    await this.record.append({
      channel: origin?.channel ?? "system",
      chat: origin?.chatId,
      thread: origin?.threadId,
      direction: "in",
      text: `[task started] ${title}`,
      project: project.slug,
      taskId,
    });
    const state = await this.getTask(taskId);
    if (!state.ok) return state;
    return okResult({ ...state.value, subscribed, projectIsNew, ...(namedChannelWarning ? { namedChannelWarning } : {}) }, 201);
  }

  private toOwnerTask(summary: KanbanTaskSummary, board: string, file: TaskFile | null, state: ProjectsState): OwnerTask {
    const project = file?.project || projectFromBoard(board, state);
    const step = nextStepOf(summary, file);
    return {
      taskId: text(summary.task_id),
      board,
      project,
      projectName: state.projects[project]?.name || displayNameFromSlug(project),
      title: text(summary.title),
      kind: file?.kind ?? "work",
      status: text(summary.status),
      nextStep: step,
      waitsOn: file?.waitsOn ?? "",
      held: file?.held ?? false,
      namedChannel: file?.namedChannel ?? null,
      question: step === "owner" || step === "other_person" ? questionOf(summary) : null,
      result: text(summary.status) === "done" ? text(summary.completion_summary) || null : null,
      createdBy: file?.createdBy || text(summary.created_by) || "unknown",
      origin: file?.origin ?? null,
      linked: file?.linked ?? null,
      createdAt: createdAtIso(summary.created_at),
      completedAt: createdAtIso(summary.completed_at),
    };
  }

  /** Each open task of the box (Kanban tasks with tenant owner on project and team boards). */
  private snapshot: { at: number; tasks: OwnerTask[] } | null = null;
  private snapshotRun: Promise<OwnerTask[]> | null = null;

  /**
   * All tasks, closed ones included, at most `maxAgeMs` old. Reading every project board takes a
   * few seconds on a box with many projects, and the project block and the voice tool task_status
   * read the list on each owner turn, so the list is kept warm (see `startTaskSnapshotRefresh`).
   */
  async allTasksSnapshot(maxAgeMs = 25_000): Promise<OwnerTask[]> {
    if (this.snapshot && this.now() - this.snapshot.at < maxAgeMs) return this.snapshot.tasks;
    return this.refreshTaskSnapshot();
  }

  refreshTaskSnapshot(): Promise<OwnerTask[]> {
    if (!this.snapshotRun) {
      this.snapshotRun = this.listTasks({ includeClosed: true })
        .then((out) => {
          const tasks = out.ok ? out.value : this.snapshot?.tasks ?? [];
          if (out.ok) this.snapshot = { at: this.now(), tasks };
          return tasks;
        })
        .finally(() => {
          this.snapshotRun = null;
        });
    }
    return this.snapshotRun;
  }

  /** A change of a task or a project makes the snapshot old. */
  invalidateTaskSnapshot(): void {
    this.snapshot = null;
  }

  async listTasks(opts: { project?: string; includeClosed?: boolean } = {}): Promise<ToolResult<OwnerTask[]>> {
    const state = await this.projects.read();
    let boards = this.boards().filter((b) => b.startsWith(PROJECT_BOARD_PREFIX) || b.startsWith(TEAM_BOARD_PREFIX));
    if (opts.project) {
      const project = await this.findProject(opts.project);
      if (!project) return errorResult(`no project ${opts.project}`, 404);
      boards = boards.filter((b) => b === project.board);
    }
    const out: OwnerTask[] = [];
    const add = async (summary: KanbanTaskSummary, board: string) => {
      const id = text(summary.task_id);
      if (!id) return;
      if (!opts.includeClosed && CLOSED_STATUSES.has(text(summary.status))) return;
      out.push(this.toOwnerTask(summary, board, await this.files.read(id), state));
    };
    // One bridge process for all boards: the project block reads this list on each owner turn.
    if (!opts.project) {
      const all = await this.call({
        action: "list_tenant",
        tenant: OWNER_TASK_TENANT,
        prefixes: [PROJECT_BOARD_PREFIX, TEAM_BOARD_PREFIX],
        limit: 200,
        include_activity: true,
      });
      if (all.success !== false && Array.isArray(all.tasks)) {
        for (const summary of all.tasks) await add(summary, text(summary.board));
        return okResult(out);
      }
    }
    for (const board of boards) {
      const listed = await this.call({ action: "list", board, tenant: OWNER_TASK_TENANT, limit: 200, include_activity: true });
      if (listed.success === false) continue;
      for (const summary of listed.tasks ?? []) await add(summary, board);
    }
    return okResult(out);
  }

  /** One task by id, from its task file or, without a file, from the boards. */
  async getTask(taskId: string): Promise<ToolResult<OwnerTask>> {
    const id = text(taskId);
    if (!id) return errorResult("taskId is required");
    const state = await this.projects.read();
    const file = await this.files.read(id);
    const boards = file?.board ? [file.board] : this.boards().filter((b) => b.startsWith(PROJECT_BOARD_PREFIX) || b.startsWith(TEAM_BOARD_PREFIX));
    for (const board of boards) {
      const shown = await this.call({ action: "show", board, task_id: id, include_activity: true });
      if (shown.success === false || !shown.task) continue;
      if (text(shown.task.tenant) && text(shown.task.tenant) !== OWNER_TASK_TENANT) return errorResult(`${id} is not a task of the owner`, 404);
      return okResult(this.toOwnerTask(shown.task, board, file, state));
    }
    return errorResult(`no task ${id}`, 404);
  }

  private async fileFor(task: OwnerTask): Promise<TaskFile> {
    return (await this.files.read(task.taskId)) ?? defaultTaskFile(task.taskId, task.board, task.project, task.createdBy);
  }

  /** The owner answers the open question of a task (any channel). */
  async answer(taskId: string, answer: string, channel: OwnerChannel): Promise<ToolResult<OwnerTask>> {
    const words = text(answer);
    if (!words) return errorResult("answer is required");
    const found = await this.getTask(taskId);
    if (!found.ok) return found;
    const task = found.value;
    if (task.nextStep === "closed") return errorResult(`task ${task.taskId} is closed`, 409);
    const comment = await this.call({ action: "comment", board: task.board, task_id: task.taskId, author: `owner (${channel})`, body: `Owner answer: ${words}` });
    if (comment.success === false) return errorResult(comment.error || "the answer was not recorded", 502);
    if (task.linked) {
      const linkedComment = await this.call({ action: "comment", board: task.linked.board, task_id: task.linked.taskId, author: `owner (${channel})`, body: `Owner answer: ${words}` });
      if (linkedComment.success === false) return errorResult(linkedComment.error || "the answer did not reach the linked Kanban task", 502);
      await this.call({ action: "unblock", board: task.linked.board, task_id: task.linked.taskId });
    }
    if (task.kind === "question") {
      const done = await this.call({ action: "complete", board: task.board, task_id: task.taskId, comment: `Owner answered: ${words}` });
      if (done.success === false) return errorResult(done.error || "the question was not closed", 502);
    } else if (task.status === "blocked") {
      const unblocked = await this.call({ action: "unblock", board: task.board, task_id: task.taskId });
      if (unblocked.success === false) return errorResult(unblocked.error || "the task did not continue", 502);
    }
    await this.files.write({ ...(await this.fileFor(task)), held: false, waitsOn: "" });
    await this.noteProject(task, channel, `[answer] ${words}`);
    return this.getTask(task.taskId);
  }

  /** A detail or a change of mind reaches the work: a comment, and a restart of a running worker. */
  async addDetail(taskId: string, detail: string, channel: OwnerChannel): Promise<ToolResult<OwnerTask & { restarted: boolean }>> {
    const words = text(detail);
    if (!words) return errorResult("detail is required");
    const found = await this.getTask(taskId);
    if (!found.ok) return found;
    const task = found.value;
    if (task.nextStep === "closed") return errorResult(`task ${task.taskId} is closed`, 409);
    const comment = await this.call({ action: "comment", board: task.board, task_id: task.taskId, author: `owner (${channel})`, body: `Owner detail: ${words}` });
    if (comment.success === false) return errorResult(comment.error || "the detail was not recorded", 502);
    let restarted = false;
    if (task.status === "running") {
      // A running worker does not read new comments; the next run of the task reads all of them.
      const reclaimed = await this.call({ action: "reclaim", board: task.board, task_id: task.taskId, reason: "owner added a detail" });
      restarted = reclaimed.success !== false && (reclaimed as { reclaimed?: boolean }).reclaimed === true;
    } else if (task.status === "blocked" && task.nextStep === "other_person") {
      // The task waits on another person, and the detail can change what it waits for (a corrected
      // address): the work runs again and reads the detail (change meeting-one-worker-all-guests).
      const unblocked = await this.call({ action: "unblock", board: task.board, task_id: task.taskId });
      restarted = unblocked.success !== false;
      if (restarted) await this.files.write({ ...(await this.fileFor(task)), waitsOn: "" });
    }
    await this.noteProject(task, channel, `[detail] ${words}`);
    const after = await this.getTask(task.taskId);
    if (!after.ok) return after;
    return okResult({ ...after.value, restarted });
  }

  /** The task waits on another person (empty `person` clears it). */
  async waitOn(taskId: string, person: string, note: string, channel: OwnerChannel = "system"): Promise<ToolResult<OwnerTask>> {
    const found = await this.getTask(taskId);
    if (!found.ok) return found;
    const task = found.value;
    if (task.nextStep === "closed") return errorResult(`task ${task.taskId} is closed`, 409);
    const who = text(person);
    if (who && task.status !== "blocked") {
      const blocked = await this.call({ action: "block", board: task.board, task_id: task.taskId, reason: `Waiting on ${who}${text(note) ? `: ${text(note)}` : ""}`, kind: OWNER_QUESTION_BLOCK_KIND });
      if (blocked.success === false) return errorResult(blocked.error || "the wait was not recorded", 502);
    } else if (text(note)) {
      await this.call({ action: "comment", board: task.board, task_id: task.taskId, author: "joshu", body: who ? `Waiting on ${who}: ${text(note)}` : text(note) });
    }
    if (!who && task.status === "blocked" && task.waitsOn) {
      await this.call({ action: "unblock", board: task.board, task_id: task.taskId });
    }
    await this.files.write({ ...(await this.fileFor(task)), waitsOn: who });
    await this.noteProject(task, channel, who ? `[waits on] ${who}` : "[waits on nobody]");
    return this.getTask(task.taskId);
  }

  /**
   * The reply of an outsider to an email that the work on this task sent (change
   * owner-email-companion-turn, design decision 5): a comment with the email, a restart of a running
   * worker, and an unblock when the task waits on that person. A closed task gets nothing.
   */
  async outsiderReply(
    taskId: string,
    sender: string,
    body: string,
  ): Promise<ToolResult<OwnerTask & { unblocked: boolean }>> {
    const found = await this.getTask(taskId);
    if (!found.ok) return found;
    const task = found.value;
    if (task.nextStep === "closed") return errorResult(`task ${task.taskId} is closed`, 409);
    const who = text(sender) || "the other person";
    const comment = await this.call({
      action: "comment",
      board: task.board,
      task_id: task.taskId,
      author: "joshu",
      body: `## Reply from ${who}\n\n${text(body) || "(no text)"}`,
    });
    if (comment.success === false) return errorResult(comment.error || "the reply was not recorded", 502);
    let unblocked = false;
    if (task.status === "blocked" && waitsOnSender(task.waitsOn, who)) {
      const out = await this.call({ action: "unblock", board: task.board, task_id: task.taskId });
      unblocked = out.success !== false;
      if (unblocked) await this.files.write({ ...(await this.fileFor(task)), waitsOn: "" });
    } else if (task.status === "running") {
      await this.call({ action: "reclaim", board: task.board, task_id: task.taskId, reason: "a reply from another person" });
    }
    await this.noteProject(task, "system", `[reply] ${who}`);
    const after = await this.getTask(task.taskId);
    if (!after.ok) return after;
    return okResult({ ...after.value, unblocked });
  }

  /** Owner input complete. */
  async complete(taskId: string, note: string, channel: OwnerChannel): Promise<ToolResult<OwnerTask>> {
    const found = await this.getTask(taskId);
    if (!found.ok) return found;
    const task = found.value;
    if (task.nextStep === "closed") return okResult(task);
    const done = await this.call({ action: "complete", board: task.board, task_id: task.taskId, comment: `Owner said the task is done${text(note) ? `: ${text(note)}` : "."}` });
    if (done.success === false) return errorResult(done.error || "the task was not closed", 502);
    if (task.linked) await this.call({ action: "comment", board: task.linked.board, task_id: task.linked.taskId, author: `owner (${channel})`, body: `Owner closed the question: ${text(note) || "done"}` });
    await this.files.write({ ...(await this.fileFor(task)), held: false });
    await this.noteProject(task, channel, "[complete]");
    return this.getTask(task.taskId);
  }

  /** Owner input delete: stop the work, take the task off the list, tell the team when a member asked. */
  async remove(taskId: string, note: string, channel: OwnerChannel): Promise<ToolResult<OwnerTask>> {
    const found = await this.getTask(taskId);
    if (!found.ok) return found;
    const task = found.value;
    if (task.status === "archived") return okResult(task);
    const cancelled = await this.call({ action: "cancel", board: task.board, task_id: task.taskId, reason: `Owner does not want it${text(note) ? `: ${text(note)}` : ""}` });
    if (cancelled.success === false) return errorResult(cancelled.error || "the task was not stopped", 502);
    // The owner gets nothing more about a deleted task: drop its open outbox items now.
    await import("../ownerChannel/outbox/index.js")
      .then((m) => m.cancelOwnerMessagesForTask(this.opts.projectRoot, task.taskId))
      .catch((error) => console.warn(`[owner-tasks] outbox cancel failed: ${(error as Error).message}`));
    if (task.linked) await this.call({ action: "comment", board: task.linked.board, task_id: task.linked.taskId, author: `owner (${channel})`, body: "Owner does not want this." });
    const teamSlug = task.createdBy.startsWith("team:") ? task.createdBy.slice("team:".length) : "";
    if (teamSlug && this.opts.teamNotice) {
      await this.opts.teamNotice({ teamSlug, task, text: `The owner said no to "${task.title}".${text(note) ? ` ${text(note)}` : ""}` }).catch((error) => {
        console.warn(`[owner-tasks] team notice failed: ${(error as Error).message}`);
      });
    }
    await this.noteProject(task, channel, "[delete]");
    return this.getTask(task.taskId);
  }

  /** Owner input skip (held) and its end. */
  async hold(taskId: string, held: boolean, channel: OwnerChannel): Promise<ToolResult<OwnerTask>> {
    const found = await this.getTask(taskId);
    if (!found.ok) return found;
    const task = found.value;
    if (task.nextStep === "closed") return errorResult(`task ${task.taskId} is closed`, 409);
    await this.files.write({ ...(await this.fileFor(task)), held });
    await this.noteProject(task, channel, held ? "[hold]" : "[unhold]");
    return this.getTask(task.taskId);
  }

  /**
   * The owner starts a to-do (tool task_begin, change owner-email-companion-turn, design decision 4):
   * a new work task in the same project with the words of the to-do and of the owner, then the to-do
   * is completed with "started as task <id>". Hermes Kanban has no action that gives an existing task
   * an assignee, and a new work task takes the path that startTask already runs. When the start
   * fails, the to-do stays open.
   */
  async beginTodo(
    taskId: string,
    words: string,
    channel: OwnerChannel,
    origin: TaskOrigin | null = null,
  ): Promise<ToolResult<OwnerTask & { todoTaskId: string }>> {
    const found = await this.getTask(taskId);
    if (!found.ok) return found;
    const todo = found.value;
    if (todo.kind !== "todo") return errorResult(`task ${todo.taskId} is not a to-do`, 409);
    if (todo.nextStep === "closed") return errorResult(`to-do ${todo.taskId} is closed`, 409);
    const shown = await this.call({ action: "show", board: todo.board, task_id: todo.taskId });
    const saved = text(shown.task?.body).split(/\n\n/)[0] ?? "";
    const objective = [
      saved && saved !== todo.title ? saved : todo.title,
      text(words) ? `The owner said when starting it: ${text(words)}` : "",
      `Started from the to-do "${todo.title}".`,
    ].filter(Boolean).join("\n\n");
    const started = await this.startTask({
      title: todo.title,
      objective,
      kind: "work",
      project: todo.project,
      origin: origin ?? todo.origin,
      createdBy: "owner",
      idempotencyKey: `owner-todo-begin:${todo.taskId}`,
    });
    if (!started.ok) return started;
    const done = await this.call({ action: "complete", board: todo.board, task_id: todo.taskId, comment: `started as task ${started.value.taskId}` });
    if (done.success === false) {
      console.warn(`[owner-tasks] to-do ${todo.taskId} stays open after its start: ${done.error ?? "complete failed"}`);
    }
    await this.noteProject(todo, channel, "[to-do started]");
    this.invalidateTaskSnapshot();
    return okResult({ ...started.value, todoTaskId: todo.taskId });
  }

  /**
   * The route of an older voice service (kept for one release, change owner-direct-channels): a yes
   * to a callback is the named channel `call`, and a no clears the named channel.
   */
  async setCallback(taskId: string, yes: boolean): Promise<ToolResult<OwnerTask>> {
    const found = await this.getTask(taskId);
    if (!found.ok) return found;
    const namedChannel: DirectChannel | null = yes ? "call" : null;
    await this.files.write({ ...(await this.fileFor(found.value)), namedChannel });
    this.invalidateTaskSnapshot();
    emitTaskChannelChanged(taskId, namedChannel);
    return this.getTask(taskId);
  }

  /**
   * Record the channel that the owner named for a task, or clear it with null (glossary term
   * "Named channel"). A channel that is not set up on the box is refused with status 409, and the
   * task keeps its earlier named channel.
   */
  async setNamedChannel(taskId: string, channel: DirectChannel | null): Promise<ToolResult<OwnerTask>> {
    if (channel !== null && !isDirectChannel(channel)) return errorResult(`unknown channel ${String(channel)}`, 400);
    const found = await this.getTask(taskId);
    if (!found.ok) return found;
    if (channel && !(await this.isChannelSetUp(channel))) return errorResult(channelNotSetUpError(channel), 409);
    await this.files.write({ ...(await this.fileFor(found.value)), namedChannel: channel });
    this.invalidateTaskSnapshot();
    emitTaskChannelChanged(taskId, channel);
    return this.getTask(taskId);
  }

  private async isChannelSetUp(channel: DirectChannel): Promise<boolean> {
    if (this.opts.channelSetUp) return Boolean(await this.opts.channelSetUp(channel));
    // Loaded on first use: the checks pull in the Twilio and mail clients.
    const { directChannelSetUp } = await import("./channelSetup.js");
    return directChannelSetUp(this.opts.projectRoot, channel);
  }

  async taskFile(taskId: string): Promise<TaskFile | null> {
    return this.files.read(taskId);
  }

  private async noteProject(task: OwnerTask, channel: OwnerChannel, note: string): Promise<void> {
    await this.record.append({ channel, direction: "in", text: `${note} ${task.title}`.slice(0, 300), project: task.project, taskId: task.taskId });
  }

  /** Morning cleanup (task 2.6): remove each task file whose Kanban task is gone or archived. */
  async cleanupTaskFiles(): Promise<{ removed: string[] }> {
    const removed: string[] = [];
    for (const file of await this.files.list()) {
      const shown = file.board ? await this.call({ action: "show", board: file.board, task_id: file.taskId }) : { success: false };
      const gone = shown.success === false || !shown.task || text(shown.task.status) === "archived";
      if (gone) {
        await this.files.remove(file.taskId);
        removed.push(file.taskId);
      }
    }
    return { removed };
  }

  /** The projects whose project boards the morning cleanup reads: all but the projects of teams. */
  private async cleanupProjects(): Promise<OwnerProject[]> {
    return (await this.listProjects()).filter((project) => !project.board.startsWith(TEAM_BOARD_PREFIX));
  }

  /**
   * Morning cleanup (change box-history-cleanup): write a finished task entry for each owner task
   * that finished after `since` (epoch seconds; null on the first run of a box) into the journal of
   * its project for the owner-local day it finished. A task that already has its entry is skipped,
   * so a run that failed halfway can run again. Throws when the project boards cannot be read.
   */
  async writeFinishedTaskEntries(opts: { since: number | null; timezone: string }): Promise<FinishedTaskEntriesRun> {
    const filesRoot = this.opts.filesRoot();
    if (!filesRoot) throw new Error("the files folder of the owner is not available");
    const projects = await this.cleanupProjects();
    const projectOfBoard = new Map(projects.map((project) => [project.board, project.slug]));
    const report = await this.call({
      action: "board_activity",
      boards: projects.map((project) => project.board),
      tenant: OWNER_TASK_TENANT,
      // A task with no tenant and no idempotency key on a project board is work of the owner too:
      // made with the Kanban tool of Hermes, or before owner projects set the tenant.
      untenanted_without_key: true,
      ...(opts.since === null ? {} : { finished_after: opts.since }),
    });
    if (report.success === false) throw new Error(report.error || "the project boards could not be read");
    const boards = report.boards ?? [];
    const finished = boards
      .flatMap((activity) => (activity.finished ?? []).map((task) => ({ task, slug: projectOfBoard.get(activity.board) })))
      .sort((a, b) => a.task.completed_at - b.task.completed_at);

    const written: string[] = [];
    const failed: string[] = [];
    let newest = opts.since;
    for (const { task, slug } of finished) {
      try {
        if (!slug) throw new Error(`no project for task ${task.task_id}`);
        const dir = path.join(filesRoot, "Projects", slug);
        const file = path.join(dir, journalFileFor(task, opts.timezone));
        const journal = await readTextIfExists(file);
        if (!hasFinishedTaskEntry(journal, task.task_id)) {
          await fs.mkdir(dir, { recursive: true });
          const gap = !journal || journal.endsWith("\n\n") ? "" : journal.endsWith("\n") ? "\n" : "\n\n";
          await fs.appendFile(file, gap + finishedTaskEntry(task, opts.timezone));
          written.push(task.task_id);
        }
        newest = Math.max(newest ?? task.completed_at, task.completed_at);
      } catch (error) {
        failed.push(task.task_id);
        console.warn(`[owner-projects] finished task entry of ${task.task_id} not written: ${(error as Error).message}`);
      }
    }
    return { written, failed, through: failed.length ? opts.since : newest, boards };
  }

  /**
   * Morning cleanup (change finished-task-lessons), after `writeFinishedTaskEntries`: save the
   * finished task entry of each task that finished after `since` to Hindsight memory, one memory
   * item for each finished task, with the task id as the document id. It reads the report of the
   * journal step, so it makes no call to the Kanban bridge. A failed save keeps the time `since`.
   */
  async saveFinishedTaskEntries(opts: {
    boards: KanbanBoardActivity[];
    since: number | null;
    timezone: string;
  }): Promise<FinishedTaskSavesRun> {
    const projectOfBoard = new Map((await this.cleanupProjects()).map((project) => [project.board, project.slug]));
    const finished = opts.boards.flatMap((activity) => {
      const slug = projectOfBoard.get(activity.board);
      return slug ? (activity.finished ?? []).map((task) => ({ task, slug })) : [];
    });
    const batch = nextFinishedTasksToSave(finished, opts.since);
    if (!batch.length) return { saved: [], error: null, through: opts.since };
    try {
      await (this.opts.saveMemories ?? saveHindsightMemories)(
        batch.map(({ task, slug }) => finishedTaskMemoryItem(task, slug, opts.timezone)),
      );
    } catch (error) {
      return { saved: [], error: (error as Error).message, through: opts.since };
    }
    const newest = Math.max(...batch.map(({ task }) => task.completed_at));
    return { saved: batch.map(({ task }) => task.task_id), error: null, through: newest };
  }

  /**
   * Morning cleanup (change box-history-cleanup), after `writeFinishedTaskEntries`: archive each
   * quiet project board of the report, except the project board of project other. The project
   * keeps its folder, so it stays in the list of projects, and its next task gets a new project
   * board (`ensureBoard`).
   */
  async archiveQuietProjectBoards(opts: {
    boards: KanbanBoardActivity[];
    through: number | null;
    days?: number;
  }): Promise<{ archived: string[]; failed: string[] }> {
    const archived: string[] = [];
    const failed: string[] = [];
    const days = opts.days ?? projectBoardArchiveDays();
    if (days <= 0) return { archived, failed };
    const projectOfBoard = new Map((await this.cleanupProjects()).map((project) => [project.board, project]));
    for (const activity of opts.boards) {
      const project = projectOfBoard.get(activity.board);
      const dir = project ? this.projectDir(project.slug) : null;
      if (!project || !dir || project.slug === OTHER_PROJECT_SLUG) continue;
      if (!isQuietProjectBoard(activity, { days, through: opts.through, nowMs: this.now() })) continue;
      await fs.mkdir(dir, { recursive: true });
      const out = await this.call({ action: "archive_board", slug: activity.board });
      if (out.success === false) failed.push(activity.board);
      else archived.push(activity.board);
    }
    if (archived.length) this.invalidateTaskSnapshot();
    return { archived, failed };
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }
}

async function readTextIfExists(file: string): Promise<string> {
  try {
    return await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

/** The opening post of a task: what the owner wants and how the worker ends. */
export function taskBody(input: {
  title: string;
  objective: string;
  origin: TaskOrigin | null;
  kind: TaskKind;
  question: string;
  linked: { board: string; taskId: string } | null;
}): string {
  if (input.kind === "question") {
    return [
      `Question to the owner: ${input.question}`,
      input.linked ? `Kanban task ${input.linked.taskId} on board ${input.linked.board} waits on the answer.` : "",
    ].filter(Boolean).join("\n\n");
  }
  const where = input.origin ? `The owner asked on ${input.origin.channel}.` : "";
  if (input.kind === "todo") {
    return [
      input.objective || input.title,
      where,
      "This is a to-do of the owner (change owner-email-companion-turn). No worker runs it, and nobody asks or reminds the owner about it, until the owner starts it.",
    ].filter(Boolean).join("\n\n");
  }
  return [
    input.objective || input.title,
    where,
    [
      "This is a task of the owner (change owner-projects). Work until it is done, then complete it with a short result",
      "that the owner can read in plain words, and put key lesson in the metadata of the completion: one to three",
      "plain sentences on what worked, what did not work, and what to do the next time a task like it comes (task",
      "lesson, change finished-task-lessons). When you need the owner, block it with kind needs_input and one plain",
      "question. When you wait on another person, call task_wait_on with that person. Comments that start with",
      "\"Owner answer:\" or \"Owner detail:\" are the owner's words: follow them. Note your progress in a short Kanban",
      "comment after each step, because the task can restart from its comments when the owner adds a detail.",
      "When you email somebody other than the owner with nylas_send_message, pass kanbanTaskId with the id of this",
      "Kanban task, so that their reply in that thread comes back to this task.",
    ].join(" "),
  ].filter(Boolean).join("\n\n");
}

async function moveProjectFiles(filesRoot: string, fromSlug: string, intoSlug: string, fromName: string): Promise<void> {
  const fromDir = path.join(filesRoot, "Projects", fromSlug);
  const intoDir = path.join(filesRoot, "Projects", intoSlug);
  let entries: string[];
  try {
    entries = await fs.readdir(fromDir);
  } catch {
    return;
  }
  await fs.mkdir(intoDir, { recursive: true });
  for (const name of entries) {
    const src = path.join(fromDir, name);
    const dst = path.join(intoDir, name);
    if (name === "about.md" || name === "todo.md") {
      const add = await fs.readFile(src, "utf8").catch(() => "");
      if (add.trim()) {
        const current = await fs.readFile(dst, "utf8").catch(() => "");
        await fs.writeFile(dst, `${current.trimEnd()}\n\n## From project ${fromName}\n\n${add.trim()}\n`);
      }
      await fs.rm(src, { force: true });
      continue;
    }
    let target = dst;
    if (await exists(dst)) target = path.join(intoDir, `${fromSlug}-${name}`);
    await fs.rename(src, target).catch(async () => {
      await fs.cp(src, target, { recursive: true });
      await fs.rm(src, { recursive: true, force: true });
    });
  }
  await fs.rm(fromDir, { recursive: true, force: true }).catch(() => undefined);
}

/** Last change of `about.md` or `todo.md` of a project folder, or null. */
async function projectFilesUpdatedAt(dir: string): Promise<string | null> {
  let latest = 0;
  for (const name of ["about.md", "todo.md"]) {
    try {
      latest = Math.max(latest, (await fs.stat(path.join(dir, name))).mtimeMs);
    } catch {
      // No such file.
    }
  }
  return latest > 0 ? new Date(latest).toISOString() : null;
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}
