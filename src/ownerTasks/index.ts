import { resolveJoshuFilesPaths } from "../joshuFilesPaths.js";
import { OwnerTasksService, type TeamNotice } from "./service.js";
import { isOwnerProjectsEnabled } from "./switch.js";

let shared: OwnerTasksService | null = null;
let sharedTeamNotice: TeamNotice | undefined;

/** Set the sender of team notices (wired by the teams module, task 2.5). */
export function setOwnerTasksTeamNotice(notice: TeamNotice): void {
  sharedTeamNotice = notice;
  shared = null;
}

/** The task service of the box (change owner-projects). */
export function ownerTasksService(projectRoot = process.cwd()): OwnerTasksService {
  if (!shared) {
    shared = new OwnerTasksService({
      projectRoot,
      filesRoot: () => resolveJoshuFilesPaths(projectRoot)?.filesRoot ?? null,
      teamNotice: (input) => (sharedTeamNotice ? sharedTeamNotice(input) : Promise.resolve()),
    });
  }
  return shared;
}

/**
 * Keep the task list warm while the switch is on: refresh it every 20 seconds, so the project block
 * and the voice tool task_status read it at once.
 */
export function startTaskSnapshotRefresh(projectRoot = process.cwd(), intervalMs = 20_000): () => void {
  const tick = () => {
    if (!isOwnerProjectsEnabled()) return;
    void ownerTasksService(projectRoot).refreshTaskSnapshot().catch(() => undefined);
  };
  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

export { isOwnerProjectsEnabled } from "./switch.js";
