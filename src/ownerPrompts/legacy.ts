/**
 * The records of open requests for an OK from before the owner prompt store (change
 * owner-prompt-store, design.md, decision 9): the pending folder of the action guard
 * (`.joshu/action-guard/pending/`) and the approval prompts of plugin joshu-owner-projects
 * (`approval-prompts.json` in the owner-projects state folder). Their waiters were in the processes
 * before this start, so no request in them can still be answered. Joshu deletes them at start.
 */
import fs from "node:fs";
import path from "node:path";

import { actionGuardDir } from "../actionGuard/paths.js";
import { ownerProjectsStateDir } from "../ownerTasks/paths.js";

/** Delete the old records. Returns the paths that were deleted. */
export function removeLegacyApprovalRecords(projectRoot = process.cwd()): string[] {
  const removed: string[] = [];
  const guardDir = actionGuardDir(projectRoot);
  const targets = [
    ...(guardDir ? [path.join(guardDir, "pending")] : []),
    path.join(ownerProjectsStateDir(projectRoot), "approval-prompts.json"),
  ];
  for (const target of targets) {
    if (!fs.existsSync(target)) continue;
    fs.rmSync(target, { recursive: true, force: true });
    removed.push(target);
  }
  return removed;
}
