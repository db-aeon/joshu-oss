"""Tool run_skill: one skill run in the skill harness (pi), with one pi session per skill run.

A new skill run sends `/skill:<name> <request>` with the handoff text. A call with `run_id` sends
the answer of the owner into the same session. Code sets the state after each turn: `done` when the
skill harness saved a file in `final/` of the run folder during the turn, else `needs_owner`. Before
`done`, the step checks of the skill run on the session log, with one extra turn on a miss. The
finished documents are copied to the owner Desktop.
"""
from __future__ import annotations

import json
import logging
import os
import re
import secrets
import shutil
import subprocess
import time
from pathlib import Path
from typing import Any

from . import checks as step_checks
from .flag import HarnessFlag, hermes_home, skill_flag
from .session_log import read_session

logger = logging.getLogger(__name__)

PLUGIN_DIR = Path(__file__).resolve().parent
TURN_SECONDS = 1800
SUBAGENT_EXTENSION = "node_modules/@earendil-works/pi-coding-agent/examples/extensions/subagent/index.ts"
# Provider of a pi model id -> the environment variable with its key.
PROVIDER_KEYS = {
    "openrouter": "OPENROUTER_API_KEY",
    "anthropic": "ANTHROPIC_API_KEY",
    "openai": "OPENAI_API_KEY",
    "google": "GEMINI_API_KEY",
}
_RUN_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{2,100}$")

HANDOFF = (
    "You run headless: you cannot talk to the owner while you work. Where the skill stops for the "
    "owner's approval or answer, end your reply with that request and stop. Your reply goes to the "
    "owner word for word, and the answer of the owner comes back to you in this session. Keep drafts "
    "and other working files in the current folder. Save the finished document in the folder final/ "
    "(for example final/<name>.md), and save nothing else there."
)
EXTRA_TURN = (
    "Before the document is finished, these steps of the skill are missing:\n{items}\n"
    "Do these steps now, update the document in final/ when a step changes it, and reply with what you changed."
)
NEXT_NEEDS_OWNER_CHAT = (
    "The skill is waiting for the owner. Send `reply` to the owner word for word and end your turn. "
    "Do not answer it yourself and do not approve it for the owner. When the owner answers, call "
    "run_skill with run_id = \"{run_id}\" and request = the answer of the owner, word for word."
)
NEXT_NEEDS_OWNER_TASK = (
    "The skill is waiting for the owner. Call kanban_block with kind \"needs_input\" and reason = `reply` "
    "word for word, also when it is long: `reply` is the one question of this task, so do not shorten or "
    "summarize it. Do not answer it yourself and do not approve it for the owner. When the task "
    "continues, the answer of the owner is the newest comment of the task: call run_skill with "
    "run_id = \"{run_id}\" and request = that answer, word for word."
)
NEXT_DONE = (
    "The document is done. Give the owner the first path of `documents` on the first line, then a "
    "summary of two or three sentences from `reply`. Do not open, read, or change the document."
)
NEXT_DONE_TASK = (
    "The document is done. Complete the task with kanban_complete: the summary starts with the first path "
    "of `documents` on the first line, then two or three sentences from `reply`. Do not open, read, or "
    "change the document, and do no more work on it."
)
NEXT_MISSED = " Also tell the owner in one sentence which steps of the skill did not run: {steps}."
NEXT_FAILED = (
    "The skill run failed. Tell the owner in one sentence that the skill could not run and that the "
    "Joshu team gets the error. Do not do the steps of the skill yourself and do not write the document."
)
TASK_RUN_WAITS = (
    "Skill run {run_id} of this task waits on the owner. Do not start a new skill run: call run_skill "
    "with run_id = \"{run_id}\" and request = the answer of the owner (the newest comment of the task "
    "that starts with \"Owner answer:\"), word for word."
)
OWNER_PROJECTS_REFUSAL = (
    "On this box, a skill run is the work on a task, not a chat turn. Start a task for the request of "
    "the owner with task_start; the work on the task calls run_skill."
)


# --- places ---------------------------------------------------------------------------------------

def data_dir() -> Path:
    path = hermes_home() / "plugin-data" / "joshu-skill-harness"
    path.mkdir(parents=True, exist_ok=True)
    return path


def runs_root() -> Path:
    return Path(os.environ.get("JOSHU_SKILL_RUNS_DIR") or "/tmp/joshu-scratch/skill-runs")


def pi_root() -> Path:
    return Path(os.environ.get("JOSHU_PI_ROOT") or "/opt/pi")


