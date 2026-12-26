/**
 * Tasks of board ea-owner-reply: list, hand a new email to an open task, and unblock it. No code
 * makes new tasks there: an owner email starts a companion turn (change owner-email-companion-turn).
 */
import {
  callKanbanBridge,
  ensureEaOwnerReplyBoard,
} from "../hermesKanbanBridge.js";
import { parseThreadIdFromTaskBody, threadIdInTaskSourcePaths } from "./schedulingCron.js";
import { EA_OWNER_REPLY_BOARD, ownerReplyTaskIdempotencyKey } from "./ownerReplyTypes.js";

export type QueueOwnerReplyTaskResult = {
  queued: boolean;
  reason: string;
  taskId?: string;
};

export type OwnerReplyTaskSummary = {
  task_id: string;
  title?: string;
  status?: string;
  body?: string;
  block_reason?: string | null;
  recent_comments?: Array<{
    author?: string;
    body?: string;
    created_at?: string;
  }>;
};

const OPEN_OWNER_REPLY_STATUSES = ["ready", "running", "blocked", "todo"] as const;

export function findOpenOwnerReplyByThread(
  tasks: OwnerReplyTaskSummary[],
  threadId: string,
): OwnerReplyTaskSummary | undefined {
  const normalized = threadId.trim();
  if (!normalized) return undefined;
  return tasks.find((t) => {
    const body = t.body ?? "";
    if (parseThreadIdFromTaskBody(body) === normalized) return true;
    return threadIdInTaskSourcePaths(body, normalized);
  });
}

export async function listOwnerReplyTasks(opts: {
  filesRoot: string;
  limit?: number;
  threadId?: string;
}): Promise<OwnerReplyTaskSummary[]> {
  const { filesRoot, limit = 50, threadId } = opts;
  await ensureEaOwnerReplyBoard(filesRoot).catch(() => {});

  const byId = new Map<string, OwnerReplyTaskSummary>();
  for (const status of OPEN_OWNER_REPLY_STATUSES) {
    const result = await callKanbanBridge({
      action: "list",
      board: EA_OWNER_REPLY_BOARD,
      status,
      limit,
      include_body: true,
      include_activity: true,
    });
    if (!result.success || !result.tasks) continue;
    for (const t of result.tasks) {
      const id = t.task_id?.trim();
      if (!id) continue;
      const body = t.body ?? "";
      if (body.includes("kind: mail_ingress") || body.includes("kind: meeting")) continue;
      byId.set(id, {
        task_id: id,
        title: t.title,
        status: t.status,
        body,
        block_reason: t.block_reason ?? null,
        recent_comments: t.recent_comments,
      });
    }
  }
  const tasks = [...byId.values()];
  const filterThread = threadId?.trim();
  if (!filterThread) return tasks;
  const matched = findOpenOwnerReplyByThread(tasks, filterThread);
  return matched ? [matched] : [];
}

export async function queueOwnerReplyTaskHandler(opts: {
  filesRoot: string;
  taskId: string;
}): Promise<QueueOwnerReplyTaskResult> {
  const { filesRoot, taskId } = opts;
  await ensureEaOwnerReplyBoard(filesRoot).catch((err) => {
    console.warn(`[ea-owner-reply] kanban board ensure: ${(err as Error).message}`);
  });

  const result = await callKanbanBridge({
    action: "unblock",
    board: EA_OWNER_REPLY_BOARD,
    task_id: taskId,
    idempotency_key: ownerReplyTaskIdempotencyKey(taskId),
  });

  if (!result.success) {
    console.warn(
      `[ea-owner-reply] task=${taskId} unblock failed reason=${result.error ?? "unknown"}`,
    );
    return { queued: false, reason: result.error ?? "unblock_failed" };
  }

  const actionTaken = result.action_taken ?? "unblocked";
  console.info(`[ea-owner-reply] task=${taskId} action=${actionTaken}`);
  return { queued: true, reason: actionTaken, taskId };
}

