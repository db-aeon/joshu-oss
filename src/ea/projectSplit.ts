/**
 * Size check of the project files (spec project-files, change project-split-rule).
 *
 * The proactive tick calls queueDueProjectSplits each hour. For each project whose
 * `about.md` or `todo.md` is larger than the project size limit, it queues one split
 * task on the project board. The worker of the split task does the project split with
 * skill ea-project-split. The check reads file sizes only and never calls an LLM.
 * Terms: openspec/glossary.md, section "Projects".
 */
import fs from "node:fs";
import path from "node:path";

import {
  callKanbanBridge,
  eaKanbanCreateDefaults,
  eaSchedulingKanbanAssignee,
  type KanbanBridgeCall,
} from "../hermesKanbanBridge.js";
import { projectSplitStatePath } from "../proactive/paths.js";
import { ensureProjectBoard } from "./mailCron.js";
import { EA_PROJECT_SPLIT_SKILL, PROJECT_SPLIT_TASK_KIND } from "./mailTypes.js";

/** Default project size limit in bytes. `JOSHU_PROJECT_SPLIT_MAX_BYTES` sets another limit. */
export const DEFAULT_PROJECT_SIZE_LIMIT_BYTES = 30_000;

/** Days after a queued split task before the proactive tick queues another one for the project. */
export const PROJECT_SPLIT_WAIT_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;

export function projectSizeLimitBytes(): number {
  const raw = process.env.JOSHU_PROJECT_SPLIT_MAX_BYTES?.trim();
  const n = raw ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_PROJECT_SIZE_LIMIT_BYTES;
}

export function projectSplitIdempotencyKey(projectSlug: string): string {
  return `project-split:${projectSlug}`;
}

export type ProjectSizes = { aboutBytes: number; todoBytes: number };

export type ProjectSplitQueued = ProjectSizes & {
  projectSlug: string;
  board: string;
  taskId?: string;
  actionTaken?: string;
};

export type QueueDueProjectSplitsResult = {
  queued: ProjectSplitQueued[];
  /** Projects over the project size limit that wait for the 7 days after the last split task. */
  waiting: string[];
  errors: { projectSlug: string; error: string }[];
};

/** Times of the queued split tasks, by project slug (ISO 8601). */
type ProjectSplitState = { queuedAt: Record<string, string> };

function fileBytes(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

/** True when the frontmatter of `about.md` has `status: done`. Reads the start of the file only. */
function isDoneProject(aboutFile: string): boolean {
  let head = "";
  try {
    const fd = fs.openSync(aboutFile, "r");
    try {
      const buf = Buffer.alloc(4096);
      head = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0)).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(head);
  return /^status:\s*["']?done["']?\s*$/m.test(fm?.[1] ?? "");
}

/** Projects in `<filesRoot>/Projects/` that can get a split task, with the sizes of their files. */
export function measureProjects(filesRoot: string): (ProjectSizes & { projectSlug: string })[] {
  const projectsDir = path.join(filesRoot, "Projects");
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: (ProjectSizes & { projectSlug: string })[] = [];
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith("_") || e.name.startsWith(".")) continue;
    const dir = path.join(projectsDir, e.name);
    if (isDoneProject(path.join(dir, "about.md"))) continue;
    out.push({
      projectSlug: e.name,
      aboutBytes: fileBytes(path.join(dir, "about.md")),
      todoBytes: fileBytes(path.join(dir, "todo.md")),
    });
  }
  return out;
}

function readState(file: string): ProjectSplitState {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<ProjectSplitState>;
    return { queuedAt: parsed.queuedAt && typeof parsed.queuedAt === "object" ? parsed.queuedAt : {} };
  } catch {
    return { queuedAt: {} };
  }
}

function writeState(file: string, state: ProjectSplitState): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
}

export function buildProjectSplitTaskBody(opts: ProjectSizes & { projectSlug: string; limitBytes: number }): string {
  return [
    `kind: ${PROJECT_SPLIT_TASK_KIND}`,
    `project_slug: ${opts.projectSlug}`,
    `about_md_bytes: ${opts.aboutBytes}`,
    `todo_md_bytes: ${opts.todoBytes}`,
    `project_size_limit_bytes: ${opts.limitBytes}`,
    "",
    `Project Projects/${opts.projectSlug}/ is over the project size limit.`,
    `Do the project split with the preloaded skill ${EA_PROJECT_SPLIT_SKILL}.`,
  ].join("\n");
}

/**
 * Queue one split task for each project over the project size limit (spec project-files).
 * A project gets no new split task for 7 days after the last one, and the idempotency key
 * returns an open split task instead of a second one.
 */
export async function queueDueProjectSplits(opts: {
  filesRoot: string;
  projectRoot?: string;
  bridge?: KanbanBridgeCall;
  now?: Date;
}): Promise<QueueDueProjectSplitsResult> {
  const bridge = opts.bridge ?? callKanbanBridge;
  const now = opts.now ?? new Date();
  const limitBytes = projectSizeLimitBytes();
  const stateFile = projectSplitStatePath(opts.projectRoot);
  const state = readState(stateFile);
  const result: QueueDueProjectSplitsResult = { queued: [], waiting: [], errors: [] };

  for (const p of measureProjects(opts.filesRoot)) {
    if (p.aboutBytes <= limitBytes && p.todoBytes <= limitBytes) continue;
    const last = Date.parse(state.queuedAt[p.projectSlug] ?? "");
    if (Number.isFinite(last) && now.getTime() - last < PROJECT_SPLIT_WAIT_DAYS * DAY_MS) {
      result.waiting.push(p.projectSlug);
      continue;
    }
    try {
      const board = await ensureProjectBoard(opts.filesRoot, p.projectSlug, undefined, bridge);
      const created = await bridge({
        action: "create",
        board,
        ...eaKanbanCreateDefaults(board),
        title: `Split project: ${p.projectSlug}`,
        body: buildProjectSplitTaskBody({ ...p, limitBytes }),
        assignee: eaSchedulingKanbanAssignee(),
        idempotency_key: projectSplitIdempotencyKey(p.projectSlug),
        skills: [EA_PROJECT_SPLIT_SKILL],
        workspace_kind: "dir",
        workspace_path: path.join(opts.filesRoot, "Projects", p.projectSlug),
      });
      if (!created.success || !created.task_id) {
        result.errors.push({ projectSlug: p.projectSlug, error: created.error ?? "kanban_create_failed" });
        continue;
      }
      state.queuedAt[p.projectSlug] = now.toISOString();
      writeState(stateFile, state);
      result.queued.push({ ...p, board, taskId: created.task_id, actionTaken: created.action_taken });
      console.info(
        `[project-split] split task project=${p.projectSlug} task=${created.task_id} action=${created.action_taken ?? "created"} about_bytes=${p.aboutBytes} todo_bytes=${p.todoBytes} limit_bytes=${limitBytes}`,
      );
    } catch (err) {
      result.errors.push({ projectSlug: p.projectSlug, error: (err as Error).message });
    }
  }
  for (const e of result.errors) {
    console.warn(`[project-split] split task failed project=${e.projectSlug}: ${e.error}`);
  }
  return result;
}
