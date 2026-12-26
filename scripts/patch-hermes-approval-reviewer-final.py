#!/usr/bin/env python3
"""A refusal of the command reviewer is final, and a denial does not blame the owner.

The command reviewer (`approvals.mode: smart`) answers APPROVE, DENY, or ESCALATE. When a person is
present, upstream Hermes asks the person also after a DENY, so the owner of a box gets a request
about exactly the commands that the command reviewer found dangerous. The owner cannot judge code
(change plain-approvals, design decision 2). Hermes has no setting for this rule.

Patch in tools/approval.py (Hermes v0.23.5):
  1) `_smart_gate` returns its refusal also when a person is present, when an approval transport is
     selected. Hermes already has the text of the refusal ("BLOCKED by smart approval").
  2) The `transport_denied` texts of the three gates say that the step was not approved. Joshu also
     denies a step without asking the owner, and the text of Hermes ("User denied this command")
     is then wrong.

When no approval transport is selected (`security.approval.transport: builtin`), the patch changes
nothing.

Runs after patch-hermes-approval-transport-all-gates.py, which makes the text of the third gate.
The patch checks each place before it writes, and fails when a place is missing, so a Hermes update
that moves the code fails the image build. Hermes after v0.23.5 moves the gate to approval/gate.py;
update the target with the pin.

Idempotent. Marker: joshu-approval-reviewer-final-v1
Target: $HERMES_DIR/tools/approval.py
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

MARKER = "joshu-approval-reviewer-final-v1"
HERMES_DIR = Path(os.environ.get("HERMES_DIR", "/opt/hermes-agent")).resolve()
TARGET = HERMES_DIR / "tools/approval.py"

GATE_OLD = """    _record_denial(session_key)
    if human_present:
        return None, True
"""
GATE_NEW = f"""    _record_denial(session_key)
    # Joshu: with a selected approval transport, the refusal is final ({MARKER})
    if human_present and approval_context._get_approval_transport_config()[0] == "builtin":
        return None, True
"""

NOT_APPROVED = (
    "was not approved. Either the user said no, or this computer refused it without asking the user. "
    "Do NOT say that the user refused it, unless the user told you so. Do NOT retry or attempt the same "
    "outcome through another route. Tell the user in plain words what you could not do, with no code and no command to run."
)

COMMAND_OLD = """    transport_denied=(
        "BLOCKED: User denied this command through the selected approval "
        "transport. The user has NOT consented to this action. Do NOT retry or "
        "attempt the same outcome through another route.{breaker}"
    ),
"""
COMMAND_NEW = f"""    transport_denied="BLOCKED: This command {NOT_APPROVED}{{breaker}}",
"""

CODE_OLD = """    transport_denied=(
        "BLOCKED: User denied execute_code through the selected approval transport. The user has NOT consented."
    ),
"""
CODE_NEW = f"""    transport_denied="BLOCKED: This script {NOT_APPROVED}",
"""

ACTION_OLD = """    transport_denied="BLOCKED: User denied this action through the selected approval transport." + _STOP_ACTION,
"""
ACTION_NEW = f"""    transport_denied="BLOCKED: This action {NOT_APPROVED}",
"""

EDITS = [
    ("_smart_gate", GATE_OLD, GATE_NEW),
    ("transport_denied of _COMMAND_GATE", COMMAND_OLD, COMMAND_NEW),
    ("transport_denied of _EXECUTE_CODE_GATE", CODE_OLD, CODE_NEW),
    ("transport_denied of _ACTION_GATE", ACTION_OLD, ACTION_NEW),
]


def main() -> int:
    if not TARGET.is_file():
        print(f"[approval-reviewer-final] error: missing {TARGET}", file=sys.stderr)
        return 1

    text = TARGET.read_text(encoding="utf-8")
    if MARKER in text:
        print(f"[approval-reviewer-final] already applied ({TARGET})")
        return 0

    for name, old, _new in EDITS:
        if text.count(old) != 1:
            print(f"[approval-reviewer-final] error: {name} not found once in {TARGET}", file=sys.stderr)
            return 1
    for _name, old, new in EDITS:
        text = text.replace(old, new, 1)

    TARGET.write_text(text, encoding="utf-8")
    print(f"[approval-reviewer-final] patched {TARGET}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