export type HandoffOwnerReplyResult = {
  ok: boolean;
  error?: string;
  evaluation_queued?: boolean;
};

function buildIngressHandoffAppend(opts: {
  existingBody: string;
  sourcePath: string;
  messageId: string;
  from?: string;
  summary: string;
}): string {
  const lines: string[] = [];
  const path = opts.sourcePath.trim();
  if (path && !opts.existingBody.includes(path)) {
    if (opts.existingBody.includes("source_paths:")) {
      lines.push(`  - ${path}`);
    } else {
      lines.push("source_paths:", `  - ${path}`);
    }
  }
  lines.push(
    "ingress_handoff:",
    `  message_id: ${opts.messageId}`,
    `  source_path: ${path}`,
    ...(opts.from?.trim() ? [`  from: ${opts.from.trim()}`] : []),
    `  at: ${new Date().toISOString()}`,
    `  summary: ${JSON.stringify(opts.summary.trim())}`,
  );
  return lines.join("\n");
}

/** Append source_path + comment; unblock if blocked (same as meeting / mail track handoff). */
export async function handoffOwnerReplyTask(opts: {
  filesRoot: string;
  taskId: string;
  sourcePath: string;
  messageId: string;
  from?: string;
  summary: string;
}): Promise<HandoffOwnerReplyResult> {
  const taskId = opts.taskId.trim();
  const sourcePath = opts.sourcePath.trim();
  const messageId = opts.messageId.trim();
  const summary = opts.summary.trim();
  if (!taskId || !sourcePath || !messageId || !summary) {
    return { ok: false, error: "taskId, sourcePath, messageId, summary required" };
  }

  const before = await callKanbanBridge({
    action: "show",
    board: EA_OWNER_REPLY_BOARD,
    task_id: taskId,
  });
  if (!before.success || !before.task) {
    return { ok: false, error: before.error ?? "task_not_found" };
  }
  const wasBlocked = before.task.status === "blocked";
  const existingBody = before.task.body ?? "";

  const append = buildIngressHandoffAppend({
    existingBody,
    sourcePath,
    messageId,
    from: opts.from,
    summary,
  });
  const appended = await callKanbanBridge({
    action: "append_body",
    board: EA_OWNER_REPLY_BOARD,
    task_id: taskId,
    append,
  });
  if (!appended.success) {
    return { ok: false, error: appended.error ?? "append_body_failed" };
  }

  const commentBody = [
    "## Ingress mail handoff",
    "",
    summary,
    "",
    `source_path: ${sourcePath}`,
    `message_id: ${messageId}`,
    ...(opts.from?.trim() ? [`from: ${opts.from.trim()}`] : []),
    "",
    "Owner-reply worker: do the ask, nylas_send_message on the thread, then complete or block awaiting owner.",
  ].join("\n");

  const commented = await callKanbanBridge({
    action: "comment",
    board: EA_OWNER_REPLY_BOARD,
    task_id: taskId,
    body: commentBody,
    author: "ingress",
  });
  if (!commented.success) {
    return { ok: false, error: commented.error ?? "comment_failed" };
  }

  if (!wasBlocked) {
    console.info(`[ea-owner-reply] ingress handoff task=${taskId} (already active)`);
    return { ok: true, evaluation_queued: false };
  }

  const wake = await queueOwnerReplyTaskHandler({ filesRoot: opts.filesRoot, taskId });
  if (!wake.queued) {
    console.warn(
      `[ea-owner-reply] handoff ok but evaluation queue failed task=${taskId} reason=${wake.reason}`,
    );
    return {
      ok: true,
      evaluation_queued: false,
      error: `handoff_ok_evaluation_failed:${wake.reason}`,
    };
  }
  console.info(`[ea-owner-reply] ingress handoff task=${taskId} evaluation_queued`);
  return { ok: true, evaluation_queued: true };
}

export { parseThreadIdFromTaskBody, threadIdInTaskSourcePaths };
