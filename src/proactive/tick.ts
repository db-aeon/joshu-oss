import { Temporal } from "@js-temporal/polyfill";

import type { KanbanBridgeCall } from "../hermesKanbanBridge.js";
import type { OwnerTasksService } from "../ownerTasks/service.js";
import { queueDueProjectSplits } from "../ea/projectSplit.js";
import { normalizeIanaTimezone } from "../ianaTimezone.js";
import { OwnerMessageRecord } from "../ownerChannel/messageRecord.js";
import { ownerTasksService } from "../ownerTasks/index.js";
import { readAgentProfile } from "../nylas/profile.js";
import { resolveJoshuFilesPaths } from "../joshuFilesPaths.js";
import { deliverOwnerTaskNudge } from "./delivery.js";
import { isOwnerAvailableForProactive } from "./meetingWindow.js";
import {
  NUDGE_QUIET_AFTER_OWNER_MESSAGE_MS,
  sweepOwnerTaskCandidates,
  type OwnerTaskSource,
} from "./sweep.js";
import {
  canSendNudge,
  ownerLocalDateString,
  readProactiveState,
  recordNudgedTask,
  rememberNudgedTask,
  rolloverProactiveState,
  writeProactiveState,
} from "./state.js";
import type { ProactiveLastNudge, ProactiveState, ProactiveTickResult } from "./types.js";
import { isWithinProactiveWindow } from "./workingHours.js";

export type RunProactiveTickOpts = {
  projectRoot?: string;
  /** When true, skip send even if candidate exists (dry run). */
  dryRun?: boolean;
  /** Kanban bridge for the split tasks (tests pass a fake bridge). */
  kanbanBridge?: KanbanBridgeCall;
  /** The task service (default: the task service of the box). Tests pass a fake. */
  ownerTasks?: OwnerTaskSource & MorningCleanupTasks;
  /** The owner message record (default: the record of the box). */
  messageRecord?: Pick<OwnerMessageRecord, "recent">;
  /** Now (tests). */
  now?: Temporal.Instant;
};

/** What the morning cleanup needs from the task service. */
export type MorningCleanupTasks = Pick<
  OwnerTasksService,
  "cleanupTaskFiles" | "writeFinishedTaskEntries" | "saveFinishedTaskEntries" | "archiveQuietProjectBoards"
>;

/** The morning cleanup of the task files runs at the first tick at or after this owner-local hour. */
export const TASK_FILE_CLEANUP_HOUR = 6;

/**
 * Morning cleanup (change owner-projects, task 2.6, and change box-history-cleanup): once each
 * owner-local day, remove each task file whose Kanban task is gone, write a finished task entry for
 * each task that finished, save the new finished task entries to Hindsight memory (change
 * finished-task-lessons), and then archive the quiet project boards. It sends nothing, so the
 * gates of the nudge do not apply. A failure of the task files is tried again at the next tick; a
 * failure of the other steps is logged and tried again the next day.
 */
export async function runMorningTaskFileCleanup(
  state: ProactiveState,
  tasks: MorningCleanupTasks,
  timezone: string,
  today: string,
  now: Temporal.Instant = Temporal.Now.instant(),
): Promise<ProactiveState> {
  if (state.taskFileCleanupDate === today) return state;
  const hour = now.toZonedDateTimeISO(normalizeIanaTimezone(timezone)).hour;
  if (hour < TASK_FILE_CLEANUP_HOUR) return state;
  try {
    const out = await tasks.cleanupTaskFiles();
    if (out.removed.length) console.info(`[proactive] task files removed: ${out.removed.join(", ")}`);
  } catch (err) {
    console.warn(`[proactive] task file cleanup failed: ${(err as Error).message}`);
    return state;
  }
  return { ...state, taskFileCleanupDate: today, ...(await cleanUpProjectBoards(state, tasks, timezone)) };
}

/**
 * Write the finished task entries, then archive the quiet project boards (change
 * box-history-cleanup). The archive does not run when the finished task entries failed, so a
 * project board never goes before its finished tasks are in the journal. Returns the new
 * `finishedTaskEntriesThrough`, or nothing when it did not change.
 */
