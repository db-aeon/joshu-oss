import fs from "node:fs";

import { Temporal } from "@js-temporal/polyfill";

import { normalizeIanaTimezone } from "../ianaTimezone.js";
import type { ProactiveLastNudge, ProactivePreferences, ProactiveState } from "./types.js";
import { ensureProactiveConfigDir, proactiveStatePath } from "./paths.js";

export const PROACTIVE_FACTORY_PREFERENCES: ProactivePreferences = {
  allowMorePerDay: false,
  allowEvenings: false,
  allowWeekends: false,
  offHoursAskedAt: null,
  notes: [],
};

export function factoryProactiveState(localDate: string): ProactiveState {
  return {
    date: localDate,
    dailyCap: 1,
    sentCount: 0,
    lastNudge: null,
    nudgedOn: {},
    preferences: { ...PROACTIVE_FACTORY_PREFERENCES, notes: [] },
    hygieneLastRunAt: null,
    hygieneClosedTaskIds: [],
    lastHygieneSummary: null,
    hygieneAmbiguousQueue: [],
  };
}

function mergePreferences(raw: Partial<ProactivePreferences> | undefined): ProactivePreferences {
  return {
    allowMorePerDay: raw?.allowMorePerDay === true,
    allowEvenings: raw?.allowEvenings === true,
    allowWeekends: raw?.allowWeekends === true,
    offHoursAskedAt:
      typeof raw?.offHoursAskedAt === "string" && raw.offHoursAskedAt.trim()
        ? raw.offHoursAskedAt.trim()
        : null,
    notes: Array.isArray(raw?.notes)
      ? raw!.notes.filter((n): n is string => typeof n === "string" && n.trim().length > 0)
      : [],
  };
}

/** Owner-local calendar date YYYY-MM-DD. */
export function ownerLocalDateString(timezone: string, instant = Temporal.Now.instant()): string {
  const tz = normalizeIanaTimezone(timezone);
  return instant.toZonedDateTimeISO(tz).toPlainDate().toString();
}

export function readProactiveState(projectRoot = process.cwd(), timezone?: string): ProactiveState {
  const file = proactiveStatePath(projectRoot);
  const today =
    timezone && timezone.trim()
      ? ownerLocalDateString(timezone)
      : new Date().toISOString().slice(0, 10);

  if (!fs.existsSync(file)) {
    return factoryProactiveState(today);
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<ProactiveState>;
    const prefs = mergePreferences(parsed.preferences);
    let dailyCap =
      typeof parsed.dailyCap === "number" && parsed.dailyCap >= 1 ? Math.floor(parsed.dailyCap) : 1;
    if (prefs.allowMorePerDay && dailyCap < 2) {
      dailyCap = 2;
    }

    const state: ProactiveState = {
      date: typeof parsed.date === "string" ? parsed.date : today,
      dailyCap,
      sentCount: typeof parsed.sentCount === "number" ? Math.max(0, parsed.sentCount) : 0,
      lastNudge:
        parsed.lastNudge && typeof parsed.lastNudge === "object"
          ? (parsed.lastNudge as ProactiveState["lastNudge"])
          : null,
      nudgedOn: readNudgedOn(parsed, timezone),
      preferences: prefs,
      hygieneLastRunAt:
        typeof parsed.hygieneLastRunAt === "string" ? parsed.hygieneLastRunAt : null,
      hygieneClosedTaskIds: Array.isArray(parsed.hygieneClosedTaskIds)
        ? parsed.hygieneClosedTaskIds.filter((id): id is string => typeof id === "string")
        : [],
      lastHygieneSummary:
        parsed.lastHygieneSummary && typeof parsed.lastHygieneSummary === "object"
          ? (parsed.lastHygieneSummary as ProactiveState["lastHygieneSummary"])
          : null,
      hygieneAmbiguousQueue: Array.isArray(parsed.hygieneAmbiguousQueue)
        ? parsed.hygieneAmbiguousQueue
            .filter(
              (q): q is NonNullable<ProactiveState["hygieneAmbiguousQueue"]>[number] =>
                q &&
                typeof q === "object" &&
                typeof (q as { taskId?: unknown }).taskId === "string" &&
                typeof (q as { board?: unknown }).board === "string",
            )
            .map((q) => ({
              taskId: q.taskId.trim(),
              board: q.board.trim(),
              title:
                typeof q.title === "string" && q.title.trim() ? q.title.trim() : "(untitled)",
              blockReason:
                typeof q.blockReason === "string"
                  ? q.blockReason
                  : q.blockReason === null
                    ? null
                    : null,
              queuedAt:
                typeof q.queuedAt === "string" && q.queuedAt.trim()
                  ? q.queuedAt.trim()
                  : new Date().toISOString(),
            }))
        : [],
      ...(typeof parsed.taskFileCleanupDate === "string" && parsed.taskFileCleanupDate.trim()
        ? { taskFileCleanupDate: parsed.taskFileCleanupDate.trim() }
        : {}),
      ...(typeof parsed.finishedTaskEntriesThrough === "number" && Number.isFinite(parsed.finishedTaskEntriesThrough)
        ? { finishedTaskEntriesThrough: parsed.finishedTaskEntriesThrough }
        : {}),
      ...(typeof parsed.finishedTaskRetainThrough === "number" && Number.isFinite(parsed.finishedTaskRetainThrough)
        ? { finishedTaskRetainThrough: parsed.finishedTaskRetainThrough }
        : {}),
    };

    return rolloverProactiveState(state, today);
  } catch {
    return factoryProactiveState(today);
  }
}

