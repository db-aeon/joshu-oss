"""Tools browser_handoff_request, _status, _complete and _cancel. They call the localhost API of Joshu.

The plugin also keeps the start of the last owner turn of each Hermes session (hook pre_llm_call).
browser_handoff_complete sends it to Joshu, and Joshu marks a handoff done only when that turn
started after the handoff was made (change handoff-owner-sign, issue #389).
"""

from __future__ import annotations

import datetime
import json
import os
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

from .schemas import (
    BROWSER_HANDOFF_CANCEL_SCHEMA,
    BROWSER_HANDOFF_COMPLETE_SCHEMA,
    BROWSER_HANDOFF_REQUEST_SCHEMA,
    BROWSER_HANDOFF_STATUS_SCHEMA,
)

JOSHU_API_BASE = os.environ.get("JOSHU_API_BASE_URL", "http://127.0.0.1:8788/joshu").rstrip("/")


def _post_json(path: str, body: dict) -> tuple[int, dict]:
    payload = json.dumps(body).encode("utf-8")
    req = urllib.request.Request(
        f"{JOSHU_API_BASE}{path}",
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            raw = resp.read().decode("utf-8")
            return resp.status, json.loads(raw) if raw else {}
    except urllib.error.HTTPError as err:
        detail = err.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(detail) if detail else {}
        except json.JSONDecodeError:
            parsed = {"error": detail or f"HTTP {err.code}"}
        return err.code, parsed


def _get_json(path: str) -> tuple[int, dict]:
    req = urllib.request.Request(f"{JOSHU_API_BASE}{path}", method="GET")
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            raw = resp.read().decode("utf-8")
            return resp.status, json.loads(raw) if raw else {}
    except urllib.error.HTTPError as err:
        detail = err.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(detail) if detail else {}
        except json.JSONDecodeError:
            parsed = {"error": detail or f"HTTP {err.code}"}
        return err.code, parsed


# Platforms whose turns never start with a message of the owner.
_NOT_OWNER_PLATFORMS = frozenset({"cron", "kanban"})
# Start (epoch seconds) of the last owner turn of each Hermes session id. Kept small: one gateway
# process has few live sessions, and an old entry only matters for an old handoff.
_OWNER_TURNS: dict[str, float] = {}
_OWNER_TURNS_MAX = 256
_OWNER_TURNS_LOCK = threading.Lock()


def _is_owner_turn(platform: str, user_message, parent_session_id: str) -> bool:
    """True when a message of the owner started this turn.

    A Kanban worker (HERMES_KANBAN_TASK), a subagent (parent session), and a cron job run without
    a new message of the owner, so a turn of theirs is no sign that the owner finished a handoff.
    """
    if os.environ.get("HERMES_KANBAN_TASK", "").strip():
        return False
    if str(parent_session_id or "").strip():
        return False
    if str(platform or "").strip().lower() in _NOT_OWNER_PLATFORMS:
        return False
    return bool(user_message)


def pre_llm_call(session_id: str = "", platform: str = "", user_message=None, parent_session_id: str = "",
                 **_kwargs):
    """Hermes calls this hook once at the start of each turn. Keep the start of an owner turn."""
    key = str(session_id or "").strip()
    if not key:
        return None
    with _OWNER_TURNS_LOCK:
        if _is_owner_turn(platform, user_message, parent_session_id):
            _OWNER_TURNS[key] = time.time()
            while len(_OWNER_TURNS) > _OWNER_TURNS_MAX:
                _OWNER_TURNS.pop(next(iter(_OWNER_TURNS)))
        else:
            _OWNER_TURNS.pop(key, None)
    return None


def _owner_turn_at(kwargs: dict) -> str:
    """ISO time of the start of the current owner turn of the calling session, or ""."""
    key = str(kwargs.get("session_id") or "").strip()
    if not key:
        return ""
    with _OWNER_TURNS_LOCK:
        started = _OWNER_TURNS.get(key)
    if started is None:
        return ""
    return datetime.datetime.fromtimestamp(started, datetime.timezone.utc).isoformat().replace("+00:00", "Z")


def _hermes_session_key(kwargs: dict) -> str:
    for key in ("gateway_session_key", "session_id", "session_key"):
        value = kwargs.get(key)
        if value:
            return str(value).strip()
    return ""


def browser_handoff_request(args: dict, **kwargs) -> str:
    instructions = str(args.get("instructions") or "").strip()
    if not instructions:
        return json.dumps({"ok": False, "error": "instructions is required"})
    body: dict = {"instructions": instructions}
    # A Kanban worker has its task id in the environment. The SMS continuation reads
    # the request from that task after the owner finishes the handoff.
    kanban_task_id = str(
        args.get("kanban_task_id") or os.environ.get("HERMES_KANBAN_TASK") or ""
    ).strip()
    if kanban_task_id:
        body["kanbanTaskId"] = kanban_task_id
    session_key = _hermes_session_key(kwargs)
    if session_key:
        body["hermesSessionKey"] = session_key
    # Joshu finds the browser of the caller from these two values: the worker browser of a
    # worker or of a run of a Hermes cron job, and the shared browser for each other caller.
    # The model cannot set them, so a handoff cannot take the browser of another task.
    caller_kanban_task = os.environ.get("HERMES_KANBAN_TASK", "").strip()
    if caller_kanban_task:
        body["callerKanbanTaskId"] = caller_kanban_task
    hermes_task_id = str(kwargs.get("task_id") or "").strip()
    if hermes_task_id:
        body["hermesTaskId"] = hermes_task_id
    status, data = _post_json("/api/browser-handoff/request", body)
    if status >= 400:
        return json.dumps({"ok": False, **data})
    return json.dumps({"ok": True, **data})


def browser_handoff_status(args: dict, **kwargs) -> str:
    handoff_id = str(args.get("handoff_id") or "").strip()
    if not handoff_id:
        return json.dumps({"ok": False, "error": "handoff_id is required"})
    status, data = _get_json(f"/api/browser-handoff/status/{urllib.parse.quote(handoff_id, safe='')}")
    if status >= 400:
        return json.dumps({"ok": False, **data})
    return json.dumps({"ok": True, **data})


def browser_handoff_complete(args: dict, **kwargs) -> str:
    handoff_id = str(args.get("handoff_id") or "").strip()
    owner_message = str(args.get("owner_message") or "").strip()
    session_key = _hermes_session_key(kwargs)
    # Joshu refuses the call when this turn did not start with a message of the owner after the
    # handoff was made. The model cannot set this value.
    owner_turn_at = _owner_turn_at(kwargs)

    if not handoff_id:
        body: dict = {}
        if session_key:
            body["hermesSessionKey"] = session_key
        if owner_message:
            body["owner_message"] = owner_message
        if not body:
            return json.dumps({"ok": False, "error": "handoff_id or hermes session is required"})
        if owner_turn_at:
            body["ownerTurnAt"] = owner_turn_at
        status, data = _post_json("/api/browser-handoff/complete-pending-confirmed", body)
        if status >= 400:
            return json.dumps({"ok": False, **data})
        return json.dumps({"ok": True, **data})

    body = {"ownerTurnAt": owner_turn_at} if owner_turn_at else {}
    status, data = _post_json(
        f"/api/browser-handoff/{urllib.parse.quote(handoff_id, safe='')}/complete-confirmed",
        body,
    )
    if status >= 400:
        return json.dumps({"ok": False, **data})
    return json.dumps({"ok": True, **data})


def browser_handoff_cancel(args: dict, **kwargs) -> str:
    handoff_id = str(args.get("handoff_id") or "").strip()
    if not handoff_id:
        return json.dumps({"ok": False, "error": "handoff_id is required"})
    status, data = _post_json(f"/api/browser-handoff/{urllib.parse.quote(handoff_id, safe='')}/cancel", {})
    if status >= 400:
        return json.dumps({"ok": False, **data})
    return json.dumps({"ok": True, **data})


def register(ctx) -> None:
    ctx.register_tool(
        name="browser_handoff_request",
        toolset="joshu-browser-handoff",
        schema=BROWSER_HANDOFF_REQUEST_SCHEMA,
        handler=browser_handoff_request,
        emoji="📱",
    )
    ctx.register_tool(
        name="browser_handoff_status",
        toolset="joshu-browser-handoff",
        schema=BROWSER_HANDOFF_STATUS_SCHEMA,
        handler=browser_handoff_status,
        emoji="📱",
    )
    ctx.register_tool(
        name="browser_handoff_complete",
        toolset="joshu-browser-handoff",
        schema=BROWSER_HANDOFF_COMPLETE_SCHEMA,
        handler=browser_handoff_complete,
        emoji="✅",
    )
    ctx.register_tool(
        name="browser_handoff_cancel",
        toolset="joshu-browser-handoff",
        schema=BROWSER_HANDOFF_CANCEL_SCHEMA,
        handler=browser_handoff_cancel,
        emoji="↩️",
    )
    ctx.register_hook("pre_llm_call", pre_llm_call)
