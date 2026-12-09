#!/usr/bin/env python3
"""No permanent approvals in Hermes approval prompts on a box.

A Hermes approval prompt offers once, session, always, and deny. Always adds
the pattern key (for example `execute_code`) to `command_allowlist` in
config.yaml, and Hermes then runs each later command with that pattern key with
no question. On box finn, one tap of the owner on Always let the companion run
scripts with no question, and the companion changed its own runtime (issues #88
and #89, openspec change companion-runtime-guard, design decisions 1 and 2).

Patches in tools/approval.py (Hermes v0.23.4 and v0.23.5, change hermes-v0234-upgrade):
  1) _permanent_set returns an empty set each time. Every reader and writer of
     the permanent allowlist goes through it, so no command is permanently
     approved, old command_allowlist entries stop working, and "always" lasts
     only for the session (_persist_choice approves the session first).
  2) save_permanent_allowlist does nothing. Joshu manages config.yaml.
  3) The transport path and the gateway path of the prompt set allow_permanent
     to False, so Telegram, Slack, the text fallback, and the jChat events show
     no Always choice.

The patch checks every place before it writes, and fails when one is missing,
so a Hermes update that moves the code fails the image build.

Idempotent. Marker: joshu-approval-no-permanent-v2
Target: $HERMES_DIR/tools/approval.py
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

MARKER = "joshu-approval-no-permanent-v2"
HERMES_DIR = Path(os.environ.get("HERMES_DIR", "/opt/hermes-agent")).resolve()
TARGET = HERMES_DIR / "tools/approval.py"

REPLACEMENTS = [
    (
        "_permanent_set",
        """    _sync_permanent_from_disk(approved, key)
    return approved
""",
        f"""    return set()  # Joshu: no permanent approvals ({MARKER})
""",
    ),
    (
        "save_permanent_allowlist",
        """def save_permanent_allowlist(patterns: set):
""",
        f"""def save_permanent_allowlist(patterns: set):
    return  # Joshu: config.yaml is managed by Joshu ({MARKER})
""",
    ),
    (
        "allow_permanent (transport)",
        """    allow_permanent = not one_shot
""",
        f"""    allow_permanent = False  # Joshu: no Always choice ({MARKER})
""",
    ),
    (
        "allow_permanent (gateway)",
        """                "allow_permanent": not one_shot,
""",
        f"""                "allow_permanent": False,  # Joshu: no Always choice ({MARKER})
""",
    ),
]


def main() -> int:
    if not TARGET.is_file():
        print(f"[approval-no-permanent] error: missing {TARGET}", file=sys.stderr)
        return 1

    text = TARGET.read_text(encoding="utf-8")
    if MARKER in text:
        print(f"[approval-no-permanent] already applied ({TARGET})")
        return 0

    missing = [name for name, old, _ in REPLACEMENTS if text.count(old) != 1]
    if missing:
        print(
            f"[approval-no-permanent] error: code not found once in {TARGET}: {', '.join(missing)}",
            file=sys.stderr,
        )
        return 1

    for _, old, new in REPLACEMENTS:
        text = text.replace(old, new, 1)
    TARGET.write_text(text, encoding="utf-8")
    print(f"[approval-no-permanent] patched {TARGET}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
