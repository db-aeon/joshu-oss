"""Skill activation note (change technical-writing-box-skill, spec portable-skills).

When the owner calls a skill by name (``/technical-writing ...``), Hermes puts the skill into
the user message under the note "The user has invoked the ... skill, indicating they want you
to follow its instructions" (``agent/skill_commands.py``). When the companion picks the skill
itself, ``skill_view`` returns the same text as a tool result with no such note. Then the
companion reads a detailed request as the approval that the skill asks for, skips each stop of
the skill, and merges or skips its steps (local tests in 2026-12 with DeepSeek v4.1 flash).

Two hooks:
- ``transform_tool_result`` puts the note in front of the content of the first ``skill_view``
  call of a skill (no ``file_path``). When the skill links files (``linked_files``), the note
  names them, so that the companion reads each one at the step that names it. A linked file of
  the skill (``file_path``) gets a short reminder at its end instead: a long reference file
  pushed the note out of view, and the companion then forgot the stop (local test 2026-12-04).
- After the note, each other tool result of the same Hermes session ends with a one-line reminder
  (``TOOL_REMINDER``): in local tests, the companion decided to stop for the outline, then read
  references for about 15 tool calls and wrote the whole document, or dropped the last steps.
- ``pre_llm_call`` adds a short reminder to each later user message of the conversation, for each
  skill that got the note earlier in the conversation, so that after the stop (for example the
  approval of an outline) the companion keeps doing the remaining steps in order.

A cron job gets neither, because no one can answer it. The plugin has no tools and fails open.

A skill with a harness flag (``metadata.joshu.harness: pi``) gets nothing from this plugin, also
not on its linked files: plugin joshu-skill-harness runs that skill in pi, and the companion only
calls ``run_skill``. Hermes gives each ``transform_tool_result`` hook the same result and keeps the
first string, so a note from this plugin would hide the route note of joshu-skill-harness, and the
reminders would tell the companion to do the steps of the skill itself.
"""

from __future__ import annotations

import json
import logging
import os
import re
from collections import OrderedDict
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

NOTE_PREFIX = '[IMPORTANT: You loaded the "'
NOTE = (
    NOTE_PREFIX + '{name}" skill for this request, so follow its instructions as if the user had '
    "invoked it. Do every step of the skill in its order, with the tools that it names; do not merge, "
    "shorten, or skip a step because the request looks simple or to save time. Where the skill stops "
    "for the user's reply or approval, stop there and wait for the reply; a detailed request is not "
    "that reply.]\n\n"
)
FILES_NOTE = (
    "[The skill links these files: {files}. When a step names one of them, read it with "
    'skill_view(name="{name}", file_path=...) before you do that step; do not do the step from memory.]\n\n'
)
FILE_REMINDER = (
    '\n\n[End of {file}. You are doing the steps of the "{name}" skill. Go back to the skill and do its next '
    "step in order. Where the skill stops for the user's reply or approval, stop there and wait for the reply.]"
)
REMINDER = (
    '[Skill in progress: earlier in this conversation you loaded the "{name}" skill. If this message '
    "continues that work, go on from the step where you stopped and do each remaining step of the skill "
    "in its order, with the tools that it names; do not merge, shorten, or skip a step. Load the skill "
    "again with skill_view when its text is no longer in view.]"
)
TOOL_REMINDER = (
    "\n\n[Skill in progress: {skills}. If this tool call is part of that work, do the next step of the "
    "skill in its order, with the tools that it names. Where the skill stops for the user's reply or "
    "approval, stop there and wait. Before your final reply, check that you did each step of the skill "
    "up to its last one.]"
)
_MAX_SESSIONS = 512
# Skills that got the note, per Hermes session. In memory only: after a gateway restart,
# pre_llm_call fills it again from the conversation history.
_ACTIVE: "OrderedDict[str, list[str]]" = OrderedDict()
# Harness names that plugin joshu-skill-harness runs (its flag.HARNESSES).
HARNESSES = {"pi"}
_FRONT = re.compile(r"\A---\s*\n(.*?)\n---", re.S)
_KEY = re.compile(r"^(\s*)([A-Za-z_][A-Za-z0-9_-]*):\s*(.*?)\s*$")
_NOTE_NAME = re.compile(r'\[IMPORTANT: You loaded the \\?"([^"\\]+)\\?" skill')


def _is_cron_session() -> bool:
    try:
        from gateway.session_context import get_session_env
        value = get_session_env("HERMES_CRON_SESSION", "")
    except Exception:  # noqa: BLE001 - Hermes not importable (tests) or changed
        value = os.environ.get("HERMES_CRON_SESSION", "")
    return str(value or "").strip().lower() in {"1", "true", "yes", "on"}


def harness_of(text: str) -> str:
    """The value of `harness` in the block `joshu:` of the front matter of a SKILL.md text, or ""."""
    front = _FRONT.match(text or "")
    if not front:
        return ""
    indent = None
    for line in front.group(1).splitlines():
        m = _KEY.match(line)
        if not m:
            continue
        depth = len(m.group(1))
        if indent is None:
            if m.group(2) == "joshu" and not m.group(3):
                indent = depth
            continue
        if depth <= indent:
            break
        if m.group(2) == "harness":
            return m.group(3).split(" #", 1)[0].strip().strip("\"'").lower()
    return ""


