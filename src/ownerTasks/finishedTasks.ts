/**
 * Finished task entries and quiet project boards (change box-history-cleanup).
 *
 * A finished task entry is a section in the journal of a project that tells what came out of one
 * finished task, copied from its project board. A quiet project board has no open Kanban task and
 * no change for a number of days. Terms: openspec/glossary.md.
 */
import { Temporal } from "@js-temporal/polyfill";
import type { KanbanBoardActivity, KanbanFinishedTask } from "../hermesKanbanBridge.js";
import type { HindsightMemoryItem } from "../hindsightClient.js";
import { normalizeKanbanCreatedAtMs } from "../proactive/crossBoardKanban.js";
import { ownerLocalDateString } from "../proactive/state.js";
import { normalizeIanaTimezone } from "../ianaTimezone.js";

/** The start of the heading of a finished task entry. */
export const FINISHED_TASK_HEADING = "## Finished task:";

/** The most characters of each part of a finished task entry (summary, details, comment). */
export const ENTRY_PART_MAX_CHARS = 2000;

/** The most characters of one line of the details of a finished task entry. */
const DETAIL_LINE_MAX_CHARS = 200;

/** Days without a change before a project board is quiet, unless JOSHU_PROJECT_BOARD_ARCHIVE_DAYS says otherwise. */
export const DEFAULT_PROJECT_BOARD_ARCHIVE_DAYS = 30;

/**
 * The days of JOSHU_PROJECT_BOARD_ARCHIVE_DAYS. An empty value gives the default. 0, a negative
 * number, or a value that is not a number turns the archive off and gives 0.
 */
export function projectBoardArchiveDays(raw = process.env.JOSHU_PROJECT_BOARD_ARCHIVE_DAYS): number {
  const value = raw?.trim();
  if (!value) return DEFAULT_PROJECT_BOARD_ARCHIVE_DAYS;
  const days = Number(value);
  return Number.isFinite(days) && days > 0 ? days : 0;
}

function cut(value: string, max: number): string {
  const clean = value.trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** The name of the journal file for the owner-local day when the task finished. */
export function journalFileFor(task: KanbanFinishedTask, timezone: string): string {
  const ms = normalizeKanbanCreatedAtMs(task.completed_at) ?? 0;
  return `journal_${ownerLocalDateString(timezone, Temporal.Instant.fromEpochMilliseconds(ms))}.md`;
}

function finishedAtText(task: KanbanFinishedTask, timezone: string): string {
  const tz = normalizeIanaTimezone(timezone);
  const at = Temporal.Instant.fromEpochMilliseconds(normalizeKanbanCreatedAtMs(task.completed_at) ?? 0).toZonedDateTimeISO(tz);
  return `${at.toPlainDate().toString()} ${at.toPlainTime().toString({ smallestUnit: "minute" })} (${tz})`;
}

function detailLines(metadata: Record<string, unknown> | null): string {
  if (!metadata || typeof metadata !== "object") return "";
  const lines = Object.entries(metadata).map(([key, value]) =>
    cut(`- ${key}: ${typeof value === "string" ? oneLine(value) : JSON.stringify(value)}`, DETAIL_LINE_MAX_CHARS),
  );
  return cut(lines.join("\n"), ENTRY_PART_MAX_CHARS);
}

/** The text of the finished task entry of one task, which ends with an empty line. */
export function finishedTaskEntry(task: KanbanFinishedTask, timezone: string): string {
  const title = oneLine(task.title || "(no title)");
  const parts = [`${FINISHED_TASK_HEADING} ${title} (${task.task_id})`, `Finished: ${finishedAtText(task, timezone)}`];
  if (task.summary?.trim()) parts.push(`Summary: ${cut(task.summary, ENTRY_PART_MAX_CHARS)}`);
  // The task lesson (change finished-task-lessons) gets its own line, so a reader finds it.
  const { lesson, ...rest } = task.metadata && typeof task.metadata === "object" ? task.metadata : {};
  if (typeof lesson === "string" && lesson.trim()) parts.push(`Lesson: ${cut(oneLine(lesson), ENTRY_PART_MAX_CHARS)}`);
  // A lesson that is not text (for example a list) stays in the details, so it is not lost.
  const details = detailLines(typeof lesson === "string" ? rest : task.metadata);
  if (details) parts.push(`Details:\n${details}`);
  if (task.last_comment?.trim()) parts.push(`Last comment of the worker:\n${cut(task.last_comment, ENTRY_PART_MAX_CHARS)}`);
  return `${parts.join("\n\n")}\n`;
}

/** True when the journal text already has the finished task entry of the task. */
export function hasFinishedTaskEntry(journal: string, taskId: string): boolean {
  return journal
    .split("\n")
    .some((line) => line.startsWith(FINISHED_TASK_HEADING) && line.trimEnd().endsWith(`(${taskId})`));
}

/**
 * True when the project board is quiet and the archive may take it: no open Kanban task, no
 * change for `days` days, and no finished task after `through` (a finished task without a
 * finished task entry keeps its project board).
 */
export function isQuietProjectBoard(
  activity: KanbanBoardActivity,
  opts: { days: number; through: number | null; nowMs: number },
): boolean {
  if (!activity.live || opts.days <= 0) return false;
  if ((activity.open_tasks ?? 1) > 0) return false;
  const lastChangeMs = normalizeKanbanCreatedAtMs(activity.last_change_at);
  if (lastChangeMs === null || opts.nowMs - lastChangeMs <= opts.days * 86_400_000) return false;
  const throughMs = opts.through === null ? null : normalizeKanbanCreatedAtMs(opts.through);
  return !(activity.finished ?? []).some((task) => {
    const finishedMs = normalizeKanbanCreatedAtMs(task.completed_at);
    return throughMs === null || finishedMs === null || finishedMs > throughMs;
  });
}

/** At most this many finished task entries go to Hindsight memory in one daily run (change finished-task-lessons). */
export const HINDSIGHT_SAVES_PER_RUN = 50;

/** The Hindsight memory item of the finished task entry of one task; the task id is the document id. */
export function finishedTaskMemoryItem(task: KanbanFinishedTask, projectSlug: string, timezone: string): HindsightMemoryItem {
  const ms = normalizeKanbanCreatedAtMs(task.completed_at);
  return {
    content: finishedTaskEntry(task, timezone).trim(),
    document_id: task.task_id,
    ...(ms === null ? {} : { timestamp: new Date(ms).toISOString() }),
    context: `Finished task of project ${projectSlug}`,
    metadata: { project: projectSlug, task_id: task.task_id },
  };
}

/**
 * The next finished tasks to save, oldest first: each one that finished after `since`, at most
 * `limit`. The batch does not end inside a group of tasks with the same finish time, so the finish
 * time of its last task can be stored as the time of the last save.
 */
export function nextFinishedTasksToSave<T extends { task: KanbanFinishedTask }>(
  finished: T[],
  since: number | null,
  limit = HINDSIGHT_SAVES_PER_RUN,
): T[] {
  const after = finished
    .filter(({ task }) => since === null || task.completed_at > since)
    .sort((a, b) => a.task.completed_at - b.task.completed_at || a.task.task_id.localeCompare(b.task.task_id));
  const firstLeftOut = after[limit];
  if (!firstLeftOut) return after;
  const cutAt = firstLeftOut.task.completed_at;
  const batch = after.slice(0, limit).filter(({ task }) => task.completed_at < cutAt);
  return batch.length ? batch : after.filter(({ task }) => task.completed_at === cutAt);
}
