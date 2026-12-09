"""Calls from the plugin to the Joshu API on localhost (Bearer key of the Hermes gateway).

The same helper as in plugin joshu-owner-projects: a Hermes plugin cannot import another plugin.
The functions block. Callers on the event loop of the gateway run them in a worker thread.
"""

from __future__ import annotations

import json
import os
import urllib.request


def api_base() -> str:
    return os.environ.get("JOSHU_API_BASE_URL", "http://127.0.0.1:8788/joshu").rstrip("/")


def api_key() -> str:
    """The key that Joshu writes into the .env file of Hermes (HERMES_API_KEY)."""
    return (os.environ.get("HERMES_API_KEY") or os.environ.get("API_SERVER_KEY") or "").strip()


def request_json(method: str, path: str, payload: dict | None = None, timeout: float = 10.0,
                 headers: dict | None = None) -> dict:
    """Send one request to the Joshu API and return the JSON object of the answer.

    Raises on a network error, an HTTP error, or an answer that is not JSON.
    """
    all_headers = {"Accept": "application/json", **(headers or {})}
    key = api_key()
    if key:
        all_headers["Authorization"] = f"Bearer {key}"
    data = None
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        all_headers["Content-Type"] = "application/json"
    request = urllib.request.Request(f"{api_base()}{path}", data=data, headers=all_headers, method=method)
    with urllib.request.urlopen(request, timeout=timeout) as response:
        body = response.read().decode("utf-8")
    parsed = json.loads(body) if body.strip() else {}
    return parsed if isinstance(parsed, dict) else {}
