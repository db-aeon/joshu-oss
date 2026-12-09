import { Temporal } from "@js-temporal/polyfill";

import type { KanbanBridgeCall } from "../hermesKanbanBridge.js";
import { queueDueProjectSplits } from "../ea/projectSplit.js";
import { normalizeIanaTimezone } from "../ianaTimezone.js";
import { OwnerMessageRecord } from "../ownerChannel/messageRecord.js";
import { ownerTasksService } from "../ownerTasks/index.js";
import { isOwnerProjectsEnabled } from "../ownerTasks/switch.js";
import { readAgentProfile } from "../nylas/profile.js";
import { resolveJoshuFilesPaths } from "../joshuFilesPaths.js";
import { ownerTextChannelFor } from "../ownerTextChannel.js";
import { deliverOwnerTaskNudge, deliverProactiveNudge } from "./delivery.js";
import { pickTopStaleReviewCandidate } from "./hygieneRecord.js";
import { isOwnerAvailableForProactive } from "./meetingWindow.js";
import {
  NUDGE_QUIET_AFTER_OWNER_MESSAGE_MS,
  pickTopProactiveCandidate,
  sweepOwnerTaskCandidates,
  type OwnerTaskSource,
} from "./sweep.js";
import {
  canSendNudge,
  ownerLocalDateString,
  readProactiveState,
  rolloverProactiveState,
  writeProactiveState,
  rememberRefBoard,
} from "./state.js";
import type { ProactiveCandidate, ProactiveLastNudge, ProactiveState, ProactiveTickResult } from "./types.js";
import { isWithinProactiveWindow } from "./workingHours.js";

export type RunProactiveTickOpts = {
  projectRoot?: string;
  /** When true, skip send even if candidate exists (dry run). */
  dryRun?: boolean;
  /** Kanban bridge for the split tasks (tests pass a fake bridge). */
  kanbanBridge?: KanbanBridgeCall;
  /** Switch JOSHU_OWNER_PROJECTS (default: the environment). Tests set it. */
  ownerProjects?: boolean;
  /** The task service (default: the task service of the box). Tests pass a fake. */
  ownerTasks?: OwnerTaskSource & { cleanupTaskFiles(): Promise<{ removed: string[] }> };
  /** The owner message record (default: the record of the box). */
  messageRecord?: Pick<OwnerMessageRecord, "recent">;
  /** Now (tests). */
  now?: Temporal.Instant;
};

/** The morning cleanup of the task files runs at the first tick at or after this owner-local hour. */
export const TASK_FILE_CLEANUP_HOUR = 6;

/**
 * Morning cleanup of the task files (change owner-projects, task 2.6): once each owner-local day,
 * remove each task file whose Kanban task is gone. It sends nothing, so the gates of the nudge do
 * not apply. A failure is logged and tried again at the next tick.
 */
export async function runMorningTaskFileCleanup(
  state: ProactiveState,
  tasks: { cleanupTaskFiles(): Promise<{ removed: string[] }> },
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
    return { ...state, taskFileCleanupDate: today };
  } catch (err) {
    console.warn(`[proactive] task file cleanup failed: ${(err as Error).message}`);
    return state;
  }
}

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

