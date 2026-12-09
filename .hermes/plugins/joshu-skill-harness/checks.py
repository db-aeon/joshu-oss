"""Step checks: tests of the session log of a skill run, not of what the skill harness says.

Kinds (see docs/technical-reference/skill-harness.md):
- read_full: the tool results after the anchor hold at least `min_share` of the lines of a file
  of the skill folder;
- file: the run folder has at least `count` files that match `pattern` and changed in the skill run;
- subagent: the session has a call of tool subagent in which `agent` ran and answered without an error;
- owner_stop: a turn ended with state needs_owner before the first tool call that names a file
  that matches `before`.

The anchor `after` is the first tool call of a writing tool that names a file that matches the
pattern. Without the anchor in the session, a check with `after` is missed.
"""
from __future__ import annotations

import fnmatch
import re
from pathlib import Path

from .session_log import SessionLog

WRITING_TOOLS = {"write", "edit", "bash"}
MIN_LINE_CHARS = 8
DEFAULT_MIN_SHARE = 0.9
_TOKEN = re.compile(r"[\w.\-/]+")


def _names_match(call_text: str, pattern: str) -> bool:
    return any(fnmatch.fnmatch(token.rsplit("/", 1)[-1], pattern) for token in _TOKEN.findall(call_text))


def first_write(log: SessionLog, pattern: str):
    """The first tool call of a writing tool that names a file that matches `pattern`, or None."""
    for call in log.calls:
        if call.name in WRITING_TOOLS and _names_match(call.mentions(), pattern):
            return call
    return None


def _significant_lines(text: str) -> set[str]:
    return {line.strip() for line in text.splitlines() if len(line.strip()) >= MIN_LINE_CHARS}


def read_share(log: SessionLog, file_text: str, after_index: int = -1) -> float:
    """The share of the lines of `file_text` that the tool results after call `after_index` hold."""
    wanted = _significant_lines(file_text)
    if not wanted:
        return 1.0
    seen = "\n".join(call.result for call in log.calls if call.index > after_index)
    found = sum(1 for line in wanted if line in seen)
    return found / len(wanted)


def _subagent_ran(log: SessionLog, agent: str) -> tuple[bool, str]:
    """Whether `agent` answered in a call of tool subagent, and the last error of the agent if not.
    A call that names the agent is not enough: the run of the agent can fail, for example when the
    provider refuses its model."""
    error = ""
    for call in log.calls:
        if call.name != "subagent":
            continue
        if agent in call.subagents:
            return True, ""
        for failed in call.failed_subagents:
            if failed.startswith(f"{agent}:"):
                error = failed.split(":", 1)[1].strip()
    return False, error


def _changed_files(run_dir: Path, pattern: str, since: float) -> list[Path]:
    out = []
    for path in run_dir.rglob("*"):
        if path.is_file() and path.stat().st_mtime >= since:
            rel = path.relative_to(run_dir).as_posix()
            if fnmatch.fnmatch(rel, pattern) or fnmatch.fnmatch(path.name, pattern):
                out.append(path)
    return out


def check_passes(check: dict, log: SessionLog, *, skill_dir: Path | None, run_dir: Path,
                 started: float, owner_stops: list[int]) -> tuple[bool, str]:
    """Whether one step check passes, with a short reason for the log.

    `owner_stops` holds the last line of the session file of each turn that ended with state
    needs_owner.
    """
    kind = check.get("kind")
    if kind == "read_full":
        if not skill_dir or not (skill_dir / str(check.get("file") or "")).is_file():
            return False, f"file {check.get('file')!r} is not in the skill folder"
        text = (skill_dir / str(check["file"])).read_text(encoding="utf-8", errors="replace")
        after = -1
        if check.get("after"):
            anchor = first_write(log, str(check["after"]))
            if anchor is None:
                return False, f"no file {check['after']!r} was written"
            after = anchor.index
        share = read_share(log, text, after)
        need = float(check.get("min_share") or DEFAULT_MIN_SHARE)
        return share >= need, f"read {share:.0%} of {check['file']} (needs {need:.0%})"
    if kind == "file":
        found = _changed_files(run_dir, str(check.get("pattern") or ""), started)
        need = int(check.get("count") or 1)
        return len(found) >= need, f"{len(found)} of {need} files match {check.get('pattern')!r}"
    if kind == "subagent":
        agent = str(check.get("agent") or "")
        ok, error = _subagent_ran(log, agent)
        if ok:
            return True, f"subagent {agent!r} ran"
        return False, f"subagent {agent!r} failed: {error}" if error else f"subagent {agent!r} did not run"
    if kind == "owner_stop":
        if not owner_stops:
            return False, "no turn stopped for the owner"
        first = first_write(log, str(check.get("before") or ""))
        if first is None:
            return True, "stopped for the owner"
        ok = min(owner_stops) < first.line
        return ok, "stopped for the owner first" if ok else f"wrote {check.get('before')!r} before the stop"
    return False, f"unknown kind {kind!r}"


def missed_checks(checks: list[dict], log: SessionLog, **kwargs) -> list[dict]:
    """The step checks that do not pass, each with `id`, `fix`, and `reason`."""
    missed = []
    for check in checks:
        ok, reason = check_passes(check, log, **kwargs)
        if not ok:
            missed.append({"id": check["id"], "fix": str(check.get("fix") or ""), "reason": reason})
    return missed
