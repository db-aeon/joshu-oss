/** Shared constants of board ea-owner-reply. */

export const EA_OWNER_REPLY_BOARD = "ea-owner-reply";
export const EA_OWNER_REPLY_SKILL = "ea-owner-reply";

export function ownerReplyTaskIdempotencyKey(taskId: string): string {
  return `ea-owner-reply-${taskId}`;
}
