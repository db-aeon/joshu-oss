import { listBlockedOnBoard, type BlockedKanbanRow } from "./crossBoardKanban.js";
import { listKanbanBoardSlugs } from "./boards.js";
import {
  projectSlugFromBoard,
  rankCandidate,
  sortCandidates,
  isProjectActiveForNudge,
  applyRankBoost,
} from "./prioritize.js";
import { isDateStaleForNudge } from "./stale.js";
import type { ProactiveCandidate, ProactiveState } from "./types.js";
import { wasTaskNudgedToday, wasOnboardingNudgedToday } from "./state.js";
import {
  EA_ONBOARDING_KANBAN_BOARD,
  OWNER_QUESTION_BLOCK_KIND,
  REALTIME_GOALS_KANBAN_BOARD,
} from "../hermesKanbanBridge.js";
import {
  isOnboardingCandidateSuppressed,
  isOnboardingSetupDebt,
  ONBOARDING_RANK_BOOST,
} from "../onboarding/onboardingProactive.js";
import { isOnboardingKanbanBody } from "../onboarding/promptState.js";
import type { OwnerTask, ToolResult } from "../ownerTasks/types.js";

/**
 * Owner question: a blocked task with block kind `needs_input` (openspec/glossary.md).
 * The text of the block reason does not count.
 */
export function isOwnerQuestion(row: Pick<BlockedKanbanRow, "status" | "block_kind">): boolean {
  return row.status === "blocked" && row.block_kind === OWNER_QUESTION_BLOCK_KIND;
}

/** The realtime-goal broker sends the questions of board `realtime-goals` to the owner itself. */
function isBrokerBoard(board: string): boolean {
  return board === REALTIME_GOALS_KANBAN_BOARD;
}

/** Proactive sweep check for one blocked task. Returns null when the task cannot get a nudge. */
export async function toProactiveCandidate(
  row: Pick<BlockedKanbanRow, "task_id" | "title" | "status" | "body" | "block_reason" | "block_kind" | "created_at_ms">,
  board: string,
  filesRoot: string,
  projectRoot: string,
): Promise<ProactiveCandidate | null> {
  if (isBrokerBoard(board)) return null;
  if (!isOwnerQuestion(row)) return null;

  const taskText = `${row.title ?? ""}\n${row.body ?? ""}`;
  if (!isOnboardingKanbanBody(row.body) && isDateStaleForNudge(taskText)) return null;

  if (isOnboardingCandidateSuppressed(projectRoot, board, row.body)) return null;

  const projectSlug = projectSlugFromBoard(board);
  if (!isProjectActiveForNudge(filesRoot, projectSlug)) return null;

  const createdAt =
    row.created_at_ms != null ? new Date(row.created_at_ms).toISOString() : null;
  let candidate = rankCandidate(
    {
      taskId: row.task_id,
      board,
      title: row.title?.trim() || "(untitled)",
      status: row.status ?? "blocked",
      blockReason: row.block_reason ?? null,
      body: row.body,
      projectSlug,
      createdAt,
    },
    filesRoot,
  );

  if (board === EA_ONBOARDING_KANBAN_BOARD && (await isOnboardingSetupDebt(projectRoot, board))) {
    candidate = applyRankBoost(candidate, -ONBOARDING_RANK_BOOST);
  }

  return candidate;
}

/** Collect blocked owner-input tasks across all Kanban boards on the box. */
export async function sweepProactiveCandidates(opts: {
  filesRoot: string;
  projectRoot: string;
  state: ProactiveState;
  today?: string;
}): Promise<ProactiveCandidate[]> {
  const { filesRoot, projectRoot, state } = opts;
  const today = opts.today;
  const onboardingCapHit =
    today != null && wasOnboardingNudgedToday(state, today);
  const raw: ProactiveCandidate[] = [];

  for (const board of listKanbanBoardSlugs()) {
    if (onboardingCapHit && board === EA_ONBOARDING_KANBAN_BOARD) continue;
    if (isBrokerBoard(board)) continue;
    const rows = await listBlockedOnBoard(board, { limit: 50 });
    for (const row of rows) {
      const c = await toProactiveCandidate(row, board, filesRoot, projectRoot);
      if (c && !wasTaskNudgedToday(state, c.taskId)) raw.push(c);
    }
  }

  return sortCandidates(raw);
}

export async function pickTopProactiveCandidate(opts: {
  filesRoot: string;
  projectRoot: string;
  state: ProactiveState;
  today?: string;
}): Promise<ProactiveCandidate | null> {
  const candidates = await sweepProactiveCandidates(opts);
  return candidates[0] ?? null;
}

// -------------------------------------------------------------------------------------------------
// Switch JOSHU_OWNER_PROJECTS on (change owner-projects, design decision 10, spec owner-nudge).

/** The part of the task service that the nudge reads. */
export type OwnerTaskSource = {
  listTasks(opts?: { project?: string; includeClosed?: boolean }): Promise<ToolResult<OwnerTask[]>>;
};

/** A message to the owner about a task in this time (the question itself) means no nudge yet. */
export const NUDGE_QUIET_AFTER_OWNER_MESSAGE_MS = 12 * 60 * 60_000;

/**
 * A task can get a nudge: its next step is the owner (blocked with `needs_input`, waits on nobody),
 * and the owner did not hold it with skip. A Kanban task that is not a task never comes here,
 * because the task service lists only Kanban tasks with tenant `owner`.
 */
export function isNudgeableOwnerTask(task: Pick<OwnerTask, "nextStep" | "held" | "waitsOn">): boolean {
  return task.nextStep === "owner" && !task.held && !task.waitsOn;
}

/** Candidates of the nudge from the open questions of tasks, best first. */
export async function sweepOwnerTaskCandidates(opts: {
  tasks: OwnerTaskSource;
  filesRoot: string;
  state: ProactiveState;
  /** Task ids that got a message to the owner within NUDGE_QUIET_AFTER_OWNER_MESSAGE_MS. */
  recentlyMessaged?: Set<string>;
}): Promise<ProactiveCandidate[]> {
  const listed = await opts.tasks.listTasks();
  if (!listed.ok) {
    console.warn(`[proactive] task list failed: ${listed.error}`);
    return [];
  }
  const raw: ProactiveCandidate[] = [];
  for (const task of listed.value) {
    if (!isNudgeableOwnerTask(task)) continue;
    if (wasTaskNudgedToday(opts.state, task.taskId)) continue;
    if (opts.recentlyMessaged?.has(task.taskId)) continue;
    if (!isProjectActiveForNudge(opts.filesRoot, task.project)) continue;
    const candidate = rankCandidate(
      {
        taskId: task.taskId,
        board: task.board,
        title: task.title || "(untitled)",
        status: task.status || "blocked",
        blockReason: task.question,
        projectSlug: task.project,
        projectName: task.projectName,
        createdAt: task.createdAt,
      },
      opts.filesRoot,
    );
    raw.push(candidate);
  }
  return sortCandidates(raw);
}
