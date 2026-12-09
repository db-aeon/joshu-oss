#!/usr/bin/env node
/**
 * Tests: action complete of scripts/hermes-kanban-bridge.py closes a running task whose worker is
 * alive (spec kanban-worker-stop, change hermes-v0234-upgrade). Hermes v0.23 refuses that close
 * without force (LiveClaimError) and refuses a completion with no summary; the bridge passes force
 * and the audit comment as the summary, and the dispatcher of Hermes then ends the worker.
 *
 * Needs a Hermes checkout (HERMES_AGENT_ROOT, with venv/ or .venv/). Without one, the test is skipped.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const bridgePath = path.join(__dirname, "hermes-kanban-bridge.py");
const hermesRoot = process.env.HERMES_AGENT_ROOT || path.join(os.homedir(), ".hermes", "hermes-agent");
const python = [path.join(hermesRoot, "venv", "bin", "python"), path.join(hermesRoot, ".venv", "bin", "python")].find(
  (candidate) => existsSync(candidate),
);
if (!python) {
  console.log("SKIP test-kanban-bridge-complete-live: no Hermes checkout");
  process.exit(0);
}

const home = mkdtempSync(path.join(os.tmpdir(), "joshu-kanban-complete-"));
const env = { ...process.env, HERMES_AGENT_ROOT: hermesRoot, HERMES_KANBAN_HOME: home, HERMES_HOME: home };
const worker = spawn("sleep", ["60"], { stdio: "ignore" });

function bridge(payload) {
  const run = spawnSync(python, [bridgePath], { input: JSON.stringify(payload), env, encoding: "utf8" });
  const line = run.stdout.trim().split("\n").pop() ?? "";
  assert.ok(line, `bridge printed nothing: ${run.stderr}`);
  return JSON.parse(line);
}

function hermes(code) {
  const run = spawnSync(python, ["-c", code], { cwd: hermesRoot, env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  return run.stdout.trim().split("\n").pop();
}

try {
  assert.equal(bridge({ action: "ensure_board", board: "ea-scheduling" }).success, true);
  // A running task with a live worker: the sleep process stands in for the worker.
  const taskId = hermes(`
from hermes_cli import kanban_db as kb
from hermes_cli.kanban_db_connect import connect
conn = connect(board="ea-scheduling")
tid = kb.create_task(conn, title="Book a call with Sam")
conn.execute("UPDATE tasks SET status='running', claim_lock='test-host:1', worker_pid=? WHERE id=?", (${worker.pid}, tid))
conn.commit()
try:
    kb.complete_task(conn, tid, summary="closed")
    print("ERROR: Hermes closed a live worker's task without force")
except kb.LiveClaimError:
    print(tid)
`);
  assert.match(taskId, /^t_/, taskId);

  const done = bridge({ action: "complete", board: "ea-scheduling", task_id: taskId, comment: "The owner cancelled the call." });
  assert.equal(done.success, true, JSON.stringify(done));
  const status = hermes(`
from hermes_cli import kanban_db as kb
from hermes_cli.kanban_db_connect import connect
print(kb.get_task(connect(board="ea-scheduling"), "${taskId}").status)
`);
  assert.equal(status, "done");
} finally {
  worker.kill();
  rmSync(home, { recursive: true, force: true });
}

console.log("test-kanban-bridge-complete-live: ok");
