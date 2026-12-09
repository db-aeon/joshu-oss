#!/usr/bin/env python3
"""Unit tests of Hermes plugin joshu-skill-harness (change skill-harness-runs, tasks 2.1 to 2.5 and 3.1 to 3.3).

The tests run without Hermes and without a model. A stub of pi stands in for the skill harness, and a
session file that pi 1.8.0 recorded (scripts/fixtures/skill-harness/) is the test data of the session
parser and the step checks.

Usage: python3 scripts/test-skill-harness-plugin.py
"""
from __future__ import annotations

import importlib.util
import json
import logging
import os
import stat
import sys
import tempfile
import textwrap
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PLUGIN = ROOT / ".hermes/plugins/joshu-skill-harness"
FIXTURE = ROOT / "scripts/fixtures/skill-harness/pi-1.8.0-session.jsonl"

spec = importlib.util.spec_from_file_location("joshu_skill_harness", PLUGIN / "__init__.py",
                                              submodule_search_locations=[str(PLUGIN)])
plugin = importlib.util.module_from_spec(spec)
sys.modules["joshu_skill_harness"] = plugin
spec.loader.exec_module(plugin)
flag_mod = sys.modules["joshu_skill_harness.flag"]
log_mod = sys.modules["joshu_skill_harness.session_log"]
checks_mod = sys.modules["joshu_skill_harness.checks"]
runner = sys.modules["joshu_skill_harness.runner"]

FLAGGED = textwrap.dedent("""\
    ---
    name: report-writer
    description: Test skill.
    metadata:
      hermes:
        category: writing
      joshu:
        harness: pi
        model: openrouter/test/model-a  # comment
        tools: [read, write, edit, subagent]
    ---
    # Report writer
    1. Read references/guide.md in full.
    """)
PLAIN = "---\nname: plain\ndescription: Test.\n---\n# Plain skill\nStep one.\n"
HUMANIZER = "\n".join(f"Pattern {n}: a rule line long enough to count." for n in range(1, 101)) + "\n"

FAILED: list[str] = []


def check(name: str, condition: bool, detail: str = "") -> None:
    print(f"{'ok  ' if condition else 'FAIL'} {name}{'' if condition else ' ' + detail}")
    if not condition:
        FAILED.append(name)


def make_home(tmp: Path, checks: list[dict] | None = None) -> Path:
    home = tmp / "hermes"
    skill = home / "skills/writing/report-writer"
    (skill / "references").mkdir(parents=True)
    (skill / "SKILL.md").write_text(FLAGGED)
    (skill / "references/guide.md").write_text("Guide line one of the test.\nGuide line two of the test.\n")
    (skill / "references/humanizer.md").write_text(HUMANIZER)
    if checks is not None:
        (skill / "harness-checks.json").write_text(json.dumps({"checks": checks}))
    plain = home / "skills/mail/plain"
    plain.mkdir(parents=True)
    (plain / "SKILL.md").write_text(PLAIN)
    return home


# --- 2.1 the harness flag -------------------------------------------------------------------------

def test_flag(tmp: Path) -> None:
    flag = flag_mod.parse_flag(FLAGGED)
    check("flag: harness", flag is not None and flag.harness == "pi")
    check("flag: model without the comment", flag.model == "openrouter/test/model-a", flag.model)
    check("flag: tools", flag.tools == ("read", "write", "edit", "subagent"), str(flag.tools))
    check("flag: no flag", flag_mod.parse_flag(PLAIN) is None)
    no_tools = FLAGGED.replace("    tools: [read, write, edit, subagent]\n", "")
    check("flag: default tools", flag_mod.parse_flag(no_tools).tools == ("read", "write", "edit"))
    records: list[logging.LogRecord] = []
    handler = logging.Handler()
    handler.emit = records.append
    logging.getLogger("joshu_skill_harness.flag").addHandler(handler)
    unknown = flag_mod.parse_flag(FLAGGED.replace("harness: pi", "harness: other"))
    logging.getLogger("joshu_skill_harness.flag").removeHandler(handler)
    check("flag: unknown harness counts as no flag", unknown is None)
    check("flag: unknown harness logs one line with the name",
          len(records) == 1 and "'other'" in records[0].getMessage(), str([r.getMessage() for r in records]))

    os.environ["HERMES_HOME"] = str(make_home(tmp, [
        {"id": "guide", "kind": "read_full", "file": "references/guide.md", "fix": "Read the guide."},
        {"id": "bad", "kind": "magic"},
    ]))
    found = flag_mod.skill_flag("report-writer")
    check("flag: box copy found", found is not None and found.skill_dir.name == "report-writer")
    check("flag: invalid step check dropped", [c["id"] for c in found.checks] == ["guide"], str(found.checks))
    check("flag: plain skill has no flag", flag_mod.skill_flag("plain") is None)


