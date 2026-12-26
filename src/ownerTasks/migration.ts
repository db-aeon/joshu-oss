/**
 * Migration of change owner-projects (task 9.2): at the first start of a box on owner projects, each
 * open realtime goal becomes a task in its project or in project `other`, board `realtime-goals` is
 * archived, and the owner gets no message.
 *
 * It runs once: a marker file in the state folder of owner projects records the run. A run with a
 * failed goal writes no marker, so the next start tries again; each Kanban create has an
 * idempotency key of the goal, so a second run makes no second task.
 */
import fs from "node:fs/promises";
import path from "node:path";

import { resolveJoshuFilesPaths } from "../joshuFilesPaths.js";
import {
  callKanbanBridge,
  eaSchedulingKanbanAssignee,
  OWNER_QUESTION_BLOCK_KIND,
  REALTIME_GOALS_KANBAN_BOARD,
  type KanbanBridgeCall,
} from "../hermesKanbanBridge.js";
import { RealtimeGoalStore } from "../realtimeGoals/store.js";
import { isRealtimeGoalActive, type RealtimeGoalChannel, type RealtimeGoalRecord } from "../realtimeGoals/types.js";
import { ownerTasksService } from "./index.js";
import { ownerProjectsStateDir, taskFilesDir } from "./paths.js";
import { OWNER_INBOX_CHAT_ID, OWNER_INBOX_PLATFORM, taskBody, type OwnerTasksService } from "./service.js";
import { defaultTaskFile, TaskFileStore } from "./taskFile.js";
import { OTHER_PROJECT_SLUG, OWNER_TASK_TENANT, type OwnerChannel, type OwnerProject, type TaskOrigin } from "./types.js";

export const MIGRATION_MARKER_FILE = "realtime-goals-migrated.json";

export type MigrationDeps = {
  service: Pick<OwnerTasksService, "startTask" | "findProject" | "createProject">;
  bridge: KanbanBridgeCall;
  /** Every realtime goal of the box. */
  readGoals: () => Promise<RealtimeGoalRecord[]>;
  /** End the moved goals in the realtime goal state, so the old broker never delivers them. */
  retireGoals: (moved: Map<string, string>) => Promise<void>;
  filesRoot: () => string | null;
  assignee: () => string;
  taskFiles: TaskFileStore;
  markerPath: string;
  now: () => Date;
};

export type MigrationResult = {
  ran: boolean;
  reason?: string;
  migrated: Array<{ goalId: string; taskId: string; question: boolean }>;
  failed: Array<{ goalId: string; error: string }>;
  skipped: number;
  boardArchived: boolean;
};

/** Channel of a task from the channel of a realtime goal. */
export function taskChannelOf(channel: RealtimeGoalChannel | string | undefined): OwnerChannel {
  switch (channel) {
    case "sms":
      return "sms";
    case "slack":
      return "slack";
    case "telegram":
      return "telegram";
    case "jchat":
    case "agui":
      return "jchat";
    case "pstn_voice":
      return "voice";
    case "browser_voice":
      return "jchat_voice";
    default:
      return "system";
  }
}

function originOf(goal: RealtimeGoalRecord): TaskOrigin {
  const o = goal.origin;
  return {
    channel: taskChannelOf(o?.channel),
    ...(o?.replyAddress ? { chatId: o.replyAddress } : {}),
    ...(o?.threadId ? { threadId: o.threadId } : {}),
    ...(goal.sourceMessageId ? { messageId: goal.sourceMessageId } : {}),
  };
}

/** The open question of a goal that waits on the owner, or "" when the goal does not wait. */
export function openQuestionOf(goal: RealtimeGoalRecord): string {
  if (goal.status === "blocked") return (goal.lastBlockReason || goal.lastBlockedPrompt || "").trim() || "The task waits on the owner.";
  if (goal.status === "clarifying") return (goal.clarificationQuestion || "").trim() || "The task waits on the owner.";
  return "";
}

