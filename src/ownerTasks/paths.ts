import path from "node:path";
import { joshuStateDir } from "../joshuStateDir.js";

/**
 * State folder of change owner-projects, in the Joshu state folder and outside the files folder of
 * the owner: the task files, the project names, and the owner message record.
 */
export function ownerProjectsStateDir(projectRoot = process.cwd()): string {
  const explicit = process.env.JOSHU_OWNER_PROJECTS_STATE_DIR?.trim();
  return explicit ? path.resolve(explicit) : path.join(joshuStateDir(projectRoot), "owner-projects");
}

export function taskFilesDir(projectRoot = process.cwd()): string {
  return path.join(ownerProjectsStateDir(projectRoot), "tasks");
}

export function projectsStatePath(projectRoot = process.cwd()): string {
  return path.join(ownerProjectsStateDir(projectRoot), "projects.json");
}

export function ownerMessageRecordPath(projectRoot = process.cwd()): string {
  return path.join(ownerProjectsStateDir(projectRoot), "messages.jsonl");
}