# --- 2.2 the skill_view hook ----------------------------------------------------------------------

def test_hook(tmp: Path) -> None:
    os.environ["HERMES_HOME"] = str(make_home(tmp))
    os.environ.pop("JOSHU_OWNER_PROJECTS", None)
    os.environ.pop("HERMES_KANBAN_TASK", None)
    view = json.dumps({"success": True, "name": "report-writer", "content": FLAGGED,
                       "linked_files": {"references": ["references/guide.md"]}})
    out = plugin.transform_tool_result(tool_name="skill_view", args={"name": "report-writer"}, result=view)
    data = json.loads(out or "{}")
    check("hook: flagged skill gets the route note", "Call run_skill" in data.get("content", ""), str(out)[:200])
    check("hook: no steps", "Read references/guide.md" not in data.get("content", ""))
    check("hook: no linked files", "linked_files" not in data)
    check("hook: a read of a linked file is not changed",
          plugin.transform_tool_result(tool_name="skill_view",
                                       args={"name": "report-writer", "file_path": "references/guide.md"},
                                       result=view) is None)
    plain = json.dumps({"success": True, "name": "plain", "content": PLAIN})
    check("hook: plain skill is not changed",
          plugin.transform_tool_result(tool_name="skill_view", args={"name": "plain"}, result=plain) is None)
    os.environ["JOSHU_OWNER_PROJECTS"] = "1"
    data = json.loads(plugin.transform_tool_result(tool_name="skill_view", args={"name": "report-writer"}, result=view))
    check("hook: owner projects on, chat turn gets the task instruction", "task_start" in data["content"])
    os.environ["HERMES_KANBAN_TASK"] = "t_1234abcd"
    data = json.loads(plugin.transform_tool_result(tool_name="skill_view", args={"name": "report-writer"}, result=view))
    check("hook: owner projects on, worker gets the route note", "Call run_skill" in data["content"])
    os.environ.pop("JOSHU_OWNER_PROJECTS", None)
    os.environ.pop("HERMES_KANBAN_TASK", None)


# --- 3.1 the session parser, and 3.2 the step checks on a recorded session ------------------------

def test_recorded_session(tmp: Path) -> None:
    log = log_mod.read_session(FIXTURE)
    check("session: tool calls in order", [c.name for c in log.calls] == ["read", "subagent", "write"],
          str([c.name for c in log.calls]))
    check("session: subagent agent", log.calls[1].subagents == ["reviewer"], str(log.calls[1].subagents))
    check("session: cost counts the subagent", log.cost > 0.0004, str(log.cost))
    check("session: last reply", "final/note.md" in log.last_reply)

    skill_dir = tmp / "hello-skill"
    (skill_dir / "references").mkdir(parents=True)
    (skill_dir / "references/ref.md").write_text("Line one of the reference file.\nLine two of the reference file.\n")
    run_dir = tmp / "run"
    (run_dir / "final").mkdir(parents=True)
    (run_dir / "final/note.md").write_text("A note.\n")
    first_turn_end = 8  # the user message of the second turn is line 8 of the recorded file
    kwargs = dict(skill_dir=skill_dir, run_dir=run_dir, started=0.0, owner_stops=[first_turn_end])
    checks = [
        {"id": "ref", "kind": "read_full", "file": "references/ref.md"},
        {"id": "review", "kind": "subagent", "agent": "reviewer"},
        {"id": "note", "kind": "file", "pattern": "final/note.md"},
        {"id": "stop", "kind": "owner_stop", "before": "note.md"},
    ]
    missed = checks_mod.missed_checks(checks, log, **kwargs)
    check("checks: the recorded session passes all four kinds", missed == [], str(missed))
    missed = checks_mod.missed_checks([{"id": "critic", "kind": "subagent", "agent": "critic", "fix": "Run it."}],
                                      log, **kwargs)
    check("checks: a subagent that did not run is missed", [m["id"] for m in missed] == ["critic"])
    missed = checks_mod.missed_checks([{"id": "stop", "kind": "owner_stop", "before": "note.md"}], log,
                                      **{**kwargs, "owner_stops": []})
    check("checks: no stop for the owner is missed", [m["id"] for m in missed] == ["stop"])