async function cleanUpProjectBoards(
  state: ProactiveState,
  tasks: MorningCleanupTasks,
  timezone: string,
): Promise<Pick<ProactiveState, "finishedTaskEntriesThrough" | "finishedTaskRetainThrough">> {
  const entriesSince = state.finishedTaskEntriesThrough ?? null;
  const savesSince = state.finishedTaskRetainThrough ?? null;
  // The journal step reads from the older of the two times, so the save step also sees the
  // finished tasks that have an entry but no save yet. An entry that is there is not written again.
  const since = entriesSince === null || savesSince === null ? null : Math.min(entriesSince, savesSince);
  let run;
  try {
    run = await tasks.writeFinishedTaskEntries({ since, timezone });
  } catch (err) {
    console.warn(`[proactive] finished task entries failed: ${(err as Error).message}`);
    return {};
  }
  console.info(
    `[proactive] finished task entries: ${run.written.length} written` +
      (run.failed.length ? `, not written: ${run.failed.join(", ")}` : ""),
  );
  let saves;
  try {
    saves = await tasks.saveFinishedTaskEntries({ boards: run.boards, since: savesSince, timezone });
  } catch (err) {
    saves = { saved: [], error: (err as Error).message, through: savesSince };
  }
  console.info(
    `[proactive] finished task entries saved to Hindsight: ${saves.saved.length}` + (saves.error ? `; save failed: ${saves.error}` : ""),
  );
  // A project board stays until each of its finished tasks has an entry and a save; the next
  // daily run could not read the finished tasks of an archived board.
  const archiveThrough = run.through === null || saves.through === null ? null : Math.min(run.through, saves.through);
  try {
    const out = await tasks.archiveQuietProjectBoards({ boards: run.boards, through: archiveThrough });
    if (out.archived.length || out.failed.length) {
      console.info(
        `[proactive] quiet project boards archived: ${out.archived.join(", ") || "none"}` +
          (out.failed.length ? `; not archived: ${out.failed.join(", ")}` : ""),
      );
    }
  } catch (err) {
    console.warn(`[proactive] archive of quiet project boards failed: ${(err as Error).message}`);
  }
  return {
    ...(run.through === null ? {} : { finishedTaskEntriesThrough: run.through }),
    ...(saves.through === null ? {} : { finishedTaskRetainThrough: saves.through }),
  };
}

/** At most this many composes in one run: each compose of a declined nudge costs one Hermes turn. */
export const NUDGE_COMPOSES_PER_TICK = 3;

/** Task ids that got a message to the owner (usually their question) in the quiet time before a nudge. */
async function recentlyMessagedTaskIds(
  record: Pick<OwnerMessageRecord, "recent">,
  nowMs: number,
): Promise<Set<string>> {
  const out = new Set<string>();
  const messages = await record.recent(500).catch(() => []);
  for (const m of messages) {
    if (m.direction !== "out" || !m.taskId) continue;
    const at = Date.parse(m.at);
    if (Number.isFinite(at) && nowMs - at < NUDGE_QUIET_AFTER_OWNER_MESSAGE_MS) out.add(m.taskId);
  }
  return out;
}

