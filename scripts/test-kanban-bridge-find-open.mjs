#!/usr/bin/env npx tsx
/**
 * Kanban bridge action `find_open_by_text` (spec gmail-sync, and the owner-OK claim of spec
 * mail-agent-authorization): the search skips an archived board and still finds the open tasks of
 * the other boards. The caller lists board folders, and an archived board keeps its folder.
 *
 * The run tests need a local Hermes checkout (HERMES_AGENT_ROOT, default ~/.hermes/hermes-agent)
 * with its Python. Without Hermes, only the source check runs.
 *
 * Usage: npm run test:kanban-bridge-find-open
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const bridgePath = path.join(path.dirname(fileURLToPath(import.meta.url)), "hermes-kanban-bridge.py");

{
  const source = readFileSync(bridgePath, "utf8");
  const start = source.indexOf('if action == "find_open_by_text":');
  const action = source.slice(start, source.indexOf('if action == "list_tenant":'));
  assert.match(action, /list_boards\(include_archived=False\)/, "the search reads only boards that are not archived");
}

const hermesRoot = process.env.HERMES_AGENT_ROOT || path.join(os.homedir(), ".hermes", "hermes-agent");
const python = [path.join(hermesRoot, "venv", "bin", "python"), path.join(hermesRoot, ".venv", "bin", "python")].find(
  (candidate) => existsSync(candidate),
);
if (!python) {
  console.log("test:kanban-bridge-find-open: source check passed; no Hermes checkout, run tests skipped");
  process.exit(0);
}

const home = mkdtempSync(path.join(os.tmpdir(), "joshu-kanban-find-open-"));
function bridge(payload) {
  const run = spawnSync(python, [bridgePath], {
    input: JSON.stringify(payload),
    env: { ...process.env, HERMES_AGENT_ROOT: hermesRoot, HERMES_KANBAN_HOME: home, HERMES_HOME: home },
    encoding: "utf8",
  });
  const line = run.stdout.trim().split("\n").pop() ?? "";
  assert.ok(line, `bridge printed nothing: ${run.stderr}`);
  return JSON.parse(line);
}

try {
  const boards = ["project-harbor", "project-old"];
  for (const board of boards) assert.equal(bridge({ action: "ensure_board", board }).success, true);
  const created = bridge({
    action: "create",
    board: "project-harbor",
    title: "Monday meeting",
    body: "kind: mail_track\nthread_id: t-first",
    assignee: "default",
    workspace_kind: "dir",
    workspace_path: home,
  });
  assert.equal(created.success, true, created.error);

  // Archive the other board the way a box has it: the folder holds only a board.json.
  const oldDir = path.join(home, "kanban", "boards", "project-old");
  const meta = JSON.parse(readFileSync(path.join(oldDir, "board.json"), "utf8"));
  for (const file of ["kanban.db", "kanban.db-wal", "kanban.db-shm"]) rmSync(path.join(oldDir, file), { force: true });
  writeFileSync(path.join(oldDir, "board.json"), JSON.stringify({ ...meta, archived: true }));

  const out = bridge({ action: "find_open_by_text", boards: boards.reverse(), text: "t-first", statuses: ["ready", "blocked"] });
  assert.equal(out.success, true, out.error);
  assert.deepEqual(out.tasks.map((t) => [t.board, t.task_id]), [["project-harbor", created.task_id]]);
} finally {
  rmSync(home, { recursive: true, force: true });
}

console.log("test:kanban-bridge-find-open: all passed");