def session_lines(calls: list[tuple[str, dict, str]]) -> list[str]:
    """A session file of pi with one assistant message and one tool result per call."""
    out = [json.dumps({"type": "session", "version": 3, "id": "x"})]
    for n, (name, args, result) in enumerate(calls):
        out.append(json.dumps({"type": "message", "message": {
            "role": "assistant", "content": [{"type": "toolCall", "id": f"c{n}", "name": name, "arguments": args}],
            "usage": {"cost": {"total": 0.001}}}}))
        out.append(json.dumps({"type": "message", "message": {
            "role": "toolResult", "toolCallId": f"c{n}", "toolName": name,
            "content": [{"type": "text", "text": result}]}}))
    return out


def test_partial_read(tmp: Path) -> None:
    lines = HUMANIZER.splitlines()
    calls = [
        ("read", {"path": "references/humanizer.md"}, HUMANIZER),  # the first read, before the drafts
        ("bash", {"command": "cat > doc-draft-3.md <<'EOF'\ntext\nEOF"}, ""),
        ("bash", {"command": "grep -n Pattern references/humanizer.md | head -6"}, "\n".join(lines[:6])),
    ]
    path = tmp / "partial.jsonl"
    path.write_text("\n".join(session_lines(calls)) + "\n")
    skill_dir = tmp / "skill"
    (skill_dir / "references").mkdir(parents=True)
    (skill_dir / "references/humanizer.md").write_text(HUMANIZER)
    reread = {"id": "humanizer-reread", "kind": "read_full", "file": "references/humanizer.md",
              "after": "*-draft-3.md", "fix": "Read the humanizer in full again."}
    kwargs = dict(skill_dir=skill_dir, run_dir=tmp, started=0.0, owner_stops=[1])
    missed = checks_mod.missed_checks([reread], log_mod.read_session(path), **kwargs)
    check("checks: a grep of a few lines after Draft 3 is missed", [m["id"] for m in missed] == ["humanizer-reread"],
          str(missed))
    check("checks: the reason names the share", missed and "6%" in missed[0]["reason"], str(missed))
    path.write_text("\n".join(session_lines(calls + [("bash", {"command": "cat references/humanizer.md"}, HUMANIZER)])) + "\n")
    check("checks: a full cat after Draft 3 passes",
          checks_mod.missed_checks([reread], log_mod.read_session(path), **kwargs) == [])
    path.write_text("\n".join(session_lines(calls[:1])) + "\n")
    missed = checks_mod.missed_checks([reread], log_mod.read_session(path), **kwargs)
    check("checks: no anchor file means missed", missed and "no file" in missed[0]["reason"], str(missed))


# --- 2.3 to 2.5 and 3.3: run_skill with a stub of pi ----------------------------------------------