/**
 * Days of the nudge wait. The day of the nudge is the first day, so at least one weekday lies
 * between two nudges about the same Kanban task (a nudge on Friday, the next one on Tuesday).
 */
export const NUDGE_WAIT_DAYS = 4;

/**
 * Days that the state keeps an entry of `nudgedOn`. Much longer than the nudge wait, because some
 * readers pass no timezone, and their date can be one day off.
 */
const NUDGED_ON_KEEP_DAYS = 30;

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function daysBetween(from: string, to: string): number {
  return Temporal.PlainDate.from(from).until(Temporal.PlainDate.from(to)).total("days");
}

/** Read `nudgedOn`. A state file of an older release has only `nudgedTaskIds` and `lastNudge`. */
function readNudgedOn(
  parsed: Partial<ProactiveState> & { nudgedTaskIds?: unknown },
  timezone: string | undefined,
): Record<string, string> {
  if (parsed.nudgedOn && typeof parsed.nudgedOn === "object") {
    return Object.fromEntries(
      Object.entries(parsed.nudgedOn).filter(([, day]) => typeof day === "string" && ISO_DATE_RE.test(day)),
    );
  }
  const out: Record<string, string> = {};
  const last = parsed.lastNudge;
  if (last?.taskId && Number.isFinite(Date.parse(last.sentAt))) {
    const sentAt = new Date(last.sentAt).toISOString();
    out[last.taskId] = timezone?.trim()
      ? ownerLocalDateString(timezone, Temporal.Instant.from(sentAt))
      : sentAt.slice(0, 10);
  }
  if (Array.isArray(parsed.nudgedTaskIds) && typeof parsed.date === "string" && ISO_DATE_RE.test(parsed.date)) {
    for (const id of parsed.nudgedTaskIds) {
      if (typeof id === "string" && id.trim()) out[id.trim()] = parsed.date;
    }
  }
  return out;
}

/** Start the nudge wait of a Kanban task on the date of the state. */
export function recordNudgedTask(state: ProactiveState, taskId: string): ProactiveState {
  return { ...state, nudgedOn: { ...state.nudgedOn, [taskId.trim()]: state.date } };
}

/** True while the proactive tick must not nudge about this Kanban task again. */
export function isInNudgeWait(state: ProactiveState, taskId: string): boolean {
  const day = state.nudgedOn[taskId.trim()];
  return day !== undefined && daysBetween(day, state.date) < NUDGE_WAIT_DAYS;
}

/** Reset the daily counters when the owner-local date changes; keep the preferences and the nudge waits. */
export function rolloverProactiveState(state: ProactiveState, today: string): ProactiveState {
  if (state.date === today) return state;
  return {
    ...state,
    date: today,
    sentCount: 0,
    nudgedOn: Object.fromEntries(
      Object.entries(state.nudgedOn).filter(([, day]) => daysBetween(day, today) < NUDGED_ON_KEEP_DAYS),
    ),
  };
}

export function writeProactiveState(state: ProactiveState, projectRoot = process.cwd()): void {
  ensureProactiveConfigDir(projectRoot);
  fs.writeFileSync(proactiveStatePath(projectRoot), JSON.stringify(state, null, 2), {
    mode: 0o600,
  });
}

/**
 * Keep a message about a task as the last nudge, and start the nudge wait of the task. Also for a
 * Multiplayer team text that needs an answer (spec team-standup), which does not count against the
 * daily nudge cap.
 */
export function rememberNudgedTask(state: ProactiveState, nudge: ProactiveLastNudge): ProactiveState {
  return { ...recordNudgedTask(state, nudge.taskId), lastNudge: nudge };
}

export function canSendNudge(state: ProactiveState): { ok: boolean; reason?: string } {
  if (state.sentCount >= state.dailyCap) {
    return { ok: false, reason: "daily_cap_reached" };
  }
  return { ok: true };
}
