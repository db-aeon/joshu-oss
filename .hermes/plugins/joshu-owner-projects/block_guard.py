"""Drop kind `dependency` from a `kanban_block` call on a card that has no open parent.

Hermes stores such a block as kind `needs_input`, which marks an owner question on a Joshu box,
and tells the worker that the block is sticky until a human unblocks it. The worker cannot undo the
block in the same run, and a worker that tries spends its run on it. A worker that passes
`dependency` with no open parent waits on another person, not on a task, so the hook removes the
kind and Hermes stores a block without a kind: the card stays blocked until a handoff unblocks it.
A goal-mode task is left alone, because Hermes refuses a block without a kind on it.
Spec: kanban-dependency-block, requirement "Dependency block without an open parent task stays
blocked".
"""

from __future__ import annotations

import logging
import os

logger = logging.getLogger(__name__)

BLOCK_TOOL = "kanban_block"


def waits_on_no_task(task_id: str, board: str | None) -> bool | None:
    """True when the card has no open parent and is not a goal-mode task.

    None when the Kanban modules of Hermes are missing or the card does not exist.
    """
    try:
        from hermes_cli import kanban_db as kb  # type: ignore
        from hermes_cli import kanban_db_connect as kbc  # type: ignore
    except Exception:
        return None
    with kbc.connect_closing(board=board) as conn:
        task = kb.get_task(conn, task_id)
        if task is None:
            return None
        if getattr(task, "goal_mode", False):
            return False
        return not kb.unsatisfied_parents(conn, task_id)


def pre_tool_call(tool_name: str = "", args=None, **_kwargs):
    if tool_name != BLOCK_TOOL or not isinstance(args, dict):
        return None
    if args.get("kind") != "dependency":
        return None
    task_id = str(args.get("task_id") or os.environ.get("HERMES_KANBAN_TASK") or "").strip()
    if not task_id:
        return None
    board = str(args.get("board") or "").strip() or None
    try:
        no_task = waits_on_no_task(task_id, board)
    except Exception as exc:  # fail open: Hermes still handles the call
        logger.warning("joshu-owner-projects: block guard could not read card %s: %s", task_id, exc)
        return None
    if not no_task:
        return None
    logger.warning("joshu-owner-projects: dependency block on %s has no open parent; blocking without a kind", task_id)
    return {"action": "modify", "args": {"kind": None}}
