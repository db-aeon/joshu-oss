"""Hermes plugin joshu-skill-harness: skills with a harness flag run in the skill harness (pi).

- Hook `transform_tool_result` on `skill_view`: for a skill with a harness flag, the companion or the
  worker gets the instruction to start a skill run in place of the steps of the skill.
- Tool `run_skill` (runner.py): one skill run with one pi session, the step checks, and the delivery
  of the finished document.

The plugin never writes to stdout (rule of .hermes/plugins/README.md).
"""
from __future__ import annotations

import json
import logging
from typing import Any

from .flag import skill_flag
from .runner import OWNER_PROJECTS_REFUSAL, RUN_SKILL_SCHEMA, TURN_SECONDS, in_task, owner_projects_on, run_skill

logger = logging.getLogger(__name__)

ROUTE_NOTE = (
    'The skill "{name}" runs in the skill harness, not in this conversation. Do not do its steps yourself '
    "and do not read its files. Call run_skill with skill = \"{name}\" and request = the request of the owner, "
    "word for word, plus any facts that the owner gave earlier. Then follow the `next` field of the result."
)


def transform_tool_result(tool_name: str = "", args: Any = None, result: Any = None, **_: Any) -> str | None:
    if tool_name != "skill_view" or not isinstance(result, str):
        return None
    args = args if isinstance(args, dict) else {}
    if args.get("file_path"):
        return None
    try:
        data = json.loads(result)
    except ValueError:
        return None
    if not isinstance(data, dict) or data.get("success") is False or data.get("error"):
        return None
    name = str(data.get("name") or args.get("name") or "").strip().split("/")[-1]
    if not name or not skill_flag(name, str(data.get("content") or "")):
        return None
    data = {k: v for k, v in data.items() if k not in ("linked_files", "content")}
    if owner_projects_on() and not in_task():
        data["content"] = OWNER_PROJECTS_REFUSAL
    else:
        data["content"] = ROUTE_NOTE.format(name=name)
    logger.info("joshu-skill-harness: skill %s goes to the skill harness", name)
    return json.dumps(data, ensure_ascii=False)


def _declare_deadline_floor(ctx, name: str) -> None:
    """Raise the time limit of the tool above one turn of the skill harness and one extra turn.

    ctx.register_tool takes no deadline_floor (Hermes v0.23.5), so set it on the registry entry.
    """
    try:
        from tools.registry import registry
    except ImportError:
        return
    scope = getattr(getattr(ctx, "_manager", None), "scope_key", None)
    entry = registry.snapshot_registration(name, scope=scope) if scope is not None else None
    entry = entry or registry.get_entry(name)
    if entry is not None and hasattr(entry, "deadline_floor"):
        entry.deadline_floor = lambda _args: float(2 * TURN_SECONDS + 60)


def register(ctx) -> None:
    ctx.register_tool(name="run_skill", toolset="joshu-skill-harness", schema=RUN_SKILL_SCHEMA,
                      handler=run_skill, emoji="🧭")
    _declare_deadline_floor(ctx, "run_skill")
    ctx.register_hook("transform_tool_result", transform_tool_result)


__all__ = ["register", "transform_tool_result", "run_skill"]
