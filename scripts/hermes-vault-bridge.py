#!/usr/bin/env python3
"""
JSON bridge for Joshu -> the credential vault of Hermes (change saved-logins).

Reads one JSON object from standard input and writes one JSON object to standard output. The
login comes on standard input and never as an argument, so a password is not in a process list.

Actions:
  list    -> {"success": true, "logins": [{"id", "origin", "username"}]}
  add     -> {"logins": [{"origin", "username", "password"}]}
             {"success": true, "results": [{"ok", "id"?, "origin"?, "username"?, "replaced"?, "error"?}]}
  remove  -> {"id": "..."}  {"success": true, "removed": true|false}

Rules of the change (design decisions 2, 4, and 8):
  - Only items of kind "login" are listed, added, or removed. A payment card and an address of
    the vault are not touched.
  - No authenticator key goes to the vault: the payload of an add is the username and the
    password only.
  - No answer and no error text holds a password.
"""
from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path
from typing import Any, Dict, List

# Hermes checkout: HERMES_AGENT_ROOT, as the other bridges of Joshu.
_env_root = os.environ.get("HERMES_AGENT_ROOT", "").strip()
if _env_root:
    _candidate = Path(_env_root).resolve()
    if _candidate.is_dir() and str(_candidate) not in sys.path:
        sys.path.insert(0, str(_candidate))

# Hermes decides the kind of a username the same way in `browser_vault` action `save_login`.
_RE_PHONE = re.compile(r"(?:\(\s*)?\+?[\d\s().-]+")


def _identifier_type(identifier: str) -> str:
    if "@" in identifier:
        return "email"
    if _RE_PHONE.fullmatch(identifier) and sum(ch.isdigit() for ch in identifier) >= 7:
        return "phone"
    return "username"


def _respond(payload: Dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(payload))
    sys.stdout.flush()


def _safe_error(exc: BaseException, secrets: List[str]) -> str:
    """The text of an error with each password cut out. Hermes does not put the password into its
    vault errors, and this scrub keeps the rule when a later Hermes does."""
    text = str(exc)[:200]
    for secret in secrets:
        if secret and secret in text:
            text = text.replace(secret, "[REDACTED]")
    return text or exc.__class__.__name__


def _login_row(meta: Any) -> Dict[str, Any]:
    return {"id": meta.id, "origin": meta.origin or "", "username": meta.identifier or ""}


def _list(store: Any) -> Dict[str, Any]:
    logins = [_login_row(meta) for meta in store.list_items() if meta.kind == "login"]
    return {"success": True, "logins": logins}


def _add(store: Any, rows: Any) -> Dict[str, Any]:
    from agent.vault_store import normalize_origin

    if not isinstance(rows, list) or not rows:
        return {"success": False, "error": "logins_required"}
    results: List[Dict[str, Any]] = []
    for row in rows:
        row = row if isinstance(row, dict) else {}
        origin_in = str(row.get("origin") or "").strip()
        username = str(row.get("username") or "").strip()
        password = row.get("password")
        password = password if isinstance(password, str) else ""
        if not origin_in or not username or not password:
            results.append({"ok": False, "error": "origin_username_password_required"})
            continue
        try:
            origin = normalize_origin(origin_in)
            # The earlier logins of the same website and username. The new login is written
            # first, so a failed write keeps the earlier login.
            earlier = [
                meta.id
                for meta in store.list_items()
                if meta.kind == "login" and meta.origin == origin and (meta.identifier or "") == username
            ]
            label = origin.split("://", 1)[-1]
            meta = store.add_item(
                "login",
                label,
                {"identifier_type": _identifier_type(username), "identifier": username, "password": password},
                origin=origin,
            )
            for item_id in earlier:
                store.remove_item(item_id)
            results.append({"ok": True, **_login_row(meta), "replaced": bool(earlier)})
        except Exception as exc:  # noqa: BLE001 - each row reports its own error
            results.append({"ok": False, "error": _safe_error(exc, [password])})
    return {"success": True, "results": results}


def _remove(store: Any, item_id: Any) -> Dict[str, Any]:
    item_id = str(item_id or "").strip()
    if not item_id:
        return {"success": False, "error": "id_required"}
    meta = store.get_meta(item_id)
    if meta is None or meta.kind != "login":
        return {"success": True, "removed": False}
    return {"success": True, "removed": bool(store.remove_item(item_id))}


def main() -> None:
    try:
        request = json.loads(sys.stdin.read() or "{}")
    except json.JSONDecodeError:
        _respond({"success": False, "error": "invalid_json"})
        return
    if not isinstance(request, dict):
        _respond({"success": False, "error": "invalid_json"})
        return
    try:
        from agent.vault_store import get_vault_store
    except Exception as exc:  # noqa: BLE001 - an older Hermes has no vault
        _respond({"success": False, "error": "vault_unavailable", "detail": _safe_error(exc, [])})
        return

    action = str(request.get("action") or "")
    secrets = [
        str(row.get("password"))
        for row in (request.get("logins") if isinstance(request.get("logins"), list) else [])
        if isinstance(row, dict) and isinstance(row.get("password"), str)
    ]
    try:
        store = get_vault_store()
        if action == "list":
            _respond(_list(store))
        elif action == "add":
            _respond(_add(store, request.get("logins")))
        elif action == "remove":
            _respond(_remove(store, request.get("id")))
        else:
            _respond({"success": False, "error": "unknown_action"})
    except Exception as exc:  # noqa: BLE001 - the bridge answers in JSON, also on an error
        _respond({"success": False, "error": "vault_error", "detail": _safe_error(exc, secrets)})


if __name__ == "__main__":
    main()