STUB = r'''#!/usr/bin/env python3
"""Stub of pi for the tests: writes a session file and answers by the prompt."""
import json, os, sys, time
from pathlib import Path
args = sys.argv[1:]
prompt = args[-1]
session_dir = Path(args[args.index("--session-dir") + 1]); run_id = args[args.index("--session-id") + 1]
skill_dir = Path(args[args.index("--skill") + 1])
session_dir.mkdir(parents=True, exist_ok=True)
files = sorted(session_dir.glob(f"*_{run_id}.jsonl"))
session = files[-1] if files else session_dir / f"2026-01-01T00-00-00-000Z_{run_id}.jsonl"
calls = Path("stub-calls.json")
log = json.loads(calls.read_text()) if calls.exists() else []
log.append({"args": args, "env": sorted(os.environ)})
calls.write_text(json.dumps(log))
n = len(log)
def call(name, arguments, result):
    with session.open("a") as fh:
        fh.write(json.dumps({"type": "message", "message": {"role": "user", "content": [{"type": "text", "text": prompt}]}}) + "\n")
        fh.write(json.dumps({"type": "message", "message": {"role": "assistant", "content": [
            {"type": "toolCall", "id": f"c{n}", "name": name, "arguments": arguments}], "usage": {"cost": {"total": 0.01}}}}) + "\n")
        fh.write(json.dumps({"type": "message", "message": {"role": "toolResult", "toolCallId": f"c{n}", "toolName": name,
            "content": [{"type": "text", "text": result}]}}) + "\n")
humanizer = (skill_dir / "references/humanizer.md").read_text()
if prompt.startswith("/skill:"):
    call("read", {"path": "references/humanizer.md"}, humanizer)
    print("Here is the outline. Do you approve it?")
elif prompt.startswith("Before the document is finished"):
    if os.path.exists("fix-on-extra-turn"):
        call("read", {"path": "references/humanizer.md"}, humanizer)
    Path("final/report.md").write_text("Report, after the extra turn.\n")
    print("I read the humanizer again and updated the document.")
elif "claim" in prompt:
    print("The document is saved.")
else:
    call("write", {"path": "report-draft-3.md", "content": "draft"}, "ok")
    Path("report-draft-3.md").write_text("draft\n")
    Path("final").mkdir(exist_ok=True)
    Path("final/report.md").write_text("Report.\n")
    print("final/report.md is done.")
'''


def setup_runner(tmp: Path) -> tuple[Path, Path]:
    home = make_home(tmp, [{"id": "humanizer-reread", "kind": "read_full", "file": "references/humanizer.md",
                            "after": "*-draft-3.md", "fix": "Read references/humanizer.md in full again."}])
    stub = tmp / "pi-stub"
    stub.write_text(STUB)
    stub.chmod(stub.stat().st_mode | stat.S_IEXEC)
    desktop = tmp / "Desktop"
    desktop.mkdir()
    os.environ.update({
        "HERMES_HOME": str(home), "JOSHU_PI_COMMAND": str(stub), "JOSHU_SKILL_RUNS_DIR": str(tmp / "runs"),
        "JOSHU_PI_ROOT": str(tmp / "pi-root"), "OPENROUTER_API_KEY": "test-openrouter-key",
        "COMPOSIO_API_KEY": "test-composio-key", "HERMES_API_KEY": "test-hermes-key",
    })
    os.environ.pop("JOSHU_OWNER_PROJECTS", None)
    os.environ.pop("HERMES_KANBAN_TASK", None)
    os.chdir(desktop)  # outside Hermes, the owner Desktop is the working folder
    return home, desktop


