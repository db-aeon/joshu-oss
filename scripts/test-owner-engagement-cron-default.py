#!/usr/bin/env python3
"""
Unit test for the cron check of the owner engagement audit (issue #42).

The probe (scripts/lib/owner_engagement_probe.py) reports flag `cronDefaultModelSet` when the
Hermes config.yaml of the box sets both `cron.model` and `cron.model_provider`. The report
(scripts/owner-engagement-audit.py) shows "(model not pinned)" for a cron job only when the
job has no model and the box has no cron default.

The test needs no box. It writes config.yaml and cron/jobs.json to a temporary Hermes home.
It runs the YAML path when PyYAML is installed, and always runs the line reader that the
probe uses when the Python of the box has no PyYAML.
"""
from __future__ import annotations

import importlib.util
import json
import sqlite3
import sys
import tempfile
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parent


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


PROBE = SCRIPTS / "lib" / "owner_engagement_probe.py"
if not PROBE.exists():
    # joshu-oss: the OSS export leaves out the owner engagement audit, which is fleet tooling.
    print("test-owner-engagement-cron-default: skipped (no owner engagement audit in this tree)")
    sys.exit(0)

probe = load("owner_engagement_probe", PROBE)
audit = load("owner_engagement_audit", SCRIPTS / "owner-engagement-audit.py")

WITH_DEFAULT = """\
model:
  default: deepseek/deepseek-v4.1-flash
  provider: openrouter
cron:
  max_parallel_jobs: 2
  model: deepseek/deepseek-v4.1-flash  # written by Joshu at each start
  model_provider: "openrouter"
kanban:
  dispatch_in_gateway: true
"""

WITHOUT_DEFAULT = """\
model:
  default: deepseek/deepseek-v4.1-flash
  provider: openrouter
cron:
  max_parallel_jobs: 2
kanban:
  model: not-the-cron-block
"""

ONLY_MODEL = """\
cron:
  model: deepseek/deepseek-v4.1-flash
  model_provider: ''
"""

EMPTY_CRON = """\
cron:
model:
  default: deepseek/deepseek-v4.1-flash
"""

JOBS = {
    "jobs": [
        {"name": "EA morning", "enabled": True, "last_status": "ok", "last_run_at": "2026-11-29T13:00:00Z"},
        {"name": "Team stand-up", "enabled": True, "last_status": "ok", "model": "deepseek/deepseek-v4.1-flash"},
    ]
}

failures = []


def check(label, got, want):
    if got != want:
        failures.append(f"{label}: got {got!r}, want {want!r}")
    print(f"{'ok  ' if got == want else 'FAIL'} {label}")


def run_probe(home, config):
    probe.HERMES = str(home)
    (home / "cron").mkdir(exist_ok=True)
    (home / "cron" / "jobs.json").write_text(json.dumps(JOBS))
    config_path = home / "config.yaml"
    if config is None:
        config_path.unlink(missing_ok=True)
    else:
        config_path.write_text(config)
    return probe.cron_jobs()


def report_marks(cron):
    return [line for line in audit.cron_lines(cron) if "(model not pinned)" in line]


def run_cases(mode):
    with tempfile.TemporaryDirectory() as tmp:
        home = Path(tmp)
        cases = [
            ("cron.model and cron.model_provider set", WITH_DEFAULT, True),
            ("no cron.model", WITHOUT_DEFAULT, False),
            ("cron.model without cron.model_provider", ONLY_MODEL, False),
            ("empty cron block", EMPTY_CRON, False),
            ("no config.yaml", None, False),
        ]
        for label, config, want in cases:
            cron = run_probe(home, config)
            check(f"[{mode}] {label}: cronDefaultModelSet", cron["cronDefaultModelSet"], want)
            marks = report_marks(cron)
            # The pinned job is never marked. The unpinned job is marked only without a default.
            want_marks = [] if want else ["EA morning"]
            check(f"[{mode}] {label}: jobs marked (model not pinned)",
                  [line.split(":", 1)[0].lstrip("- ") for line in marks], want_marks)
            # The probe prints the flag only, never the model name.
            check(f"[{mode}] {label}: no model name in the cron section",
                  "deepseek" in json.dumps({k: v for k, v in cron.items() if k != "jobs"}), False)


try:
    import yaml  # noqa: F401
except ImportError:
    print("PyYAML not installed: the YAML path is not tested here")
else:
    run_cases("yaml")

# The line reader: hide PyYAML from the probe.
saved = sys.modules.get("yaml")
sys.modules["yaml"] = None
try:
    run_cases("line reader")
finally:
    if saved is None:
        sys.modules.pop("yaml", None)
    else:
        sys.modules["yaml"] = saved

# The gateway process and the jChat messages of release 0.1.70 and later (issue #422).
for args, want in [
    ("/opt/hermes/.venv/bin/python /usr/local/bin/hermes gateway run", True),
    ("python -P -c import os, site, sys; sys.argv[0]='hermes'; sys.exit(main()) gateway run --replace", True),
    ("python -P -c import os, site, sys; sys.argv[0]='hermes'; sys.exit(main()) gateway status", False),
]:
    check(f"gateway process: {args[-30:]}", probe.SERVICES["hermes-gateway"](args, "/"), want)

with tempfile.TemporaryDirectory() as home:
    db = sqlite3.connect(Path(home) / "state.db")
    db.execute("CREATE TABLE sessions (id TEXT, source TEXT, started_at REAL)")
    db.execute("CREATE TABLE messages (session_id TEXT, role TEXT, content TEXT, timestamp REAL)")
    db.executemany("INSERT INTO sessions VALUES (?, ?, ?)",
                   [("a", "local", probe.NOW), ("b", "gui", probe.NOW), ("c", "kanban", probe.NOW)])
    db.executemany("INSERT INTO messages VALUES (?, 'user', ?, ?)", [
        ("a", "Hello", probe.NOW), ("b", None, probe.NOW), ("c", "Do the task", probe.NOW),
        ("a", "[IMPORTANT: Background process 1 completed (exit code 0).", probe.NOW),
    ])
    db.commit()
    db.close()
    saved_home, probe.HERMES = probe.HERMES, home
    try:
        counts = {k: sum(v.values()) for k, v in probe.hermes_state()["ownerMessagesByChannel"].items()}
    finally:
        probe.HERMES = saved_home
    check("jChat messages of the owner count as webChat", counts, {"webChat": 2})

if failures:
    print("\n".join(failures))
    sys.exit(1)
print("all owner engagement probe checks passed")