/** A goal that becomes a task: active, and not on its way to a cancel. */
export function isGoalToMigrate(goal: RealtimeGoalRecord): boolean {
  return isRealtimeGoalActive(goal) && goal.status !== "cancelling";
}

function objectiveOf(goal: RealtimeGoalRecord): string {
  const updates = (goal.pendingOwnerUpdates ?? []).map((u) => `- ${u.text}`).join("\n");
  return [
    (goal.objective || goal.title || "").trim(),
    updates ? `Later words of the owner:\n${updates}` : "",
    goal.lastOwnerAnswer ? `The owner's last answer: ${goal.lastOwnerAnswer}` : "",
    `(Moved from realtime goal ${goal.id} when owner projects turned on on this box.)`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

function defaultDeps(projectRoot: string): MigrationDeps {
  const store = new RealtimeGoalStore(projectRoot);
  return {
    service: ownerTasksService(projectRoot),
    bridge: callKanbanBridge,
    readGoals: async () => (await store.read()).goals,
    retireGoals: async (moved) => {
      const at = new Date().toISOString();
      await store.transaction((state) => {
        let changed = false;
        for (const goal of state.goals) {
          const taskId = moved.get(goal.id);
          if (!taskId) continue;
          goal.status = "cancelled";
          goal.cancelledAt = at;
          goal.cancelReason = `moved to task ${taskId} (owner projects)`;
          goal.cancellationReconciledAt = at;
          goal.updatedAt = at;
          goal.delivery = { ...goal.delivery, state: "suppressed" };
          changed = true;
        }
        return { result: undefined, changed };
      });
    },
    filesRoot: () => resolveJoshuFilesPaths(projectRoot)?.filesRoot ?? null,
    assignee: eaSchedulingKanbanAssignee,
    taskFiles: new TaskFileStore(taskFilesDir(projectRoot)),
    markerPath: path.join(ownerProjectsStateDir(projectRoot), MIGRATION_MARKER_FILE),
    now: () => new Date(),
  };
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

async function projectFor(deps: MigrationDeps, goal: RealtimeGoalRecord): Promise<OwnerProject | null> {
  const named = (goal as { project?: unknown }).project;
  if (typeof named === "string" && named.trim()) {
    const found = await deps.service.findProject(named.trim());
    if (found && !found.archived) return found;
  }
  const other = await deps.service.createProject("other", { slug: OTHER_PROJECT_SLUG });
  return other.ok ? other.value : null;
}

/**
 * A goal that waits on the owner becomes a blocked work task with the same question. The Kanban
 * task is blocked before it subscribes to the owner inbox: a new subscription starts after the
 * events so far, so the block wakes nobody and the owner gets no message now.
 */
async function migrateWaitingGoal(deps: MigrationDeps, goal: RealtimeGoalRecord, question: string): Promise<string> {
  const filesRoot = deps.filesRoot();
  if (!filesRoot) throw new Error("the files folder of the owner is not set up");
  const project = await projectFor(deps, goal);
  if (!project) throw new Error("project other is not available");
  const assignee = deps.assignee().trim();
  if (!assignee) throw new Error("no assignee: a Kanban task without an assignee never runs");
  const origin = originOf(goal);
  const title = (goal.title || goal.objective || "Task").trim().slice(0, 200);
  const created = await deps.bridge({
    action: "create",
    board: project.board,
    title,
    body: taskBody({ title, objective: objectiveOf(goal), origin, kind: "work", question: "", linked: null }),
    assignee,
    tenant: OWNER_TASK_TENANT,
    created_by: "owner",
    goal_mode: true,
    workspace_kind: "dir",
    workspace_path: path.join(filesRoot, "Projects", project.slug),
    idempotency_key: `realtime-goal:${goal.id}`,
  });
  const taskId = typeof created.task_id === "string" ? created.task_id : "";
  if (created.success === false || !taskId) throw new Error(created.error || "the Kanban task was not created");
  const blocked = await deps.bridge({ action: "block", board: project.board, task_id: taskId, reason: question, kind: OWNER_QUESTION_BLOCK_KIND });
  if (blocked.success === false) throw new Error(blocked.error || "the question was not recorded");
  const subscribed = await deps.bridge({
    action: "notify_subscribe",
    board: project.board,
    task_id: taskId,
    platform: OWNER_INBOX_PLATFORM,
    chat_id: OWNER_INBOX_CHAT_ID,
    // As in the normal start of a task: the gateway accepts the wake turn only from user "owner".
    user_id: OWNER_INBOX_CHAT_ID,
    chat_type: "dm",
    delivery_mode: "wake",
  });
  if (subscribed.success === false) console.warn(`[owner-projects] migration: ${taskId} not subscribed to the owner inbox: ${subscribed.error}`);
  await deps.taskFiles.write({ ...defaultTaskFile(taskId, project.board, project.slug, "owner"), origin, createdAt: deps.now().toISOString() });
  return taskId;
}

/**
 * Move each open realtime goal to a task, once. Call it at the start of the Joshu API, after the
 * Kanban bridge works. It sends nothing to the owner.
 */
export async function migrateRealtimeGoalsToTasks(projectRoot = process.cwd(), overrides: Partial<MigrationDeps> = {}): Promise<MigrationResult> {
  const deps: MigrationDeps = { ...defaultDeps(projectRoot), ...overrides };
  const result: MigrationResult = { ran: false, migrated: [], failed: [], skipped: 0, boardArchived: false };
  if (await exists(deps.markerPath)) return { ...result, reason: "already_migrated" };
  result.ran = true;

  let goals: RealtimeGoalRecord[];
  try {
    goals = await deps.readGoals();
  } catch (error) {
    return { ...result, reason: `goals not read: ${(error as Error).message}` };
  }
  const moved = new Map<string, string>();
  for (const goal of goals) {
    if (!isGoalToMigrate(goal)) {
      result.skipped += 1;
      continue;
    }
    const question = openQuestionOf(goal);
    try {
      let taskId: string;
      if (question) {
        taskId = await migrateWaitingGoal(deps, goal, question);
      } else {
        const project = await projectFor(deps, goal);
        const started = await deps.service.startTask({
          title: (goal.title || goal.objective || "Task").trim().slice(0, 200),
          objective: objectiveOf(goal),
          ...(project ? { project: project.slug } : {}),
          origin: originOf(goal),
          createdBy: "owner",
          idempotencyKey: `realtime-goal:${goal.id}`,
        });
        if (!started.ok) throw new Error(started.error);
        taskId = started.value.taskId;
      }
      moved.set(goal.id, taskId);
      result.migrated.push({ goalId: goal.id, taskId, question: Boolean(question) });
    } catch (error) {
      result.failed.push({ goalId: goal.id, error: (error as Error).message });
    }
  }

  if (moved.size) {
    await deps.retireGoals(moved).catch((error) => {
      console.warn(`[owner-projects] migration: realtime goals not ended: ${(error as Error).message}`);
    });
  }
  if (result.failed.length) {
    console.warn(`[owner-projects] migration: ${result.failed.length} goal(s) not moved; the next start tries again`);
    return result;
  }

  const archived = await deps.bridge({ action: "archive_board", slug: REALTIME_GOALS_KANBAN_BOARD }).catch((error: Error) => ({ success: false, error: error.message }));
  result.boardArchived = archived.success !== false;
  if (!result.boardArchived) console.warn(`[owner-projects] migration: board ${REALTIME_GOALS_KANBAN_BOARD} not archived: ${archived.error}`);

  await fs.mkdir(path.dirname(deps.markerPath), { recursive: true, mode: 0o700 });
  await fs.writeFile(
    deps.markerPath,
    `${JSON.stringify({ at: deps.now().toISOString(), migrated: result.migrated, skipped: result.skipped, boardArchived: result.boardArchived }, null, 2)}\n`,
    { mode: 0o600 },
  );
  console.info(`[owner-projects] migration: ${result.migrated.length} realtime goal(s) moved to tasks`);
  return result;
}