function staleReviewToCandidate(item: {
  taskId: string;
  board: string;
  title: string;
  blockReason: string | null;
}): ProactiveCandidate {
  return {
    taskId: item.taskId,
    board: item.board,
    title: item.title,
    status: "blocked",
    blockReason: item.blockReason,
    rankScore: 500,
    rankSignals: {},
  };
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

  const ownerProjects = opts.ownerProjects ?? isOwnerProjectsEnabled();
  const nowInstant = opts.now ?? Temporal.Now.instant();
  const today = ownerLocalDateString(tz, nowInstant);
  let state = rolloverProactiveState(readProactiveState(projectRoot, tz), today);
  const ownerTasks = ownerProjects ? (opts.ownerTasks ?? ownerTasksService(projectRoot)) : null;
  if (ownerTasks) {
    state = await runMorningTaskFileCleanup(state, ownerTasks, tz, today, nowInstant);
  }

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

  // An owner question from the proactive sweep first, then a stale-review question.
  // With switch JOSHU_OWNER_PROJECTS on: only the open questions of tasks (design decision 10).
  let nudgeKind: "nudge" | "stale_review" = "nudge";
  let candidate: ProactiveCandidate | null = ownerTasks
    ? ((
        await sweepOwnerTaskCandidates({
          tasks: ownerTasks,
          filesRoot: paths.filesRoot,
          state,
          recentlyMessaged: await recentlyMessagedTaskIds(
            opts.messageRecord ?? OwnerMessageRecord.forProject(projectRoot),
            nowInstant.epochMilliseconds,
          ),
        })
      )[0] ?? null)
    : await pickTopProactiveCandidate({
        filesRoot: paths.filesRoot,
        projectRoot,
        state,
        today,
      });

  if (!candidate && !ownerTasks) {
    const stale = pickTopStaleReviewCandidate(state);
    if (stale) {
      candidate = staleReviewToCandidate(stale);
      nudgeKind = "stale_review";
    }
  }

  if (!candidate) {
    writeProactiveState(state, projectRoot);
    return { ok: true, action: "skipped", reason: "no_candidates" };
  }

  // No owner mobile and no email route: skip before the meeting check and the compose,
  // so a box without a route does not spend a Hermes turn each hour.
  // The owner outbox keeps an undelivered item for jChat, so the switch on needs no route here.
  if (!ownerTasks && !ownerTextChannelFor(projectRoot)) {
    writeProactiveState(state, projectRoot);
    return { ok: true, action: "skipped", reason: "no_delivery_channel", candidate };
  }

  const meeting = await isOwnerAvailableForProactive(projectRoot);
  if (!meeting.ok) {
    writeProactiveState(state, projectRoot);
    return {
      ok: true,
      action: "skipped",
      reason: meeting.reason ?? "owner_in_meeting",
      candidate,
    };
  }

  if (opts.dryRun) {
    return { ok: true, action: "skipped", reason: "dry_run", candidate };
  }

  const delivery: { delivered: boolean; channel?: string; routeChannel?: string; error?: string; body?: string } = ownerTasks
    ? await deliverOwnerTaskNudge({ candidate, projectRoot })
    : await deliverProactiveNudge({ candidate, projectRoot, nudgeKind });
  if (!delivery.delivered) {
    return {
      ok: false,
      action: "error",
      reason: delivery.error ?? "delivery_failed",
      candidate,
    };
  }

  const lastNudge: ProactiveLastNudge = {
    taskId: candidate.taskId,
    board: candidate.board,
    title: candidate.title,
    blockReason: candidate.blockReason,
    sentAt: new Date().toISOString(),
    channel: delivery.routeChannel ?? delivery.channel ?? "unknown",
    body: delivery.body,
  };

  state = applySentNudge(state, lastNudge, today);
  // No reply words with the switch on: an owner text is never read as nudge feedback.
  if (ownerTasks) state = { ...state, feedbackPending: false };
  writeProactiveState(state, projectRoot);

  console.info(
    `[proactive] ${nudgeKind} sent task=${candidate.taskId} board=${candidate.board} channel=${delivery.channel}`,
  );

  return { ok: true, action: "sent", candidate, channel: ownerTasks ? lastNudge.channel : delivery.channel, nudge: lastNudge };
}

export function applySentNudge(
  state: ProactiveState,
  nudge: ProactiveLastNudge,
  today?: string,
): ProactiveState {
  const nudgedTaskIds = state.nudgedTaskIds.includes(nudge.taskId)
    ? state.nudgedTaskIds
    : [...state.nudgedTaskIds, nudge.taskId];
  const lastOnboardingNudgeDate =
    nudge.board === "ea-onboarding" && today ? today : state.lastOnboardingNudgeDate ?? null;
  return {
    ...rememberRefBoard(state, nudge.taskId, nudge.board),
    sentCount: state.sentCount + 1,
    lastNudge: nudge,
    feedbackPending: true,
    lastOwnerReplyAt: null,
    nudgedTaskIds,
    lastOnboardingNudgeDate,
  };
}
