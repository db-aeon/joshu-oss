import { readFileSync } from "node:fs";
import { JsonStateStore } from "../jsonStateStore.js";

/**
 * Names of the projects (change owner-projects). The project folder and the project board keep the
 * project slug; this store keeps the name that the owner sees, a merge, and the board of a team
 * project (board `team-<team slug>`).
 */
export type ProjectEntry = {
  name: string;
  /** Board of the project. Empty means `project-<slug>`. */
  board: string;
  archived: boolean;
  mergedInto: string;
  createdAt: string;
};

export type ProjectsState = {
  version: 1;
  projects: Record<string, ProjectEntry>;
};

function normalizeEntry(raw: unknown): ProjectEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const s = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  return {
    name: s(r.name),
    board: s(r.board),
    archived: r.archived === true,
    mergedInto: s(r.mergedInto),
    createdAt: s(r.createdAt) || new Date().toISOString(),
  };
}

export function normalizeProjectsState(raw: unknown): ProjectsState {
  const out: ProjectsState = { version: 1, projects: {} };
  const projects = raw && typeof raw === "object" ? (raw as Record<string, unknown>).projects : null;
  if (projects && typeof projects === "object") {
    for (const [slug, value] of Object.entries(projects as Record<string, unknown>)) {
      const entry = normalizeEntry(value);
      if (slug.trim() && entry) out.projects[slug.trim()] = entry;
    }
  }
  return out;
}

export class ProjectsStore extends JsonStateStore<ProjectsState> {
  constructor(file: string) {
    super(file, normalizeProjectsState, "owner projects");
  }
}

/** Follow merges from `slug` to the project that holds its work now. Stops on a loop. */
export function resolveMergedProject(state: ProjectsState, slug: string): string {
  let current = slug;
  const seen = new Set<string>();
  while (state.projects[current]?.mergedInto && !seen.has(current)) {
    seen.add(current);
    current = state.projects[current]?.mergedInto || current;
  }
  return current;
}

/**
 * The project that holds the work of `slug` now, read from the projects file without a lock: mail
 * ingress files a thread of a merged project into the project that it was merged into (task 3.1).
 */
export function resolveMergedProjectSlugSync(file: string, slug: string): string {
  try {
    const state = normalizeProjectsState(JSON.parse(readFileSync(file, "utf8")));
    return resolveMergedProject(state, slug);
  } catch {
    return slug;
  }
}
