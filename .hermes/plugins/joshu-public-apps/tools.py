"""The eight tools of the public apps (change public-apps, design.md, D7).

Each tool calls a route of the Joshu API on localhost. No tool here sets a public app online:
`public_app_publish` opens an owner prompt, and only the answer of the owner puts the app online.
A tool never writes to stdout (.hermes/plugins/README.md).
"""

from __future__ import annotations

import json
import time
import urllib.parse

from . import joshu_api
from .schemas import (
    PUBLIC_APP_CREATE_SCHEMA,
    PUBLIC_APP_DELETE_SCHEMA,
    PUBLIC_APP_OFFLINE_SCHEMA,
    PUBLIC_APP_PREVIEW_LINK_SCHEMA,
    PUBLIC_APP_PUBLISH_SCHEMA,
    PUBLIC_APP_RENAME_SCHEMA,
    PUBLIC_APP_RESTART_SCHEMA,
    PUBLIC_APP_STATUS_SCHEMA,
)

TOOLSET = "joshu-public-apps"
# The restart route and the preview link route wait up to 30 seconds for the public app to answer.
RESTART_TIMEOUT_S = 60.0
# The Joshu API holds a publish request for 25 seconds, then the tool asks again.
WAIT_STEP_TIMEOUT_S = 40.0
# The owner has 5 minutes to answer. The tool stops a little later, so it reads the end of the owner prompt.
PUBLISH_WAIT_S = 5 * 60 + 20


def _name(args: dict) -> str:
    return str(args.get("name") or "").strip().lower()


def _path(name: str, tail: str = "") -> str:
    return f"/api/public-apps/{urllib.parse.quote(name, safe='')}{tail}"


def _answer(status: int, data: dict) -> str:
    if status >= 400 and "ok" not in data:
        data = {"ok": False, **data}
    if status >= 400 and not data.get("error"):
        data["error"] = f"The Joshu API answered {status}."
    return json.dumps(data)


def _need_name(args: dict) -> str | None:
    return None if _name(args) else json.dumps({"ok": False, "error": "name is required"})


def _session(kwargs: dict) -> tuple[str, str]:
    """The session key and the session id of the tool call. The Joshu API uses them to choose between a card in jChat and a text."""
    session_key = str(kwargs.get("gateway_session_key") or kwargs.get("session_key") or "").strip()
    session_id = str(kwargs.get("session_id") or "").strip()
    if not session_id:
        try:
            from gateway.session_context import get_session_env
            session_id = str(get_session_env("HERMES_SESSION_ID", "") or "").strip()
        except Exception:
            session_id = ""
    return session_key, session_id


def public_app_create(args: dict, **kwargs) -> str:
    missing = _need_name(args)
    if missing:
        return missing
    # The session id lets the desktop app Apps show the new public app next to the chat that made it.
    body = {"name": _name(args), "session_id": _session(kwargs)[1]}
    title = str(args.get("title") or "").strip()
    if title:
        body["title"] = title
    return _answer(*joshu_api.request("POST", "/api/public-apps", body, timeout=60.0))


def public_app_rename(args: dict, **_kwargs) -> str:
    missing = _need_name(args)
    if missing:
        return missing
    return _answer(*joshu_api.request("POST", _path(_name(args), "/title"), {"title": args.get("title")}))


def public_app_restart(args: dict, **_kwargs) -> str:
    missing = _need_name(args)
    if missing:
        return missing
    return _answer(*joshu_api.request("POST", _path(_name(args), "/restart"), {}, timeout=RESTART_TIMEOUT_S))


def public_app_preview_link(args: dict, **_kwargs) -> str:
    missing = _need_name(args)
    if missing:
        return missing
    return _answer(*joshu_api.request("POST", _path(_name(args), "/preview-link"), {}, timeout=RESTART_TIMEOUT_S))


def public_app_publish(args: dict, **kwargs) -> str:
    missing = _need_name(args)
    if missing:
        return missing
    name = _name(args)
    session_key, session_id = _session(kwargs)
    body = {"access": args.get("access"), "session_key": session_key, "session_id": session_id}
    deadline = time.monotonic() + PUBLISH_WAIT_S
    status, data = joshu_api.request("POST", _path(name, "/publish"), body, timeout=WAIT_STEP_TIMEOUT_S)
    while status == 200 and data.get("waiting_for_owner") and data.get("prompt_id") and time.monotonic() < deadline:
        prompt_id = urllib.parse.quote(str(data["prompt_id"]), safe="")
        status, data = joshu_api.request("GET", _path(name, f"/publish/{prompt_id}/wait"), timeout=WAIT_STEP_TIMEOUT_S)
    if status == 200 and data.get("waiting_for_owner"):
        data["note"] = (
            "The owner did not answer yet. The request stays open until its end time. "
            "Call public_app_publish again with the same arguments to keep waiting."
        )
    return _answer(status, data)


def public_app_status(args: dict, **_kwargs) -> str:
    name = _name(args)
    return _answer(*joshu_api.request("GET", _path(name) if name else "/api/public-apps"))


def public_app_offline(args: dict, **_kwargs) -> str:
    missing = _need_name(args)
    if missing:
        return missing
    return _answer(*joshu_api.request("POST", _path(_name(args), "/offline"), {}))


def public_app_delete(args: dict, **_kwargs) -> str:
    missing = _need_name(args)
    if missing:
        return missing
    return _answer(*joshu_api.request("DELETE", _path(_name(args)), timeout=60.0))


def register(ctx) -> None:
    for schema, handler, emoji in (
        (PUBLIC_APP_CREATE_SCHEMA, public_app_create, "🌐"),
        (PUBLIC_APP_RENAME_SCHEMA, public_app_rename, "✏️"),
        (PUBLIC_APP_RESTART_SCHEMA, public_app_restart, "🔄"),
        (PUBLIC_APP_PREVIEW_LINK_SCHEMA, public_app_preview_link, "🔗"),
        (PUBLIC_APP_PUBLISH_SCHEMA, public_app_publish, "🚀"),
        (PUBLIC_APP_STATUS_SCHEMA, public_app_status, "📋"),
        (PUBLIC_APP_OFFLINE_SCHEMA, public_app_offline, "⏸️"),
        (PUBLIC_APP_DELETE_SCHEMA, public_app_delete, "🗑️"),
    ):
        ctx.register_tool(name=schema["name"], toolset=TOOLSET, schema=schema, handler=handler, emoji=emoji)