def test_runner(tmp: Path) -> None:
    _, desktop = setup_runner(tmp)
    first = json.loads(runner.run_skill({"skill": "report-writer", "request": "A report on lunch."}))
    check("run_skill: outline stop is needs_owner", first.get("state") == "needs_owner", str(first))
    check("run_skill: next says to relay word for word", "word for word" in first.get("next", ""))
    run_dir = Path(os.environ["JOSHU_SKILL_RUNS_DIR"]) / first["run_id"]
    stub_calls = json.loads((run_dir / "stub-calls.json").read_text())
    args = stub_calls[0]["args"]
    env = [k for k in stub_calls[0]["env"] if not k.startswith("__CF_")]  # macOS adds __CF_USER_TEXT_ENCODING
    check("run_skill: the environment has only the model key",
          env == sorted(["PATH", "HOME", "PI_CODING_AGENT_DIR", "LANG", "OPENROUTER_API_KEY"]), str(env))
    check("run_skill: one skill, no discovery", "--no-skills" in args and args[args.index("--skill") + 1].endswith("report-writer"))
    check("run_skill: tools of the flag", args[args.index("--tools") + 1] == "read,write,edit,subagent")
    check("run_skill: subagent extension", "-e" in args and args[args.index("-e") + 1].endswith("subagent/index.ts"))
    check("run_skill: model of the flag", args[args.index("--model") + 1] == "openrouter/test/model-a")
    check("run_skill: session id is the run id", args[args.index("--session-id") + 1] == first["run_id"])
    check("run_skill: first prompt runs the skill", args[-1].startswith("/skill:report-writer A report on lunch."))

    claim = json.loads(runner.run_skill({"run_id": first["run_id"], "request": "I claim it is done"}))
    check("run_skill: a reply that claims a document with no file is needs_owner", claim.get("state") == "needs_owner",
          str(claim))

    (desktop / "report.md").write_text("The file of the owner.\n")
    (run_dir / "fix-on-extra-turn").write_text("")
    done = json.loads(runner.run_skill({"run_id": first["run_id"], "request": "Approved"}))
    stub_calls = json.loads((run_dir / "stub-calls.json").read_text())
    check("run_skill: a miss sends one extra turn", len(stub_calls) == 4, str(len(stub_calls)))
    check("run_skill: the extra turn names the fix", "Read references/humanizer.md in full again." in stub_calls[-1]["args"][-1])
    check("run_skill: the answer goes into the same session", stub_calls[2]["args"][-1] == "Approved")
    check("run_skill: done after the extra turn", done.get("state") == "done" and done.get("missed_steps") == [], str(done))
    check("run_skill: the file of the owner does not change", (desktop / "report.md").read_text() == "The file of the owner.\n")
    check("run_skill: the document goes to a free name",
          [Path(p).resolve() for p in done.get("documents", [])] == [(desktop / "report-2.md").resolve()],
          str(done.get("documents")))
    check("run_skill: next starts with the path", "first path of `documents`" in done.get("next", ""))

    unknown = json.loads(runner.run_skill({"run_id": "no-such-run", "request": "Approved"}))
    check("run_skill: unknown id fails", not unknown["ok"] and "start a new skill run" in unknown["error"])


def test_runner_still_missed(tmp: Path) -> None:
    setup_runner(tmp)
    first = json.loads(runner.run_skill({"skill": "report-writer", "request": "A report."}))
    done = json.loads(runner.run_skill({"run_id": first["run_id"], "request": "Approved"}))
    run_dir = Path(os.environ["JOSHU_SKILL_RUNS_DIR"]) / first["run_id"]
    calls = json.loads((run_dir / "stub-calls.json").read_text())
    check("run_skill: only one extra turn when the step stays missed", len(calls) == 3, str(len(calls)))
    check("run_skill: the missed step is in the result", [m["id"] for m in done.get("missed_steps", [])] == ["humanizer-reread"],
          str(done))
    check("run_skill: next tells the owner about the step", "humanizer-reread" in done.get("next", ""))


