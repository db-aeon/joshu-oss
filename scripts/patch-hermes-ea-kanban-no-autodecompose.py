#!/usr/bin/env python3
"""Stop Hermes auto-decompose and the block loop triage from hijacking EA boards.

Root cause (fleet box, 2026-08-12):
  ingress unblocks meeting task → worker sends + kanban_block("awaiting reply")
  → Hermes block loop (same block kind twice) routes the task to triage
  → global auto_decompose fans out child tasks that also send mail

Joshu scheduling is one meeting card → one worker. auto_decompose is only for
project-<slug> boards (ea-project-kanban). EA boards must never fan out.

Patches (Hermes v0.23.4 and v0.23.5, change hermes-v0234-upgrade):
  1) gateway/kanban_watchers_dispatcher.py — auto_decompose_tick skips the EA
     boards and the team-<slug> boards (Multiplayer, change box-teams-standup).
  2) hermes_cli/kanban_db.py — _route_block: when the block loop limit is
     reached on an EA board, a project-<slug> board, or a team-<slug> board,
     the task stays blocked instead of going to triage. Each handoff unblocks a
     track and the worker blocks it again with the same block kind (the
     unblock-loop breaker, openspec/glossary.md). The kept-blocked route writes
     a "blocked" event, so recompute_ready does not move the task back to ready
     (Mina box, track t_a5afaa50, 2026-10-08).

Hermes v0.23 itself re-kinds a dependency block with no open parent task to
needs_input, which stays blocked (issue #141), so that part of the patch is gone.

Idempotent. Fails when a target is missing, so a Hermes update that moves the
code fails the image build. Marker: _joshu_ea_kanban_no_autodecompose_v2
"""
from __future__ import annotations

import os
import sys
from pathlib import Path

HERMES_DIR = Path(os.environ.get("HERMES_DIR", "/opt/hermes-agent")).resolve()
MARKER = "_joshu_ea_kanban_no_autodecompose_v2"
EA_BOARDS = (
    '("ea-scheduling", "ea-mail-ingress", "ea-sched-ingress", "ea-owner-reply", '
    '"ea-onboarding", "realtime-goals")'
)

DISPATCHER = HERMES_DIR / "gateway/kanban_watchers_dispatcher.py"
DISPATCHER_OLD = """            for slug in self._board_slugs():
                if attempted >= auto_decompose_per_tick:
                    break
"""
DISPATCHER_NEW = f"""            for slug in self._board_slugs():
                if attempted >= auto_decompose_per_tick:
                    break
                # Joshu ({MARKER}): never auto-decompose EA boards or team boards.
                # Meeting cards are single-worker; fan-out caused duplicate outreach.
                if slug in {EA_BOARDS} or str(slug).startswith("team-"):
                    continue
"""

KANBAN_DB = HERMES_DIR / "hermes_cli/kanban_db.py"
KANBAN_DB_OLD = """    if recurrences >= BLOCK_RECURRENCE_LIMIT:
        payload["limit"] = BLOCK_RECURRENCE_LIMIT
        return "triage", "block_loop_detected", set_sql, (kind, recurrences), payload
"""
KANBAN_DB_NEW = f"""    if recurrences >= BLOCK_RECURRENCE_LIMIT:
        payload["limit"] = BLOCK_RECURRENCE_LIMIT
        # Joshu ({MARKER}): EA boards unblock, work, and block again ("awaiting reply")
        # across ingress handoffs, and so do the tracks of project-<slug> boards and the
        # commitments of team-<slug> boards. Keep them blocked; the "blocked" event keeps
        # recompute_ready from moving the task back to ready.
        _board = str(get_current_board() or "")
        if _board in {EA_BOARDS} or _board.startswith(("project-", "team-")):
            payload["joshu_ea_keep_blocked"] = True
            return "blocked", "blocked", set_sql, (kind, recurrences), payload
        return "triage", "block_loop_detected", set_sql, (kind, recurrences), payload
"""


def _patch(path: Path, old: str, new: str, label: str) -> str:
    if not path.is_file():
        return f"missing {path}"
    text = path.read_text(encoding="utf-8")
    if MARKER in text:
        print(f"[hermes-ea-kanban-no-autodecompose] {label}: already applied")
        return ""
    if text.count(old) != 1:
        return f"{label}: target not found once in {path}"
    path.write_text(text.replace(old, new, 1), encoding="utf-8")
    print(f"[hermes-ea-kanban-no-autodecompose] {label}: patched")
    return ""


def main() -> int:
    # Check both targets before writing either one.
    for path, old in ((DISPATCHER, DISPATCHER_OLD), (KANBAN_DB, KANBAN_DB_OLD)):
        if not path.is_file():
            print(f"[hermes-ea-kanban-no-autodecompose] error: missing {path}", file=sys.stderr)
            return 1
        text = path.read_text(encoding="utf-8")
        if MARKER not in text and text.count(old) != 1:
            print(f"[hermes-ea-kanban-no-autodecompose] error: target not found once in {path}", file=sys.stderr)
            return 1
    for path, old, new, label in (
        (DISPATCHER, DISPATCHER_OLD, DISPATCHER_NEW, "dispatcher"),
        (KANBAN_DB, KANBAN_DB_OLD, KANBAN_DB_NEW, "kanban_db"),
    ):
        error = _patch(path, old, new, label)
        if error:
            print(f"[hermes-ea-kanban-no-autodecompose] error: {error}", file=sys.stderr)
            return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