def _box_skill_text(name: str) -> str:
    leaf = (name or "").strip().split("/")[-1]
    if not leaf or not re.fullmatch(r"[A-Za-z0-9._-]+", leaf):
        return ""
    home = Path(os.environ.get("HERMES_HOME") or Path.home() / ".hermes")
    for path in sorted((home / "skills").glob(f"**/{leaf}/SKILL.md")):
        try:
            return path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return ""
    return ""


def runs_in_skill_harness(name: str, content: str = "") -> bool:
    """Whether the skill has a harness flag, from `content` when it is the SKILL.md text, else from
    the box copy of the skill."""
    text = content if (content or "").startswith("---") else _box_skill_text(name)
    return harness_of(text) in HARNESSES


def _remember(session_id: Any, names: list[str]) -> None:
    key = str(session_id or "").strip()
    if not key or not names:
        return
    active = _ACTIVE.pop(key, [])
    for name in names:
        if name not in active:
            active.append(name)
    _ACTIVE[key] = active
    while len(_ACTIVE) > _MAX_SESSIONS:
        _ACTIVE.popitem(last=False)


def _skills_phrase(names: list[str]) -> str:
    quoted = [f'"{n}"' for n in names]
    if len(quoted) == 1:
        return f"you loaded the {quoted[0]} skill"
    return f"you loaded the {', '.join(quoted[:-1])} and {quoted[-1]} skills"


def transform_tool_result(tool_name: str = "", args: Any = None, result: Any = None, session_id: Any = "",
                          **_: Any) -> str | None:
    """Return the tool result with the note or a reminder, or None to keep the result."""
    if not isinstance(result, str) or _is_cron_session():
        return None
    if tool_name != "skill_view":
        names = _ACTIVE.get(str(session_id or "").strip())
        if not names or not result.strip():
            return None
        return result + TOOL_REMINDER.format(skills=_skills_phrase(names))
    args = args if isinstance(args, dict) else {}
    try:
        data = json.loads(result)
    except ValueError:
        return None
    if not isinstance(data, dict) or data.get("success") is False or data.get("error"):
        return None
    content = data.get("content")
    if not isinstance(content, str) or not content.strip() or content.startswith(NOTE_PREFIX):
        return None
    name = str(data.get("name") or args.get("name") or "").strip() or "requested"
    if runs_in_skill_harness(name, "" if args.get("file_path") else content):
        return None
    if args.get("file_path"):
        file = str(data.get("file") or args.get("file_path")).strip()
        if FILE_REMINDER.format(file=file, name=name) in content:
            return None
        data["content"] = content + FILE_REMINDER.format(file=file, name=name)
        return json.dumps(data, ensure_ascii=False)
    _remember(session_id, [name])
    note = NOTE.format(name=name)
    files = linked_file_paths(data.get("linked_files"))
    if files:
        note += FILES_NOTE.format(name=name, files=", ".join(files))
    data["content"] = note + content
    return json.dumps(data, ensure_ascii=False)


def linked_file_paths(linked: Any) -> list[str]:
    """Paths of the linked files of a skill_view result (a dict of lists, or a list)."""
    groups = linked.values() if isinstance(linked, dict) else [linked] if isinstance(linked, list) else []
    paths: list[str] = []
    for group in groups:
        for path in group if isinstance(group, list) else []:
            if isinstance(path, str) and path.strip() and path not in paths:
                paths.append(path.strip())
    return paths


def _text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return " ".join(str(p.get("text", "")) if isinstance(p, dict) else str(p) for p in content)
    return ""


def loaded_skill_names(history: Any) -> list[str]:
    """Names of the skills that got the activation note in a tool result of *history*, in order."""
    names: list[str] = []
    for message in history if isinstance(history, list) else []:
        if not isinstance(message, dict) or message.get("role") != "tool":
            continue
        for name in _NOTE_NAME.findall(_text(message.get("content"))):
            if name not in names:
                names.append(name)
    return names


def pre_llm_call(conversation_history: Any = None, is_first_turn: bool = False, session_id: Any = "",
                 **_: Any) -> dict | None:
    """Remind the companion of each skill that it loaded earlier in this conversation."""
    if is_first_turn or _is_cron_session():
        return None
    names = loaded_skill_names(conversation_history)
    if not names:
        return None
    _remember(session_id, names)
    return {"context": "\n".join(REMINDER.format(name=n) for n in names)}


def register(ctx) -> None:
    ctx.register_hook("transform_tool_result", transform_tool_result)
    ctx.register_hook("pre_llm_call", pre_llm_call)


__all__ = ["TOOL_REMINDER", "FILE_REMINDER", "FILES_NOTE", "NOTE", "REMINDER", "linked_file_paths", "loaded_skill_names", "pre_llm_call", "register", "transform_tool_result"]
