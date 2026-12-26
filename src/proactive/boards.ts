import fs from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/** Hermes state root (~/.hermes or HERMES_HOME). */
export function hermesHome(): string {
  return process.env.HERMES_HOME?.trim() || path.join(homedir(), ".hermes");
}

/** The folder where Hermes moves an archived Kanban board. */
const ARCHIVED_BOARDS_DIR = "_archived";

/**
 * True when Hermes archived the Kanban board in this folder. Hermes leaves a `board.json`
 * with `archived: true` at the old slug when it archives a Kanban board.
 */
function isArchivedBoardFolder(boardDir: string): boolean {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(boardDir, "board.json"), "utf8")) as unknown;
    return typeof meta === "object" && meta !== null && (meta as { archived?: unknown }).archived === true;
  } catch {
    return false;
  }
}

/**
 * The slugs of the live Kanban boards on this box (ea-* + project-* + custom).
 * Source of truth: ~/.hermes/kanban/boards/<slug>/, not the Projects/ folders.
 * The list leaves out the archive folder of Hermes and each archived Kanban board, so a
 * caller never takes an archived Kanban board for a live one (change box-history-cleanup).
 */
export function listKanbanBoardSlugs(): string[] {
  const boardsDir = path.join(hermesHome(), "kanban", "boards");
  if (!fs.existsSync(boardsDir)) return [];
  return fs
    .readdirSync(boardsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .filter((name) => name.length > 0 && name !== ARCHIVED_BOARDS_DIR)
    .filter((name) => !isArchivedBoardFolder(path.join(boardsDir, name)))
    .sort();
}