def pi_command() -> list[str]:
    override = os.environ.get("JOSHU_PI_COMMAND", "").strip()
    return [override] if override else [str(pi_root() / "node_modules/.bin/pi")]


def owner_desktop() -> Path:
    try:
        from agent.runtime_cwd import resolve_agent_cwd
        return Path(resolve_agent_cwd())
    except Exception:  # noqa: BLE001 - outside Hermes (tests), use the working folder
        return Path.cwd()


def owner_projects_on() -> bool:
    return bool(re.fullmatch(r"(1|true|yes|on)", os.environ.get("JOSHU_OWNER_PROJECTS", "").strip(), re.I))


def in_task() -> bool:
    return bool(current_task())


def current_task() -> str:
    return os.environ.get("HERMES_KANBAN_TASK", "").strip()


# --- run records ----------------------------------------------------------------------------------

def _records_file() -> Path:
    return data_dir() / "runs.json"


def load_records() -> dict:
    try:
        return json.loads(_records_file().read_text())
    except (OSError, ValueError):
        return {}


def save_record(run_id: str, record: dict) -> None:
    records = load_records()
    records[run_id] = record
    tmp = _records_file().with_suffix(".tmp")
    tmp.write_text(json.dumps(records, indent=1))
    tmp.replace(_records_file())


def waiting_run(task: str, skill: str) -> str:
    """The skill run of this Kanban task that waits on the owner, or "" (a new worker run of the task
    does not see the run id of the last one)."""
    if not task:
        return ""
    for run_id, record in reversed(list(load_records().items())):
        if record.get("kanban_task") == task and record.get("skill") == skill and record.get("state") == "needs_owner":
            return run_id
    return ""


def session_file(run_id: str) -> Path | None:
    files = sorted((data_dir() / "pi-sessions").rglob(f"*_{run_id}.jsonl"))
    return files[-1] if files else None


# --- the pi process -------------------------------------------------------------------------------

def resolve_model(flag: HarnessFlag) -> str:
    if flag.model:
        return flag.model
    model = os.environ.get("JOSHU_HERMES_MODEL", "").strip()
    provider = os.environ.get("JOSHU_HERMES_PROVIDER", "").strip() or "openrouter"
    return f"{provider}/{model}" if model else ""


def _dotenv_value(key: str) -> str:
    try:
        for line in (hermes_home() / ".env").read_text().splitlines():
            if line.startswith(f"{key}="):
                return line.split("=", 1)[1].strip().strip("\"'")
    except OSError:
        pass
    return ""


def provider_keys(models: list[str]) -> dict[str, str]:
    """The key of the provider of each model, by the name of its environment variable."""
    keys: dict[str, str] = {}
    for model in models:
        provider = model.split("/", 1)[0]
        key_name = PROVIDER_KEYS.get(provider)
        if not key_name:
            raise ValueError(f"the skill harness has no key setting for provider {provider!r}")
        key = os.environ.get(key_name, "").strip() or _dotenv_value(key_name)
        if not key:
            raise ValueError(f"the box has no key for provider {provider!r} ({key_name})")
        keys[key_name] = key
    return keys


_MODEL_LINE = re.compile(r"^model:.*\n?", re.M)


def agent_models(flag: HarnessFlag) -> dict[str, str]:
    """The models that the harness flag sets for agents of the plugin; an unknown agent is dropped."""
    known = {path.stem for path in (PLUGIN_DIR / "pi" / "agents").glob("*.md")}
    out = {}
    for name, model in flag.agents.items():
        if name in known:
            out[name] = model
        else:
            logger.warning("joshu-skill-harness: skill %s sets a model for unknown agent %r", flag.skill_dir, name)
    return out


def write_agent_dir(run_id: str, agents: dict[str, str]) -> Path:
    """The pi folder of one skill run: the settings and the agents, each agent with the model that
    the harness flag sets for it. Without a model, an agent uses the model of the skill run."""
    agent_dir = data_dir() / "pi-agent" / "runs" / run_id
    (agent_dir / "agents").mkdir(parents=True, exist_ok=True)
    shutil.copyfile(PLUGIN_DIR / "pi" / "settings.json", agent_dir / "settings.json")
    for source in (PLUGIN_DIR / "pi" / "agents").glob("*.md"):
        text = _MODEL_LINE.sub("", source.read_text(encoding="utf-8"))
        model = agents.get(source.stem)
        if model and text.startswith("---\n"):
            text = f"---\nmodel: {model}\n" + text[4:]
        (agent_dir / "agents" / source.name).write_text(text, encoding="utf-8")
    return agent_dir


