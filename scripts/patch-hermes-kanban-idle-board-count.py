#!/usr/bin/env python3
"""The Kanban dispatcher does not count the workers of the other boards for a board with no task to spawn.

`kanban.max_in_progress` is a cap for the whole box, so the tick of one board counts the
running tasks of every other board (`count_running_tasks_other_boards`). The count opens
the Kanban database of every other board. At Hermes v0.23.5, `_tick_spawn_budget` makes
the count for each board on each tick, also when the board has no task to spawn. A box has
one board for each owner project, so one tick opens boards x (boards - 1) databases: 3,192
opens each minute with 57 boards. On a box with 57 boards on 2026-12-18, stack samples put
about 15 points of CPU of a gateway with no work in this count. Upstream issue
NousResearch/hermes-agent#150278 is open, and v1.0.7 has the same code.

The patch asks one question on the connection that the tick already has: does this board
have a task with status ready or review and no claim? These are the rows that the tick can
spawn from (`_lane_rows`). When the answer is no, the tick skips the count and gets a spawn
budget of 0. When the answer is yes, the tick counts as stock Hermes does.

The cap holds as before: the tick spawns a worker only after the full count. Budget 0 covers
a task that arrives between the question and the spawn loops: it waits for the next tick.
One difference to stock Hermes: when the cap is full and the memory of the box is under
pressure, the tick of a board with no task to spawn now writes the memory warning, as it
already does when the cap is not full.

Hermes has no hook or setting for the count, and `max_in_progress` cannot be turned off
without losing the cap. The patch fails when its target is missing, so a Hermes update that
moves the code fails the image build.

Idempotent. Marker: joshu-kanban-idle-board-count-v1
Target: $HERMES_DIR/hermes_cli/kanban_db_dispatch.py
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

MARKER = "joshu-kanban-idle-board-count-v1"
HERMES_DIR = Path(os.environ.get("HERMES_DIR", "/opt/hermes-agent")).resolve()
TARGET = HERMES_DIR / "hermes_cli/kanban_db_dispatch.py"

OLD_DEF = "def _tick_spawn_budget(\n"
NEW_DEF = f'''def _joshu_board_has_spawn_candidate(conn: sqlite3.Connection) -> bool:
    """Joshu ({MARKER}): does this board have a task that a tick can spawn?

    The rows of ``_lane_rows``: status ready or review, and no claim. On an error the
    answer is True, so the tick counts the other boards as stock Hermes does.
    """
    try:
        return conn.execute(
            "SELECT 1 FROM tasks WHERE status IN ('ready', 'review') "
            "AND claim_lock IS NULL LIMIT 1"
        ).fetchone() is not None
    except Exception:
        return True


def _tick_spawn_budget(
'''

OLD_COUNT = """    if max_in_progress is not None:
        total_running = running_count + count_running_tasks_other_boards(board)
"""
NEW_COUNT = f"""    if max_in_progress is not None and not _joshu_board_has_spawn_candidate(conn):
        # Joshu ({MARKER}): this board has no task to spawn, so the
        # tick does not open the database of every other board to count their workers.
        # Budget 0 keeps the host cap: a task that arrives after this check waits for the
        # next tick.
        spawn_budget = 0
    elif max_in_progress is not None:
        total_running = running_count + count_running_tasks_other_boards(board)
"""


def main() -> int:
    if not TARGET.is_file():
        print(f"[kanban-idle-board-count] error: missing {TARGET}", file=sys.stderr)
        return 1

    text = TARGET.read_text(encoding="utf-8")
    if MARKER in text:
        print(f"[kanban-idle-board-count] already applied ({TARGET})")
        return 0

    if text.count(OLD_DEF) != 1 or text.count(OLD_COUNT) != 1:
        print(
            f"[kanban-idle-board-count] error: _tick_spawn_budget or its count of the other boards was not found once in {TARGET}",
            file=sys.stderr,
        )
        return 1

    text = text.replace(OLD_COUNT, NEW_COUNT, 1).replace(OLD_DEF, NEW_DEF, 1)
    TARGET.write_text(text, encoding="utf-8")
    print(f"[kanban-idle-board-count] patched {TARGET}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
