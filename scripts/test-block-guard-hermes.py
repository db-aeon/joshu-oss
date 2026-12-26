#!/usr/bin/env python3
"""Test of the block guard of plugin joshu-owner-projects against the real Hermes (spec
kanban-dependency-block).

The test loads the plugin from this repository into a Hermes process with an empty Hermes home and
a new Kanban board, and calls the real tool `kanban_block`. It proves the parts that the stand-ins
of scripts/test-owner-projects-plugin.py cannot: that Hermes applies the changed arguments of the
hook, and that the Kanban functions that the hook calls still exist in the pinned Hermes.

Cases, with the plugin:
- a dependency block with no parent task, or with only done parent tasks, is blocked with no block
  kind and no note, and an unblock moves it to ready;
- a dependency block with an open parent task waits in todo, as in Hermes;
- a goal-mode task and a block with kind needs_input keep the Hermes behavior.
Without the plugin, a dependency block with no parent task gets block kind needs_input. When this
case fails, Hermes changed its own rule, so read block_guard.py again.

Needs a Hermes checkout: HERMES_AGENT_ROOT and HERMES_PYTHON (CI sets both). Without them the test
prints SKIP and exits 0.

Usage: npm run test:block-guard-hermes
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PLUGIN = ROOT / ".hermes/plugins/joshu-owner-projects"

INNER = r'''
import json, os, sys
sys.path.insert(0, os.environ["HERMES_AGENT_ROOT"])
from hermes_cli import kanban_db as kb, kanban_db_connect as kbc
import model_tools


def make(title, status=None, **kw):
    with kbc.connect_closing() as conn:
        task_id = kb.create_task(conn, title=title, assignee="default", **kw)
        if status:
            with kb.write_txn(conn):
                conn.execute("UPDATE tasks SET status = ? WHERE id = ?", (status, task_id))
    return task_id


def block(task_id, **args):
    raw = model_tools.handle_function_call(
        "kanban_block", {"task_id": task_id, "reason": "awaiting reply: a person", **args})
    out = json.loads(raw)
    with kbc.connect_closing() as conn:
        task = kb.get_task(conn, task_id)
    return {"ok": out.get("ok"), "error": out.get("error"), "note": "note" in out,
            "status": task.status, "kind": task.block_kind}


results = {}
results["no_parent"] = block(make("no parent"), kind="dependency")
parent = make("open parent")
results["open_parent"] = block(make("child", status="ready", parents=[parent]), kind="dependency")
done = make("done parent", status="done")
child = make("child of done", status="ready", parents=[done])
results["done_parent"] = block(child, kind="dependency")
with kbc.connect_closing() as conn:
    kb.unblock_task(conn, child)
    results["unblocked"] = kb.get_task(conn, child).status
results["goal_mode"] = block(make("goal", goal_mode=True), kind="dependency")
results["needs_input"] = block(make("owner question"), kind="needs_input")
print("RESULTS " + json.dumps(results))
'''


def run(hermes_root: str, python: str, with_plugin: bool) -> dict:
    tmp = Path(tempfile.mkdtemp(prefix="joshu-block-guard-"))
    try:
        home = tmp / "home"
        (home / "plugins").mkdir(parents=True)
        enabled = "\n    - joshu-owner-projects\n" if with_plugin else " []\n"
        (home / "config.yaml").write_text(f"plugins:\n  enabled:{enabled}")
        if with_plugin:
            shutil.copytree(PLUGIN, home / "plugins/joshu-owner-projects",
                            ignore=shutil.ignore_patterns("__pycache__"))
        env = {k: v for k, v in os.environ.items() if not k.startswith("HERMES_KANBAN_")}
        env.update(HERMES_HOME=str(home), HERMES_KANBAN_DB=str(tmp / "kanban.db"),
                   HERMES_AGENT_ROOT=hermes_root)
        done = subprocess.run([python, "-c", INNER], cwd=hermes_root, env=env,
                              capture_output=True, text=True, timeout=300)
        lines = [line for line in done.stdout.splitlines() if line.startswith("RESULTS ")]
        assert done.returncode == 0 and lines, f"Hermes run failed:\n{done.stdout[-2000:]}\n{done.stderr[-4000:]}"
        return json.loads(lines[-1][len("RESULTS "):])
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def main() -> None:
    hermes_root = (os.environ.get("HERMES_AGENT_ROOT") or "").strip()
    python = (os.environ.get("HERMES_PYTHON") or "").strip()
    if not hermes_root or not python or not (Path(hermes_root) / "hermes_cli/kanban_db.py").exists():
        print("SKIP test-block-guard-hermes: set HERMES_AGENT_ROOT and HERMES_PYTHON to a Hermes checkout")
        return

    plain = {"ok": True, "error": None, "note": False, "status": "blocked", "kind": None}
    hermes_rule = {"ok": True, "error": None, "note": True, "status": "blocked", "kind": "needs_input"}

    without = run(hermes_root, python, with_plugin=False)
    assert without["no_parent"] == hermes_rule, (
        f"Hermes changed its rule for a dependency block with no parent task: {without['no_parent']}")

    got = run(hermes_root, python, with_plugin=True)
    assert got["no_parent"] == plain, got["no_parent"]
    assert got["done_parent"] == plain, got["done_parent"]
    assert got["unblocked"] == "ready", got["unblocked"]
    assert got["open_parent"] == {**plain, "status": "todo", "kind": "dependency"}, got["open_parent"]
    assert got["goal_mode"] == hermes_rule, got["goal_mode"]
    assert got["needs_input"] == {**plain, "kind": "needs_input"}, got["needs_input"]
    print("test-block-guard-hermes: ok")


if __name__ == "__main__":
    main()