def pi_environment(model: str, run_id: str = "", agents: dict[str, str] | None = None) -> dict[str, str]:
    """The environment of pi: the path, the folders of pi, and only the keys of the model providers."""
    agents = agents or {}
    keys = provider_keys([model, *agents.values()])
    home = data_dir() / "pi-agent" / "home"
    home.mkdir(parents=True, exist_ok=True)
    agent_dir = write_agent_dir(run_id or "default", agents)
    node = shutil.which("node")
    node_dir = f"{Path(node).parent}:" if node else ""
    return {
        "PATH": f"{pi_root() / 'node_modules/.bin'}:{node_dir}/usr/local/bin:/usr/bin:/bin",
        "HOME": str(home),
        "PI_CODING_AGENT_DIR": str(agent_dir),
        "LANG": "C.UTF-8",
        **keys,
    }


def pi_arguments(flag: HarnessFlag, model: str, run_id: str, prompt: str) -> list[str]:
    args = [
        "-p",
        "--session-dir", str(data_dir() / "pi-sessions"),
        "--session-id", run_id,
        "--model", model,
        "--no-skills", "--skill", str(flag.skill_dir),
        "--no-extensions", "--no-mcp", "--no-prompt-templates",
        "--tools", ",".join(flag.tools),
    ]
    if "subagent" in flag.tools:
        args += ["-e", str(pi_root() / SUBAGENT_EXTENSION)]
    return args + [prompt]


def run_turn(flag: HarnessFlag, model: str, run_id: str, run_dir: Path, prompt: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        pi_command() + pi_arguments(flag, model, run_id, prompt),
        cwd=str(run_dir), env=pi_environment(model, run_id, agent_models(flag)), stdin=subprocess.DEVNULL, capture_output=True, text=True,
        timeout=TURN_SECONDS,
    )


# --- after a turn ---------------------------------------------------------------------------------

def final_files(run_dir: Path, since: float) -> list[Path]:
    final = run_dir / "final"
    if not final.is_dir():
        return []
    return sorted(p for p in final.rglob("*") if p.is_file() and p.stat().st_mtime >= since)


def free_name(folder: Path, name: str) -> Path:
    target = folder / name
    stem, suffix, n = target.stem, target.suffix, 2
    while target.exists():
        target = folder / f"{stem}-{n}{suffix}"
        n += 1
    return target


def deliver(files: list[Path], desktop: Path) -> list[str]:
    """Copy each finished document to the owner Desktop, never over a file of the owner."""
    out = []
    for path in files:
        target = free_name(desktop, path.name)
        shutil.copy2(path, target)
        out.append(str(target))
    out.sort(key=lambda p: (Path(p).suffix.lower() != ".md", p))
    return out


def _error(message: str, **extra: Any) -> str:
    out = {"ok": False, "error": message, **extra}
    if "run_id" in extra:
        out["next"] = NEXT_FAILED
    return json.dumps(out, ensure_ascii=False)


# --- the tool -------------------------------------------------------------------------------------

