/**
 * Candidates of the nudge: the open questions of the owner's tasks (change owner-projects, design
 * decision 10, spec owner-nudge).
 */
import type { OwnerTask, ToolResult } from "../ownerTasks/types.js";
import { isProjectActiveForNudge, rankCandidate, sortCandidates } from "./prioritize.js";
import { isInNudgeWait } from "./state.js";
import type { ProactiveCandidate, ProactiveState } from "./types.js";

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
    if (isInNudgeWait(opts.state, task.taskId)) continue;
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
