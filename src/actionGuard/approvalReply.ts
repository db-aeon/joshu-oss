/**
 * The reply parser moved to src/ownerPrompts/reply.ts (change owner-prompt-store, task 2.2). This
 * module keeps the old import path for the action guard until the action guard uses the owner
 * prompt store (task 4.2).
 */
export { parseApprovalReply } from "../ownerPrompts/reply.js";