def run_skill(args: dict, **_: Any) -> str:
    request = str(args.get("request") or "").strip()
    run_id = str(args.get("run_id") or "").strip()
    if not request:
        return _error("request is empty")
    if owner_projects_on() and not in_task():
        return _error(OWNER_PROJECTS_REFUSAL)

    if run_id:
        record = load_records().get(run_id) if _RUN_ID.match(run_id) else None
        if not record:
            return _error(f"unknown run_id {run_id!r}; start a new skill run without run_id")
        skill = record["skill"]
        prompt = request
    else:
        skill = str(args.get("skill") or "").strip().split("/")[-1]
        record = None
        prompt = ""
        waiting = waiting_run(current_task(), skill)
        if waiting:
            return _error(TASK_RUN_WAITS.format(run_id=waiting), run_id=waiting)

    flag = skill_flag(skill)
    if not flag or not flag.skill_dir:
        return _error(f"skill {skill!r} has no harness flag; follow the skill yourself")
    model = resolve_model(flag)
    if not model:
        return _error("no model for the skill run: the skill names none and the box has no main model")

    if record is None:
        run_id = f"{skill}-{time.strftime('%Y%m%d-%H%M%S')}-{secrets.token_hex(2)}"
        run_dir = runs_root() / run_id
        (run_dir / "final").mkdir(parents=True, exist_ok=True)
        prompt = f"/skill:{skill} {request}\n\n{HANDOFF}"
        record = {"skill": skill, "run_dir": str(run_dir), "started": time.time(), "model": model,
                  "owner_stops": [], "turns": 0, "state": "new", "kanban_task": current_task()}
    run_dir = Path(record["run_dir"])
    run_dir.mkdir(parents=True, exist_ok=True)

    t0 = time.time()
    try:
        proc = run_turn(flag, model, run_id, run_dir, prompt)
    except ValueError as exc:
        return _error(str(exc), run_id=run_id)
    except subprocess.TimeoutExpired:
        save_record(run_id, record)
        return _error(f"the skill harness ran past {TURN_SECONDS} seconds and was stopped; "
                      "call run_skill with this run_id to continue", run_id=run_id)
    except OSError as exc:
        return _error(f"could not start the skill harness: {exc}", run_id=run_id)
    record["turns"] += 1
    reply = (proc.stdout or "").strip()
    if proc.returncode != 0 or not reply:
        save_record(run_id, record)
        logger.warning("joshu-skill-harness: pi exit %s for %s: %s", proc.returncode, run_id, (proc.stderr or "")[-800:])
        return _error("the skill harness failed; call run_skill with this run_id to continue", run_id=run_id,
                      detail=(proc.stderr or "")[-800:])

    done = final_files(run_dir, t0)
    missed: list[dict] = []
    if not done:
        record["state"] = "needs_owner"
        record["owner_stops"].append(read_session(session_file(run_id)).lines)
    else:
        missed = _run_checks(flag, run_id, record)
        if missed:
            extra = EXTRA_TURN.format(items="\n".join(f"- {m['fix'] or m['id']}" for m in missed))
            try:
                proc = run_turn(flag, model, run_id, run_dir, extra)
                record["turns"] += 1
                reply = (proc.stdout or "").strip() or reply
            except (subprocess.TimeoutExpired, OSError, ValueError) as exc:
                logger.warning("joshu-skill-harness: extra turn of %s failed: %s", run_id, exc)
            missed = _run_checks(flag, run_id, record)
            done = final_files(run_dir, t0)
        record["state"] = "done"

    log = read_session(session_file(run_id))
    documents = deliver(done, owner_desktop()) if done else []
    record["cost_usd"] = round(log.cost, 4)
    save_record(run_id, record)
    logger.info("joshu-skill-harness: run %s state=%s seconds=%d tool_calls=%d cost=%.4f documents=%s missed=%s",
                run_id, record["state"], time.time() - t0, len(log.calls), log.cost, documents,
                [m["id"] for m in missed])

    if record["state"] == "done":
        nxt = (NEXT_DONE_TASK if in_task() else NEXT_DONE) + (NEXT_MISSED.format(steps=", ".join(m["id"] for m in missed)) if missed else "")
    else:
        nxt = (NEXT_NEEDS_OWNER_TASK if in_task() else NEXT_NEEDS_OWNER_CHAT).format(run_id=run_id)
    return json.dumps({
        "ok": True, "run_id": run_id, "state": record["state"], "reply": reply, "documents": documents,
        "missed_steps": missed, "seconds": round(time.time() - t0), "cost_usd": record["cost_usd"], "next": nxt,
    }, ensure_ascii=False)


def _run_checks(flag: HarnessFlag, run_id: str, record: dict) -> list[dict]:
    if not flag.checks:
        return []
    log = read_session(session_file(run_id))
    missed = step_checks.missed_checks(
        flag.checks, log, skill_dir=flag.skill_dir, run_dir=Path(record["run_dir"]),
        started=float(record["started"]), owner_stops=list(record.get("owner_stops") or []))
    for item in missed:
        logger.info("joshu-skill-harness: run %s missed step %s: %s", run_id, item["id"], item["reason"])
    return missed


RUN_SKILL_SCHEMA = {
    "name": "run_skill",
    "description": (
        "Run a skill that has a harness flag (its skill_view says so) in the skill harness. Starts a skill "
        "run, or with run_id continues it with the answer of the owner. Waits until the skill harness stops: "
        "for the owner (state needs_owner, for example an outline to approve) or with the finished document "
        "(state done). A turn can take up to 30 minutes. Always follow the `next` field of the result."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "skill": {"type": "string", "description": "The skill name, for example technical-writing."},
            "request": {"type": "string", "description": (
                "New skill run: the request of the owner word for word, plus facts that the owner gave earlier. "
                "Continue: the answer of the owner word for word.")},
            "run_id": {"type": "string", "description": "Only to continue a skill run: the run_id of its last result."},
        },
        "required": ["request"],
    },
}
