import { spawnHermesPython } from "./hermesVoiceRuntime.js";

export type KanbanBridgeAction =
  | "ensure_board"
  | "create"
  | "unblock"
  | "block"
  | "complete"
  | "update_block_reason"
  | "find_by_idempotency"
  | "list"
  | "list_blocked"
  | "show"
  | "comment"
  | "append_body"
  | "set_body"
  | "cancel"
  | "archive_stale_blocked"
  | "reopen"
  | "find_open_by_text"
  | "set_skills"
  | "notify_subscribe"
  | "reclaim"
  | "archive_board"
  | "list_tenant"
  | "board_activity";

export type KanbanBridgePayload = Record<string, unknown> & { action: KanbanBridgeAction };

/** Values of the block kind (Hermes `VALID_BLOCK_KINDS`). */
export type KanbanBlockKind = "dependency" | "needs_input" | "capability" | "transient";

/** Block kind of an owner question (openspec/glossary.md). */
export const OWNER_QUESTION_BLOCK_KIND: KanbanBlockKind = "needs_input";

export type KanbanTaskSummary = {
  task_id?: string;
  title?: string;
  status?: string;
  assignee?: string;
  idempotency_key?: string;
  body?: string;
  block_reason?: string | null;
  /** Block kind (openspec/glossary.md). `needs_input` marks an owner question. */
  block_kind?: KanbanBlockKind | null;
  /** Skills that Hermes preloads for the worker of the task. */
  skills?: string[] | null;
  /**
   * Current cause of a blocked status. `worker` = kanban_block with a reason
   * (an owner question); `system` = Hermes circuit breaker (`gave_up`) or a
   * reasonless block — nothing to ask the owner.
   */
  block_cause?: {
    source?: "worker" | "system";
    event?: string;
    reason?: string | null;
    error?: string | null;
    trigger?: string | null;
    protocol_violations?: number | null;
  } | null;
  /** Tenant of the task. Tenant `owner` is the owner-task mark (change owner-projects). */
  tenant?: string | null;
  created_by?: string | null;
  goal_mode?: boolean;
  created_at?: number | string;
  completed_at?: number | string;
  recent_comments?: Array<{
    author?: string;
    body?: string;
    created_at?: string;
  }>;
  completion_summary?: string;
  latest_run?: {
    run_id?: string;
    outcome?: string;
    summary?: string;
    error?: string;
    metadata?: Record<string, unknown>;
    worker_pid?: number;
  };
};

/** A finished owner task in the reply of action `board_activity` (change box-history-cleanup). */
export type KanbanFinishedTask = {
  task_id: string;
  title: string;
  /** Epoch seconds. */
  completed_at: number;
  /** The summary of the last run, or the summary of the `completed` task event. */
  summary: string | null;
  metadata: Record<string, unknown> | null;
  last_comment: string | null;
};

/** One Kanban board in the reply of action `board_activity` (change box-history-cleanup). */
export type KanbanBoardActivity = {
  board: string;
  /** False when the Kanban board does not exist or is archived; then no other field is set. */
  live: boolean;
  /** Kanban tasks with a status other than `done` or `archived`. */
  open_tasks?: number;
  /** Epoch seconds of the last change of the Kanban board. */
  last_change_at?: number | null;
  /** Finished tasks of the given tenant after `finished_after`, oldest first. */
  finished?: KanbanFinishedTask[];
};

export type KanbanBridgeResult = {
  success?: boolean;
  error?: string;
  task_id?: string;
  action_taken?: string;
  found?: boolean;
  task?: KanbanTaskSummary;
  /** Actions `find_open_by_text` and `list_blocked` add `board` to each task. */
  tasks?: Array<KanbanTaskSummary & { board?: string }>;
  /** Action `list_blocked`: true when the limit cut the list. */
  truncated?: boolean;
  board?: Record<string, unknown>;
  /** Action `archive_stale_blocked`: ids of the archived tasks, and the number of stale tasks left. */
  archived?: string[];
  remaining?: number;
  /** Action `board_activity`: one entry for each requested Kanban board. */
  boards?: KanbanBoardActivity[];
};

/** Kanban bridge call. A test can pass a fake one. */
export type KanbanBridgeCall = (payload: KanbanBridgePayload) => Promise<KanbanBridgeResult>;

export async function callKanbanBridge(payload: KanbanBridgePayload): Promise<KanbanBridgeResult> {
  const { stdout, stderr, code } = await spawnHermesPython(
    "hermes-kanban-bridge.py",
    [],
    JSON.stringify(payload),
  );
  const text = stdout.trim();
  if (!text) {
    throw new Error(stderr.trim() || `kanban bridge exited with code ${code ?? "?"}`);
  }
  let parsed: KanbanBridgeResult;
  try {
    parsed = JSON.parse(text) as KanbanBridgeResult;
  } catch {
    throw new Error(stderr.trim() || text.slice(0, 500));
  }
  return parsed;
}

export const EA_SCHEDULING_KANBAN_BOARD = "ea-scheduling";

/** Hermes profile that runs Kanban workers (`hermes -p <assignee>`). Must exist on the box. */
export function eaSchedulingKanbanAssignee(): string {
  return process.env.JOSHU_HERMES_KANBAN_ASSIGNEE?.trim() || "default";
}

export const EA_SCHED_INGRESS_KANBAN_BOARD = "ea-sched-ingress";

export const EA_MAIL_INGRESS_KANBAN_BOARD = "ea-mail-ingress";

/** Owner→agent deliverable replies (spawned after mail ingress; ready, not default-blocked). */
export const EA_OWNER_REPLY_KANBAN_BOARD = "ea-owner-reply";

