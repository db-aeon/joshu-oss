"""Calls from the plugin to the Joshu API on localhost (Bearer key of the Hermes gateway).

The same helper as in plugin joshu-owner-prompts: a Hermes plugin cannot import another plugin.
The routes of the public apps take only a direct localhost request with this key.
"""

from __future__ import annotations

import json
import os
import urllib.error
import urllib.request


def api_base() -> str:
    return os.environ.get("JOSHU_API_BASE_URL", "http://127.0.0.1:8788/joshu").rstrip("/")


def api_key() -> str:
    """The key that Joshu writes into the .env file of Hermes (HERMES_API_KEY)."""
    return (os.environ.get("HERMES_API_KEY") or os.environ.get("API_SERVER_KEY") or "").strip()


def request(method: str, path: str, payload: dict | None = None, timeout: float = 30.0) -> tuple[int, dict]:
    """Send one request to the Joshu API. Returns the HTTP status and the JSON object of the answer.

    Never raises: a network error returns status 599 with an `error` text for the companion.
    """
    headers = {"Accept": "application/json"}
    key = api_key()
    if key:
        headers["Authorization"] = f"Bearer {key}"
    data = None
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(f"{api_base()}{path}", data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as response:
            status, body = response.status, response.read().decode("utf-8")
    except urllib.error.HTTPError as error:
        status, body = error.code, error.read().decode("utf-8", errors="replace")
    except (urllib.error.URLError, TimeoutError, OSError) as error:
        return 599, {"ok": False, "error": f"The Joshu API did not answer: {error}"}
    try:
        parsed = json.loads(body) if body.strip() else {}
    except json.JSONDecodeError:
        parsed = {"ok": False, "error": body[:300] or f"The Joshu API answered {status}."}
    if not isinstance(parsed, dict):
        parsed = {"ok": False, "error": f"The Joshu API answered {status}."}
    return status, parsed
