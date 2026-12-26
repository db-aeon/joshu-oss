/** Wake the worker of a Kanban task after the owner answered its question in the Multiplayer app. */
import { callKanbanBridge } from "../hermesKanbanBridge.js";
import { queueMeetingTaskHandler } from "../ea/schedulingCron.js";
import { queueOwnerReplyTaskHandler } from "../ea/ownerReplyCron.js";
import { queueMailTrackTaskHandler } from "../ea/mailCron.js";
import { normalizeProjectSlug } from "../ea/mailTypes.js";
import { projectSlugFromBoard } from "./prioritize.js";
import { wakeLinkedSchedulingTasks } from "./schedulingHandoff.js";

/** The answer is already a comment on the Kanban task. */
export async function wakeProactiveTaskAfterOwnerReply(opts: {
  board: string;
  taskId: string;
  filesRoot: string;
  ownerText?: string;
}): Promise<{
  ok: boolean;
  evaluationQueued: boolean;
  error?: string;
  schedulingWokenTaskIds?: string[];
}> {
  const { board, taskId, filesRoot, ownerText = "" } = opts;
  if (board === "ea-scheduling") {
    const wake = await queueMeetingTaskHandler({ filesRoot, taskId });
    return { ok: true, evaluationQueued: wake.queued, error: wake.queued ? undefined : wake.reason };
  }
  if (board === "ea-owner-reply") {
    const wake = await queueOwnerReplyTaskHandler({ filesRoot, taskId });
    return { ok: true, evaluationQueued: wake.queued, error: wake.queued ? undefined : wake.reason };
  }

  const slug = projectSlugFromBoard(board);
  if (slug) {
    // Owner approval on project tracks often authorizes ea-scheduling outreach — wake linked meeting tasks first.
    const schedulingWake = await wakeLinkedSchedulingTasks({
      filesRoot,
      projectBoard: board,
      projectTaskId: taskId,
      ownerText,
    });
    const wake = await queueMailTrackTaskHandler({
      filesRoot,
      projectSlug: normalizeProjectSlug(slug),
      taskId,
    });
    return {
      ok: true,
      evaluationQueued: wake.queued || schedulingWake.wokenTaskIds.length > 0,
      error: wake.queued ? undefined : wake.reason,
      schedulingWokenTaskIds: schedulingWake.wokenTaskIds,
    };
  }

  const unblock = await callKanbanBridge({ action: "unblock", board, task_id: taskId });
  if (!unblock.success) {
    return { ok: false, evaluationQueued: false, error: unblock.error ?? "unblock_failed" };
  }
  return { ok: true, evaluationQueued: true };
}
