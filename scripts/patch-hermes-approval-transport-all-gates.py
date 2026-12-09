#!/usr/bin/env python3
"""Every Hermes approval prompt goes through the selected approval transport.

Hermes has three approval gates in tools/approval.py: one for terminal commands, one for
execute_code scripts, and one for other actions (`_ACTION_GATE`: protected file writes such as
`~/.bashrc`, computer_use, and the rules of plugins). The first two use the approval transport
that `security.approval.transport` selects. The third has `transport=False`, so it shows the
built-in prompts of Hermes on Slack and Telegram, and jChat drops them. Joshu selects its own
approval transport so that each Hermes approval prompt becomes one owner prompt (change
owner-prompt-store, design decision 10). Upstream Hermes main still has `transport=False` for
this gate on 2026-12-06.

Patch in tools/approval.py (Hermes v0.23.5):
  1) `_ACTION_GATE` gets `transport=True` and the denial text that Hermes returns when the
     owner denies the action through the approval transport.

When no approval transport is selected (`security.approval.transport: builtin`), Hermes uses the
built-in prompts as before, so the patch changes nothing there.

The patch checks the place before it writes, and fails when the place is missing, so a Hermes
update that moves the code fails the image build. Hermes after v0.23.5 moves the gate to
approval/gate.py; update the target with the pin.

Idempotent. Marker: joshu-approval-transport-all-gates-v1
Target: $HERMES_DIR/tools/approval.py
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

MARKER = "joshu-approval-transport-all-gates-v1"
HERMES_DIR = Path(os.environ.get("HERMES_DIR", "/opt/hermes-agent")).resolve()
TARGET = HERMES_DIR / "tools/approval.py"

OLD = """_ACTION_GATE = _GateSpec(
    noun="action", transport=False, user_approved=False, redact_cli=False, pending_keys=False,
    notify_failed="BLOCKED: Failed to send approval request to user. Do NOT retry.",
    gateway_refused="BLOCKED: Action {reason}.{reason_addendum}" + _STOP_ACTION
                    + "{timeout_addendum}",
    transport_denied="",
"""

NEW = f"""_ACTION_GATE = _GateSpec(
    # Joshu: the action gate uses the approval transport too ({MARKER})
    noun="action", transport=True, user_approved=False, redact_cli=False, pending_keys=False,
    notify_failed="BLOCKED: Failed to send approval request to user. Do NOT retry.",
    gateway_refused="BLOCKED: Action {{reason}}.{{reason_addendum}}" + _STOP_ACTION
                    + "{{timeout_addendum}}",
    transport_denied="BLOCKED: User denied this action through the selected approval transport." + _STOP_ACTION,
"""


def main() -> int:
    if not TARGET.is_file():
        print(f"[approval-transport-all-gates] error: missing {TARGET}", file=sys.stderr)
        return 1

    text = TARGET.read_text(encoding="utf-8")
    if MARKER in text:
        print(f"[approval-transport-all-gates] already applied ({TARGET})")
        return 0

    if text.count(OLD) != 1:
        print(
            f"[approval-transport-all-gates] error: _ACTION_GATE not found once in {TARGET}",
            file=sys.stderr,
        )
        return 1

    TARGET.write_text(text.replace(OLD, NEW, 1), encoding="utf-8")
    print(f"[approval-transport-all-gates] patched {TARGET}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
