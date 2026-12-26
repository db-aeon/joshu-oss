#!/usr/bin/env npx tsx
/**
 * Kanban bridge action `board_activity` (change box-history-cleanup): for each project board,
 * the number of open Kanban tasks, the time of the last change, and the owner tasks that
 * finished after a given time, with their completion summary and the last comment of the
 * worker. Also: `ensure_board` after `archive_board` makes a live board again.
 *
 * The run tests need a Hermes checkout of v0.23 or later (HERMES_AGENT_ROOT, default
 * ~/.hermes/hermes-agent) with its Python (venv/ or .venv/, or JOSHU_TEST_HERMES_PYTHON).
 * Without one, only the source checks run.
 *
 * Usage: npm run test:kanban-bridge-board-activity
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const bridgePath = path.join(__dirname, "hermes-kanban-bridge.py");

// Source checks.
{
  const source = readFileSync(bridgePath, "utf8");
  const start = source.indexOf('if action == "board_activity":');
  assert.ok(start > 0, "the bridge has the action board_activity");
  assert.ok(
    start < source.indexOf("conn = _connect_board(board)"),
    "board_activity runs before the bridge opens the one board of the payload",
  );
  const action = source.slice(start, source.indexOf("conn = _connect_board(board)"));
  assert.match(action, /board_exists\(slug\)/, "board_activity does not open a board that does not exist");
  assert.match(action, /\.get\("archived"\)/, "board_activity does not open an archived board");
  assert.match(
    action,
    /COALESCE\(tenant, ''\) = '' AND COALESCE\(idempotency_key, ''\) = ''/,
    "a task with no tenant counts only when it has no idempotency key (mail ingress and tracks have one)",
  );
}

const hermesRoot = process.env.HERMES_AGENT_ROOT || path.join(os.homedir(), ".hermes", "hermes-agent");
const python = [
  process.env.JOSHU_TEST_HERMES_PYTHON,
  path.join(hermesRoot, "venv", "bin", "python"),
  path.join(hermesRoot, ".venv", "bin", "python"),
].find((candidate) => candidate && existsSync(candidate));

if (!python) {
  console.log("test:kanban-bridge-board-activity — source checks passed; no Hermes checkout, run tests skipped");
  process.exit(0);
}
// The bridge needs Hermes v0.23 or later (module kanban_db_connect, complete_task with force).
if (!existsSync(path.join(hermesRoot, "hermes_cli", "kanban_db_connect.py"))) {
  console.log("test:kanban-bridge-board-activity — source checks passed; the Hermes checkout is older than v0.23, run tests skipped");
  process.exit(0);
}

const home = mkdtempSync(path.join(os.tmpdir(), "joshu-kanban-board-activity-"));
const env = { ...process.env, HERMES_AGENT_ROOT: hermesRoot, HERMES_KANBAN_HOME: home, HERMES_HOME: home };

function bridge(payload) {
  const run = spawnSync(python, [bridgePath], { input: JSON.stringify(payload), env, encoding: "utf8" });
  const line = run.stdout.trim().split("\n").pop() ?? "";
  assert.ok(line, `bridge printed nothing: ${run.stderr}`);
  return JSON.parse(line);
}

/** Builds the boards with the Hermes code, as a worker leaves them, and returns the task ids. */
const SETUP = `
import json, os, sys, time
sys.path.insert(0, os.environ["HERMES_AGENT_ROOT"])
from hermes_cli import kanban_db
from hermes_cli.kanban_db_connect import connect

DAY = 86400
now = int(time.time())
ids = {}

def board(slug):
    kanban_db.create_board(slug, name=slug)
    kanban_db.init_db(board=slug)
    return connect(board=slug)

def task(conn, key, title, tenant="owner", key_text=None):
    ids[key] = kanban_db.create_task(conn, title=title, body="x", assignee="default", tenant=tenant,
                                     idempotency_key=key_text)
    return ids[key]

def age(conn, task_id, days, done=True):
    at = now - days * DAY
    conn.execute("UPDATE tasks SET created_at = ?, started_at = ?, completed_at = ? WHERE id = ?",
                 (at, at, at if done else None, task_id))
    conn.execute("UPDATE task_events SET created_at = ? WHERE task_id = ?", (at, task_id))
    conn.execute("UPDATE task_comments SET created_at = ? WHERE task_id = ?", (at, task_id))
    conn.commit()

# An empty project board.
board("project-empty")

# A project board with only done tasks.
conn = board("project-research")
research = task(conn, "research", "Compare trade-in offers")
kanban_db.add_comment(conn, research, "default", "Offers: Dealer A 21k, Dealer B 20.5k, Dealer C 19.8k.")
kanban_db.complete_task(conn, research, summary="Found three dealers with a trade-in offer",
                        metadata={"dealers": 3}, force=True)
age(conn, research, 35)
event_only = task(conn, "event_only", "Book the car wash")
kanban_db.complete_task(conn, event_only, summary="Booked for Saturday 10:00", force=True)
conn.execute("UPDATE task_runs SET summary = NULL, metadata = NULL WHERE task_id = ?", (event_only,))
conn.commit()
age(conn, event_only, 34)
# Mail tracks and mail ingress have no tenant, but always an idempotency key.
track = task(conn, "track", "Track: dealer thread", tenant=None, key_text="ea-mail-track:abc")
kanban_db.complete_task(conn, track, summary="Thread closed", force=True)
age(conn, track, 33)
# A task made with the Kanban tool of Hermes: no tenant and no idempotency key.
manual = task(conn, "manual", "Sign up for the dealer newsletter", tenant=None)
kanban_db.complete_task(conn, manual, summary="Signed up", force=True)
age(conn, manual, 33)
old = task(conn, "old", "Old owner task")
kanban_db.complete_task(conn, old, summary="Done long ago", force=True)
age(conn, old, 90)

# A project board with a blocked task.
conn = board("project-waiting")
blocked = task(conn, "blocked", "Wait for the signature")
kanban_db.block_task(conn, blocked, reason="waiting on the owner")
age(conn, blocked, 50, done=False)

print(json.dumps({"ids": ids, "now": now}))
`;