/** Deterministic hourly entry — no LLM on sweep; compose may use Hermes. */
export async function runProactiveTick(opts: RunProactiveTickOpts = {}): Promise<ProactiveTickResult> {
  const projectRoot = opts.projectRoot ?? process.cwd();
  const paths = resolveJoshuFilesPaths(projectRoot);
  if (!paths?.filesRoot) {
    return { ok: false, action: "skipped", reason: "files_root_unavailable" };
  }

  // The size check of the project files runs before the gates of the owner nudge: a split
  // task is not a nudge, so working hours and the daily nudge cap do not apply (spec project-files).
  await queueDueProjectSplits({ filesRoot: paths.filesRoot, projectRoot, bridge: opts.kanbanBridge }).catch((err) => {
    console.warn(`[proactive] project size check failed: ${(err as Error).message}`);
  });

  const profile = readAgentProfile(projectRoot);
  const tz = profile?.timezone?.trim();
  if (!tz) {
    return { ok: false, action: "skipped", reason: "missing_timezone" };
  }

  const nowInstant = opts.now ?? Temporal.Now.instant();
  const today = ownerLocalDateString(tz, nowInstant);
  let state = rolloverProactiveState(readProactiveState(projectRoot, tz), today);
  const ownerTasks = opts.ownerTasks ?? ownerTasksService(projectRoot);
  state = await runMorningTaskFileCleanup(state, ownerTasks, tz, today, nowInstant);

  const window = isWithinProactiveWindow(profile, state.preferences);
  if (!window.ok) {
    writeProactiveState(state, projectRoot);
    return { ok: true, action: "skipped", reason: window.reason ?? "outside_window" };
  }

  const cap = canSendNudge(state);
  if (!cap.ok) {
    writeProactiveState(state, projectRoot);
    return { ok: true, action: "skipped", reason: cap.reason ?? "daily_cap" };
  }

  // Only the open questions of tasks (design decision 10 of change owner-projects).
  const candidates = await sweepOwnerTaskCandidates({
    tasks: ownerTasks,
    filesRoot: paths.filesRoot,
    state,
    recentlyMessaged: await recentlyMessagedTaskIds(
      opts.messageRecord ?? OwnerMessageRecord.forProject(projectRoot),
      nowInstant.epochMilliseconds,
    ),
  });

  const top = candidates[0];
  if (!top) {
    writeProactiveState(state, projectRoot);
    return { ok: true, action: "skipped", reason: "no_candidates" };
  }

  const meeting = await isOwnerAvailableForProactive(projectRoot);
  if (!meeting.ok) {
    writeProactiveState(state, projectRoot);
    return {
      ok: true,
      action: "skipped",
      reason: meeting.reason ?? "owner_in_meeting",
      candidate: top,
    };
  }

  if (opts.dryRun) {
    return { ok: true, action: "skipped", reason: "dry_run", candidate: top };
  }

  const declined: NonNullable<ProactiveTickResult["declined"]> = [];
  for (const candidate of candidates.slice(0, NUDGE_COMPOSES_PER_TICK)) {
    const delivery = await deliverOwnerTaskNudge({ candidate, projectRoot });

    if (delivery.declined) {
      // Saved before the next compose, so a failed send after it does not lose the nudge wait.
      state = recordNudgedTask(state, candidate.taskId);
      writeProactiveState(state, projectRoot);
      declined.push({ taskId: candidate.taskId, reason: delivery.declined });
      console.info(`[proactive] nudge declined task=${candidate.taskId} board=${candidate.board}`);
      continue;
    }
    const declinedField = declined.length ? { declined } : {};
    if (!delivery.delivered) {
      return {
        ok: false,
        action: "error",
        reason: delivery.error ?? "delivery_failed",
        candidate,
        ...declinedField,
      };
    }

    const lastNudge: ProactiveLastNudge = {
      taskId: candidate.taskId,
      board: candidate.board,
      title: candidate.title,
      blockReason: candidate.blockReason,
      sentAt: new Date().toISOString(),
      channel: delivery.routeChannel ?? "unknown",
      body: delivery.body,
    };

    state = applySentNudge(state, lastNudge);
    writeProactiveState(state, projectRoot);

    console.info(`[proactive] nudge sent task=${candidate.taskId} board=${candidate.board} channel=${lastNudge.channel}`);

    return { ok: true, action: "sent", candidate, channel: lastNudge.channel, nudge: lastNudge, ...declinedField };
  }

  return { ok: true, action: "skipped", reason: "nothing_to_ask", declined };
}

export function applySentNudge(state: ProactiveState, nudge: ProactiveLastNudge): ProactiveState {
  return { ...rememberNudgedTask(state, nudge), sentCount: state.sentCount + 1 };
}
