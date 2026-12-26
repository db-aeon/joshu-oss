#!/usr/bin/env python3
"""Hermes sends the allowed quantizations of the box on every OpenRouter request.

Joshu writes `provider_routing.quantizations` into config.yaml, so OpenRouter sends a request
only to an endpoint whose quantization level is in the list, and no 4-bit endpoint gets it
(spec model-provider-privacy, change openrouter-exclude-4bit). Relace (fp4) and Wafer (mxfp4)
dropped the arguments of tool calls of deepseek/deepseek-v4.1-flash.

At Hermes v0.23.5, `_provider_preferences_for_agent` builds field `provider` of the request for
main turns, Hermes cron jobs, workers, and subagents. It sends only, ignore, order, sort,
require_parameters, and data_collection, and it does not read `quantizations`. Hermes has no
hook or setting that reaches it: `provider_routing.models.<id>` passes only the same keys. So
the patch adds `quantizations` of the config to those keys, so that a per-model entry can also
set it. When Hermes cannot read config.yaml, or the config has no list, the patch uses its own
copy of the list. The test compares the copy with JOSHU_OPENROUTER_QUANTIZATIONS of
src/joshuOpenRouterDefaults.ts.

Auxiliary tasks do not use this function: they send `auxiliary.<task>.extra_body.provider`,
which Joshu writes into config.yaml (syncJoshuOpenRouterDataPolicy).

The patch fails when its target is missing, so a Hermes update that moves the code fails
the image build.

Idempotent. Marker: joshu-openrouter-quantizations-v1
Target: $HERMES_DIR/agent/chat_completion_helpers.py
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

MARKER = "joshu-openrouter-quantizations-v1"
HERMES_DIR = Path(os.environ.get("HERMES_DIR", "/opt/hermes-agent")).resolve()
TARGET = HERMES_DIR / "agent/chat_completion_helpers.py"

# Same list as JOSHU_OPENROUTER_QUANTIZATIONS in src/joshuOpenRouterDefaults.ts.
QUANTIZATIONS = ["int8", "fp6", "fp8", "mxfp8", "fp16", "bf16", "fp32", "unknown"]

OLD = """    merged = {**flat, **{k: v for k, v in per_model.items() if k in flat}}
"""
NEW = f"""    # Joshu: allowed quantizations of provider_routing ({MARKER})
    _joshu_quantizations = None
    with contextlib.suppress(Exception):
        _joshu_quantizations = _pr.get("quantizations")
    flat["quantizations"] = (
        [str(q) for q in _joshu_quantizations if q]
        if isinstance(_joshu_quantizations, list) and _joshu_quantizations
        else {QUANTIZATIONS!r}
    )
{OLD}"""


def main() -> int:
    if not TARGET.is_file():
        print(f"[openrouter-quantizations] error: missing {TARGET}", file=sys.stderr)
        return 1

    text = TARGET.read_text(encoding="utf-8")
    if MARKER in text:
        print(f"[openrouter-quantizations] already applied ({TARGET})")
        return 0

    if text.count(OLD) != 1 or "def _provider_preferences_for_agent(" not in text:
        print(
            f"[openrouter-quantizations] error: the provider preferences of the agent were not found once in {TARGET}",
            file=sys.stderr,
        )
        return 1

    TARGET.write_text(text.replace(OLD, NEW, 1), encoding="utf-8")
    print(f"[openrouter-quantizations] patched {TARGET}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
