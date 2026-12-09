#!/usr/bin/env python3
"""Hermes cron jobs use the no-training routing of the box.

Joshu writes `provider_routing.data_collection: deny` into config.yaml, so OpenRouter
sends a request only to providers that do not train on it (spec model-provider-privacy).
At Hermes v0.23.4 and v0.23.5, the cron scheduler builds its agent with the other keys of
`provider_routing` (only, ignore, order, sort) but not `data_collection`. Each Hermes cron
job then reached OpenRouter without `data_collection: deny`. A capture of the request
bodies on the local stack on 2026-11-28 found it (change hermes-v0234-upgrade, task 3.3).
Before the upgrade, a Joshu patch added the routing to every request.

Hermes has no hook or setting that reaches this constructor, and `provider_routing.models`
needs one entry per model, so the patch passes the value of the config, as the gateway
does (gateway/session_execution.py).

The patch fails when its target is missing, so a Hermes update that moves the code fails
the image build.

Idempotent. Marker: joshu-cron-data-collection-v1
Target: $HERMES_DIR/cron/scheduler.py
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

MARKER = "joshu-cron-data-collection-v1"
HERMES_DIR = Path(os.environ.get("HERMES_DIR", "/opt/hermes-agent")).resolve()
TARGET = HERMES_DIR / "cron/scheduler.py"

OLD = """        provider_sort=pr.get("sort"),
        openrouter_min_coding_score="""
NEW = f"""        provider_sort=pr.get("sort"),
        provider_data_collection=pr.get("data_collection"),  # Joshu: no-training routing ({MARKER})
        openrouter_min_coding_score="""


def main() -> int:
    if not TARGET.is_file():
        print(f"[cron-data-collection] error: missing {TARGET}", file=sys.stderr)
        return 1

    text = TARGET.read_text(encoding="utf-8")
    if MARKER in text:
        print(f"[cron-data-collection] already applied ({TARGET})")
        return 0

    if text.count(OLD) != 1:
        print(f"[cron-data-collection] error: the cron agent constructor was not found once in {TARGET}", file=sys.stderr)
        return 1

    TARGET.write_text(text.replace(OLD, NEW, 1), encoding="utf-8")
    print(f"[cron-data-collection] patched {TARGET}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