def test_runner_gates(tmp: Path) -> None:
    setup_runner(tmp)
    os.environ["JOSHU_OWNER_PROJECTS"] = "1"
    refused = json.loads(runner.run_skill({"skill": "report-writer", "request": "A report."}))
    check("run_skill: owner projects on, chat turn is refused", not refused["ok"] and "task_start" in refused["error"])
    os.environ["HERMES_KANBAN_TASK"] = "t_1234abcd"
    task = json.loads(runner.run_skill({"skill": "report-writer", "request": "A report."}))
    check("run_skill: owner projects on, worker runs", task.get("state") == "needs_owner", str(task))
    check("run_skill: worker next uses kanban_block", "kanban_block" in task.get("next", ""))
    check("run_skill: worker next keeps the question whole", "do not shorten" in task.get("next", ""))
    again = json.loads(runner.run_skill({"skill": "report-writer", "request": "A report. The owner approved."}))
    check("run_skill: a new run in a task with a waiting run is refused",
          not again["ok"] and again.get("run_id") == task["run_id"] and task["run_id"] in again["error"], str(again))
    os.environ["HERMES_KANBAN_TASK"] = "t_other999"
    other = json.loads(runner.run_skill({"skill": "report-writer", "request": "A report."}))
    check("run_skill: another task starts its own run", other.get("state") == "needs_owner" and other["run_id"] != task["run_id"],
          str(other))
    os.environ["HERMES_KANBAN_TASK"] = "t_1234abcd"
    done = json.loads(runner.run_skill({"run_id": task["run_id"], "request": "Approved"}))
    check("run_skill: worker done next completes the task with the path first",
          done.get("state") == "done" and "kanban_complete" in done.get("next", "") and "first path" in done.get("next", ""),
          str(done)[:300])
    os.environ.pop("JOSHU_OWNER_PROJECTS", None)
    os.environ.pop("HERMES_KANBAN_TASK", None)
    os.environ.pop("OPENROUTER_API_KEY", None)
    missing = json.loads(runner.run_skill({"skill": "report-writer", "request": "A report."}))
    check("run_skill: missing key names the provider", not missing["ok"] and "'openrouter'" in missing["error"], str(missing))
    check("run_skill: a failed run says not to do the steps", "Do not do the steps" in missing.get("next", ""), str(missing))
    plain = json.loads(runner.run_skill({"skill": "plain", "request": "Hi."}))
    check("run_skill: a skill without a flag is refused", not plain["ok"] and "no harness flag" in plain["error"])


def test_agent_models(tmp: Path) -> None:
    block = FLAGGED.replace("tools: [read, write, edit, subagent]\n",
                            "tools: [read, write, edit, subagent]\n    agents:\n      reviewer: anthropic/test-critic  # note\n"
                            "      ghost: openrouter/test/ghost\n    other: x\n")
    flag = flag_mod.parse_flag(block)
    check("agents: block form", flag.agents == {"reviewer": "anthropic/test-critic", "ghost": "openrouter/test/ghost"},
          str(flag.agents))
    check("agents: keys after the block stay keys of joshu", flag_mod.joshu_block(block).get("other") == "x")
    flow = FLAGGED.replace("tools: [read, write, edit, subagent]\n",
                           "tools: [read, write, edit, subagent]\n    agents: {reviewer: anthropic/test-critic}\n")
    check("agents: flow form", flag_mod.parse_flag(flow).agents == {"reviewer": "anthropic/test-critic"})
    check("agents: none", flag_mod.parse_flag(FLAGGED).agents == {})

    home, _ = setup_runner(tmp)
    (home / "skills/writing/report-writer/SKILL.md").write_text(block)
    os.environ["ANTHROPIC_API_KEY"] = "test-anthropic-key"
    first = json.loads(runner.run_skill({"skill": "report-writer", "request": "A report."}))
    run_dir = Path(os.environ["JOSHU_SKILL_RUNS_DIR"]) / first["run_id"]
    calls = json.loads((run_dir / "stub-calls.json").read_text())
    env = [k for k in calls[0]["env"] if not k.startswith("__CF_")]
    check("agents: the environment has the key of each provider",
          env == sorted(["PATH", "HOME", "PI_CODING_AGENT_DIR", "LANG", "OPENROUTER_API_KEY", "ANTHROPIC_API_KEY"]), str(env))
    reviewer = (runner.data_dir() / "pi-agent/runs" / first["run_id"] / "agents/reviewer.md").read_text()
    check("agents: the agent file of the run names the model", reviewer.startswith("---\nmodel: anthropic/test-critic\n"),
          reviewer[:80])
    check("agents: the agent keeps its tools", "tools: read" in reviewer)
    check("agents: an unknown agent gets no file", not (runner.data_dir() / "pi-agent/runs" / first["run_id"] / "agents/ghost.md").exists())
    plain_run = runner.write_agent_dir("plain-run", {})
    check("agents: without a model, the agent has no model line", "model:" not in (plain_run / "agents/reviewer.md").read_text())
    os.environ.pop("ANTHROPIC_API_KEY", None)
    missing = json.loads(runner.run_skill({"skill": "report-writer", "request": "A report."}))
    check("agents: a missing key of an agent model fails the start", not missing["ok"] and "'anthropic'" in missing["error"],
          str(missing))


