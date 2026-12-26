/** Proactive Joshu — shared types for Kanban owner nudges. */

export type ProactivePreferences = {
  allowMorePerDay: boolean;
  allowEvenings: boolean;
  allowWeekends: boolean;
  offHoursAskedAt: string | null;
  notes: string[];
};

export type ProactiveLastNudge = {
  taskId: string;
  board: string;
  title?: string;
  blockReason?: string | null;
  sentAt: string;
  channel: string;
  /** Composed SMS/email body (debug). */
  body?: string;
};

export type ProactiveHygieneSummary = {
  closed: number;
  ambiguous: number;
  skipped: number;
  active?: number;
  ranAt: string;
};

/** Card that the hygiene run was not sure about. Nothing closes it and nothing asks the owner about it. */
export type HygieneAmbiguousItem = {
  taskId: string;
  board: string;
  title: string;
  blockReason: string | null;
  queuedAt: string;
};

export type HygieneCandidateHints = {
  createdAtMs: number | null;
  isDateStale: boolean;
  latestHardDateMs: number | null;
  ageDays: number | null;
};

export type HygieneCandidate = {
  taskId: string;
  board: string;
  title: string;
  blockReason: string | null;
  projectSlug?: string;
  hints: HygieneCandidateHints;
};

export type HygienePlan = {
  planId: string;
  createdAt: string;
  candidateCount: number;
  totalBlocked: number;
  candidates: HygieneCandidate[];
};

export type ProactiveState = {
  /** Local date YYYY-MM-DD in owner timezone when sentCount applies. */
  date: string;
  dailyCap: number;
  sentCount: number;
  lastNudge: ProactiveLastNudge | null;
  /**
   * Owner-local date YYYY-MM-DD on which the nudge wait of each Kanban task started: the last nudge,
   * declined nudge, or team text with a question (`recordNudgedTask`, `isInNudgeWait`).
   */
  nudgedOn: Record<string, string>;
  preferences: ProactivePreferences;
  hygieneLastRunAt?: string | null;
  hygieneClosedTaskIds?: string[];
  lastHygieneSummary?: ProactiveHygieneSummary | null;
  /** Cards that the hygiene run was not sure about (shown by the hygiene status route). */
  hygieneAmbiguousQueue?: HygieneAmbiguousItem[];
  /**
   * Owner-local date YYYY-MM-DD of the last morning cleanup of the task files (change
   * owner-projects, task 2.6).
   */
  taskFileCleanupDate?: string | null;
  /**
   * Epoch seconds of the newest finished task that has a finished task entry in the journal of
   * its project (change box-history-cleanup). Missing on a box that never wrote one.
   */
  finishedTaskEntriesThrough?: number | null;
  /**
   * Epoch seconds of the newest finished task whose finished task entry Hindsight memory took
   * (change finished-task-lessons). Missing on a box that never saved one.
   */
  finishedTaskRetainThrough?: number | null;
};

export type ProactiveCandidate = {
  taskId: string;
  board: string;
  title: string;
  status: string;
  blockReason: string | null;
  body?: string;
  projectSlug?: string;
  /** Name of the project of a task. */
  projectName?: string;
  /** Lower = higher priority. */
  rankScore: number;
  rankSignals: {
    dueDate?: string | null;
    urgency?: number | null;
    taskPriority?: number;
    ageHours?: number;
  };
};

export type ProactiveTickResult = {
  ok: boolean;
  action: "skipped" | "sent" | "error";
  reason?: string;
  candidate?: ProactiveCandidate;
  channel?: string;
  nudge?: ProactiveLastNudge;
  /** Declined nudges of this run, with the reason that the compose gave. */
  declined?: Array<{ taskId: string; reason: string }>;
};