try {
  const setup = spawnSync(python, ["-c", SETUP], { env, encoding: "utf8" });
  assert.equal(setup.status, 0, setup.stderr);
  const { ids, now } = JSON.parse(setup.stdout.trim().split("\n").pop());
  const DAY = 86400;
  const near = (actual, expected) => Math.abs(actual - expected) < 120;

  const all = bridge({
    action: "board_activity",
    boards: ["project-empty", "project-research", "project-waiting", "project-missing"],
    tenant: "owner",
    untenanted_without_key: true,
  });
  assert.equal(all.success, true, all.error);
  const byBoard = new Map(all.boards.map((b) => [b.board, b]));

  // An empty board: no open task, and the last change is the time the board was made.
  const empty = byBoard.get("project-empty");
  assert.equal(empty.live, true);
  assert.equal(empty.open_tasks, 0);
  assert.ok(near(empty.last_change_at, now), JSON.stringify(empty));
  assert.deepEqual(empty.finished, []);

  // A board with only done tasks. Its board.json is new, so the last change is now.
  const research = byBoard.get("project-research");
  assert.equal(research.open_tasks, 0);
  const finished = new Map(research.finished.map((t) => [t.task_id, t]));
  assert.ok(!finished.has(ids.track), "a track has an idempotency key and is left out");
  assert.equal(finished.get(ids.manual)?.summary, "Signed up", "a task with no tenant and no key counts");
  const full = finished.get(ids.research);
  assert.equal(full.title, "Compare trade-in offers");
  assert.ok(near(full.completed_at, now - 35 * DAY));
  assert.equal(full.summary, "Found three dealers with a trade-in offer");
  assert.deepEqual(full.metadata, { dealers: 3 });
  assert.match(full.last_comment, /Dealer A 21k/);
  const eventOnly = finished.get(ids.event_only);
  assert.equal(eventOnly.summary, "Booked for Saturday 10:00", "the summary of the completed event fills in");
  assert.equal(eventOnly.last_comment, null);
  assert.deepEqual(
    research.finished.map((t) => t.task_id),
    [ids.old, ids.research, ids.event_only, ids.manual],
    "oldest finished first",
  );

  // A board with a blocked task.
  const waiting = byBoard.get("project-waiting");
  assert.equal(waiting.open_tasks, 1);
  assert.deepEqual(waiting.finished, []);

  // A board that does not exist is reported, not made.
  assert.deepEqual(byBoard.get("project-missing"), { board: "project-missing", live: false });
  assert.ok(!existsSync(path.join(home, "kanban", "boards", "project-missing")), "the bridge made no board");

  // Only the tasks that finished after the given time.
  const recent = bridge({
    action: "board_activity",
    boards: ["project-research"],
    tenant: "owner",
    finished_after: now - 60 * DAY,
  });
  assert.deepEqual(
    recent.boards[0].finished.map((t) => t.task_id),
    [ids.research, ids.event_only],
    "a task that finished before the given time is left out, and without untenanted_without_key a task with no tenant is left out",
  );

  // Last change from the task times: with an old board.json, an old board reads as old.
  const backdate = spawnSync(
    python,
    [
      "-c",
      `import json, pathlib, time
p = pathlib.Path("${home}") / "kanban" / "boards" / "project-research" / "board.json"
m = json.loads(p.read_text()); m["created_at"] = int(time.time()) - 400 * 86400; p.write_text(json.dumps(m))`,
    ],
    { env, encoding: "utf8" },
  );
  assert.equal(backdate.status, 0, backdate.stderr);
  const aged = bridge({ action: "board_activity", boards: ["project-research"], tenant: "owner" });
  assert.ok(near(aged.boards[0].last_change_at, now - 33 * DAY), JSON.stringify(aged.boards[0]));

  // An archived board is reported as not live. ensure_board then makes a live board that takes a
  // new task (change box-history-cleanup, task 5.2).
  assert.equal(bridge({ action: "archive_board", slug: "project-empty" }).success, true);
  const archived = bridge({ action: "board_activity", boards: ["project-empty"], tenant: "owner" });
  assert.deepEqual(archived.boards[0], { board: "project-empty", live: false });
  assert.equal(bridge({ action: "ensure_board", board: "project-empty", slug: "project-empty" }).success, true);
  const created = bridge({
    action: "create",
    board: "project-empty",
    title: "New task in an old project",
    body: "x",
    assignee: "default",
    workspace_kind: "dir",
    workspace_path: home,
  });
  assert.equal(created.success, true, created.error);
  const again = bridge({ action: "board_activity", boards: ["project-empty"], tenant: "owner" });
  assert.equal(again.boards[0].live, true);
  assert.equal(again.boards[0].open_tasks, 1);
} finally {
  rmSync(home, { recursive: true, force: true });
}

console.log("test:kanban-bridge-board-activity — all passed");