/** Setup-debt prompts (Connectors, mobile, …) — toast-like registry → blocked cards. */
export const EA_ONBOARDING_KANBAN_BOARD = "ea-onboarding";

/** Owner realtime goals: one directly assigned worker per accepted request. */
export const REALTIME_GOALS_KANBAN_BOARD = "realtime-goals";

/** Boards where create must use assignee → ready (no triage / auto-decompose). */
export const EA_KANBAN_BOARDS = [
  EA_SCHEDULING_KANBAN_BOARD,
  EA_SCHED_INGRESS_KANBAN_BOARD,
  EA_MAIL_INGRESS_KANBAN_BOARD,
  EA_OWNER_REPLY_KANBAN_BOARD,
  EA_ONBOARDING_KANBAN_BOARD,
  REALTIME_GOALS_KANBAN_BOARD,
] as const;

export type KanbanCreatePayload = KanbanBridgePayload & {
  action: "create";
  board?: string;
  title: string;
  body?: string;
  assignee?: string;
  idempotency_key?: string;
  skills?: string[] | string;
  workspace_kind?: "dir" | "scratch" | "worktree";
  workspace_path?: string;
  /** Land in triage for auto-decompose (forbidden on EA boards). */
  triage?: boolean;
  /** ISO8601 — dispatcher skips until this time. */
  scheduled_at?: string;
  /** Parent task ids for dependency promotion. */
  parents?: string[];
  /** Optional dispatcher kill switch for runaway workers (seconds). */
  max_runtime_seconds?: number;
};

const DEFAULT_EA_KANBAN_MAX_RUNTIME_SECONDS = 28_800;

/** Forward max_runtime_seconds on EA creates; optional cap on project-* boards. */
export function eaKanbanCreateDefaults(board: string): Pick<KanbanCreatePayload, "max_runtime_seconds"> {
  const eaBoards = EA_KANBAN_BOARDS as readonly string[];
  if (eaBoards.includes(board)) {
    const raw = process.env.JOSHU_KANBAN_MAX_RUNTIME_EA?.trim();
    const seconds = raw ? Number.parseInt(raw, 10) : DEFAULT_EA_KANBAN_MAX_RUNTIME_SECONDS;
    if (Number.isFinite(seconds) && seconds > 0) {
      return { max_runtime_seconds: seconds };
    }
    return {};
  }
  if (board.startsWith("project-")) {
    const raw = process.env.JOSHU_KANBAN_MAX_RUNTIME_PROJECT?.trim();
    if (!raw) return {};
    const seconds = Number.parseInt(raw, 10);
    if (Number.isFinite(seconds) && seconds > 0) {
      return { max_runtime_seconds: seconds };
    }
  }
  return {};
}

/** Idempotent board setup for EA scheduling workers. */
export async function ensureEaSchedulingBoard(filesRoot: string): Promise<KanbanBridgeResult> {
  return callKanbanBridge({
    action: "ensure_board",
    slug: EA_SCHEDULING_KANBAN_BOARD,
    name: "EA Scheduling",
    description: "Joshu executive assistant — multi-thread scheduling negotiations",
    default_workdir: filesRoot,
  });
}

/** Idempotent board setup for per-email scheduling ingress tasks. */
export async function ensureEaSchedIngressBoard(filesRoot: string): Promise<KanbanBridgeResult> {
  return callKanbanBridge({
    action: "ensure_board",
    slug: EA_SCHED_INGRESS_KANBAN_BOARD,
    name: "EA Scheduling Ingress",
    description: "Joshu executive assistant — one Kanban task per scheduling email (route to ea-scheduling)",
    default_workdir: filesRoot,
  });
}

/** Idempotent board setup for per-email general mail ingress tasks. */
export async function ensureEaMailIngressBoard(filesRoot: string): Promise<KanbanBridgeResult> {
  return callKanbanBridge({
    action: "ensure_board",
    slug: EA_MAIL_INGRESS_KANBAN_BOARD,
    name: "EA Mail Ingress",
    description: "Joshu executive assistant — one Kanban task per trackable email (route to project boards)",
    default_workdir: filesRoot,
  });
}

/** Idempotent board setup for owner→agent reply workers (do-the-ask then nylas_send). */
export async function ensureEaOwnerReplyBoard(filesRoot: string): Promise<KanbanBridgeResult> {
  return callKanbanBridge({
    action: "ensure_board",
    slug: EA_OWNER_REPLY_KANBAN_BOARD,
    name: "EA Owner Reply",
    description: "Joshu executive assistant — owner asked the companion; reply on that Nylas thread",
    default_workdir: filesRoot,
  });
}

/** Idempotent board setup for setup-debt onboarding prompts. */
export async function ensureEaOnboardingBoard(filesRoot: string): Promise<KanbanBridgeResult> {
  return callKanbanBridge({
    action: "ensure_board",
    slug: EA_ONBOARDING_KANBAN_BOARD,
    name: "EA Onboarding",
    description: "Joshu setup checklist — Connectors, owner mobile, and augmentable release prompts",
    default_workdir: filesRoot,
  });
}

/** Idempotent board setup for deferred owner requests from realtime channels. */
export async function ensureRealtimeGoalsBoard(filesRoot: string): Promise<KanbanBridgeResult> {
  return callKanbanBridge({
    action: "ensure_board",
    slug: REALTIME_GOALS_KANBAN_BOARD,
    name: "Realtime Goals",
    description: "Deferred owner requests from SMS, jChat, voice, Slack, and Telegram",
    default_workdir: filesRoot,
  });
}