def test_failed_subagent(tmp: Path) -> None:
    def entry(role, content, **extra):
        return json.dumps({"type": "message", "message": {"role": role, "content": content, **extra}})
    def subagent_call(n, result_detail):
        return [
            entry("assistant", [{"type": "toolCall", "id": f"s{n}", "name": "subagent",
                                 "arguments": {"agent": "reviewer", "task": "Read the draft."}}]),
            entry("toolResult", [{"type": "text", "text": "Agent error"}], toolCallId=f"s{n}", toolName="subagent",
                  details={"results": [result_detail]}),
        ]
    refused = {"agent": "reviewer", "model": "openrouter/anthropic/test", "stopReason": "error",
               "errorMessage": "404 Model blocked by guardrail", "usage": {"cost": 0}}
    path = tmp / "session.jsonl"
    path.write_text("\n".join(subagent_call(1, refused)) + "\n")
    log = log_mod.read_session(path)
    check("subagent: a failed run is not counted as ran", log.calls[0].subagents == [] and log.calls[0].failed_subagents,
          str(log.calls[0]))
    missed = checks_mod.missed_checks([{"id": "critic", "kind": "subagent", "agent": "reviewer"}], log,
                                      skill_dir=tmp, run_dir=tmp, started=0, owner_stops=[])
    check("subagent: a call whose agent failed is missed, with the error",
          [m["id"] for m in missed] == ["critic"] and "guardrail" in missed[0]["reason"], str(missed))
    answered = {"agent": "reviewer", "stopReason": "stop", "usage": {"cost": 0.01}}
    path.write_text("\n".join(subagent_call(1, refused) + subagent_call(2, answered)) + "\n")
    missed = checks_mod.missed_checks([{"id": "critic", "kind": "subagent", "agent": "reviewer"}], log_mod.read_session(path),
                                      skill_dir=tmp, run_dir=tmp, started=0, owner_stops=[])
    check("subagent: a later answer of the agent passes", missed == [], str(missed))


def test_technical_writing(tmp: Path) -> None:
    """Task 4.1: the flag and the step checks of the factory skill technical-writing."""
    source = ROOT / "integrations/hermes/skills/writing/technical-writing"
    home = tmp / "hermes"
    (home / "skills/joshu/writing").mkdir(parents=True)
    (home / "skills/joshu/writing/technical-writing").symlink_to(source)
    os.environ["HERMES_HOME"] = str(home)
    flag = flag_mod.skill_flag("technical-writing")
    check("technical-writing: harness pi", flag is not None and flag.harness == "pi", str(flag))
    check("technical-writing: model", flag.model == "openrouter/deepseek/deepseek-v4.1-flash-1017", flag.model)
    check("technical-writing: tools", flag.tools == ("read", "write", "edit", "subagent"), str(flag.tools))
    check("technical-writing: critic on Haiku 5.5",
          runner.agent_models(flag) == {"reviewer": "openrouter/anthropic/claude-haiku-5.5"}, str(flag.agents))
    check("technical-writing: the five step checks",
          [c["id"] for c in flag.checks] == ["guide", "outline-stop", "drafts", "critic", "humanizer-reread"],
          str(flag.checks))
    for entry in flag.checks:
        for key in ("file",):
            if entry.get(key):
                check(f"technical-writing: step check {entry['id']} names a file of the skill", (source / entry[key]).is_file())


def main() -> int:
    saved_env, saved_cwd = dict(os.environ), os.getcwd()
    tests = [test_flag, test_hook, test_recorded_session, test_partial_read, test_runner,
             test_runner_still_missed, test_runner_gates, test_agent_models, test_failed_subagent, test_technical_writing]
    for test in tests:
        with tempfile.TemporaryDirectory() as tmp:
            try:
                test(Path(tmp))
            finally:
                os.chdir(saved_cwd)
                os.environ.clear()
                os.environ.update(saved_env)
    print(f"\n{'FAILED: ' + ', '.join(FAILED) if FAILED else 'all skill harness tests passed'}")
    return 1 if FAILED else 0


if __name__ == "__main__":
    sys.exit(main())
