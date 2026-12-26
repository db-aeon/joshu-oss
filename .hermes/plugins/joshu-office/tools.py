"""office_read and office_suggest: the Joshu API asks the open Office window and returns its answer.

No tool here approves, denies, or undoes a suggestion, or changes whether the owner is asked. Only the
owner does this, in the Office window or the Safety app.
"""

from __future__ import annotations

import json
import os
import re
import urllib.error
import urllib.request

from .schemas import ALIGNS, HIGHLIGHTS, OFFICE_READ_SCHEMA, OFFICE_SUGGEST_SCHEMA

JOSHU_API_BASE = os.environ.get("JOSHU_API_BASE_URL", "http://127.0.0.1:8788/joshu").rstrip("/")
# The Joshu API waits at most 20 seconds for the window, 4 seconds for a window that reloads, and 15
# seconds for changes that the owner gets without being asked.
TIMEOUT_SECONDS = 45


def _call(tool: str, panel: object, args: dict) -> str:
    if not str(panel or "").strip():
        return json.dumps({"ok": False, "error": "panel is required: use gui.panel from the current GUI snapshot of the Office app"})
    req = urllib.request.Request(
        f"{JOSHU_API_BASE}/api/office/tool",
        data=json.dumps({"tool": tool, "panel": str(panel).strip(), "args": args}).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT_SECONDS) as resp:
            return resp.read().decode("utf-8")
    except urllib.error.HTTPError as err:
        return json.dumps({"ok": False, "error": f"the Joshu API answered {err.code}"})
    except (urllib.error.URLError, TimeoutError, OSError) as err:
        return json.dumps({"ok": False, "error": f"the Joshu API did not answer: {err}"})


def office_read(args: dict, **_kwargs) -> str:
    wanted = {k: args[k] for k in ("from", "sheet", "range", "formats", "copy") if args.get(k) not in (None, "")}
    return _call("read", args.get("panel"), wanted)


def _format(raw: dict) -> dict:
    """The format of a change in the form that the office bridge takes. Raises ValueError with the reason for the model."""
    out: dict = {}
    for key, value in raw.items():
        if value in (None, ""):
            continue
        if key in ("style", "font", "number_format"):
            out[key] = str(value).strip()
        elif key == "size":
            try:
                out[key] = float(value)
            except (TypeError, ValueError):
                out[key] = 0.0
            if not 1 <= out[key] <= 400:
                raise ValueError("size must be a number of points from 1 to 400")
        elif key in ("bold", "italic", "underline"):
            if not isinstance(value, bool):
                raise ValueError(f"{key} must be true or false")
            out[key] = value
        elif key in ("color", "fill"):
            color = str(value).strip().lstrip("#").upper()
            if key == "fill" and color == "NONE":
                out[key] = "none"
            elif re.fullmatch(r"[0-9A-F]{6}", color):
                out[key] = f"#{color}"
            else:
                raise ValueError(f"{key} must be a hex color such as #C00000")
        elif key in ("align", "highlight"):
            allowed = ALIGNS if key == "align" else HIGHLIGHTS
            if value not in allowed:
                raise ValueError(f"{key} must be one of {', '.join(allowed)}")
            out[key] = value
        else:
            raise ValueError(f"format has no field {key}")
    return out


def office_suggest(args: dict, **_kwargs) -> str:
    changes = []
    for raw in args.get("changes") or []:
        if not isinstance(raw, dict) or not str(raw.get("place") or "").strip():
            return json.dumps({"ok": False, "error": "each change needs a place from office_read"})
        change = {"place": str(raw["place"]).strip(), "reason": str(raw.get("reason") or "")}
        if raw.get("old") is not None:
            change["old"] = str(raw["old"])
        if isinstance(raw.get("format"), dict):
            try:
                change["format"] = _format(raw["format"])
            except ValueError as err:
                return json.dumps({"ok": False, "error": f"{change['place']}: {err}"})
            if not change["format"]:
                del change["format"]
        if raw.get("new_rows"):
            change["new"] = raw["new_rows"]
        elif raw.get("new") is not None:
            change["new"] = str(raw["new"])
        changes.append(change)
    if not changes:
        return json.dumps({"ok": False, "error": "changes is empty"})
    return _call("suggest", args.get("panel"), {"changes": changes, "about_selection": args.get("about_selection") is True})


def register(ctx) -> None:
    for schema, handler in ((OFFICE_READ_SCHEMA, office_read), (OFFICE_SUGGEST_SCHEMA, office_suggest)):
        ctx.register_tool(name=schema["name"], toolset="joshu-office", schema=schema, handler=handler, emoji="📝")
