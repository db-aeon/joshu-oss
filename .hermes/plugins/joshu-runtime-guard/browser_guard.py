"""Browser guards of the shared browser and of the worker browsers (spec shared-browser,
changes hermes-v0234-upgrade and worker-browsers).

Hermes v0.23 replaced the ``browser_*`` tools with ``browser_exec``, which runs Python code
against the browser. Before each call of a browser tool, a ``pre_tool_call`` hook:

1. posts to ``/api/browser/ensure`` with the Hermes task id, the Hermes session id, and the
   Kanban task id. The route wakes the browser of the caller and answers with its session name:
   empty for a conversation with the owner (the shared browser), and the name of the worker
   browser for a worker and for a run of a Hermes cron job. When the browser cannot start, the
   call is refused with ``browser_unavailable``, and when each worker browser of the box is in
   use, with ``browser_busy``. After a stop, the first call is refused once with
   ``browser_restarted`` and the notice of Joshu, and the next call runs on the new browser.
   When the browser of a name was replaced, the hook drops what this process cached for it.
2. refuses the call while a browser handoff holds the browser of the caller for the owner.
3. asks the browser write gate of the action guard when it is on. A ``browser_exec`` script is
   code, so the guard cannot see whether it only reads a page: each call counts as a write.
4. returns the session name as ``modify`` for ``browser_exec`` on Browser Use Cloud, so the name
   replaces what the model wrote.

On Browser Use Cloud, Hermes gets the CDP address of a session from the browser provider
``joshu`` (browser_provider.py), which calls ``provider_session`` and ``provider_close`` here.
The hook ``on_session_end`` tells Joshu that a run ended, so Joshu stops the worker browser of a
run of a Hermes cron job.

The tool ``browser_vault`` fills a saved login into the page (spec saved-logins). Its actions
``fill`` and ``enter_code`` write into the page, so the hook does steps 1 and 2 for them: a fill
wakes the browser of the caller, and it is refused while a browser handoff holds that browser.
The hook does not ask the browser write gate for a fill: a fill only puts the saved login into
the fields, and the ``browser_exec`` call that sends the form already counts as a write. The
action ``save_login`` is refused, because only the owner saves a login. The action ``list``
touches no page and runs as it is.

A ``transform_tool_result`` hook replaces the upstream bot check advice, which suggests a
proxy setting, with the advice for the shared browser of the box. When the browser refused a file
path of the box, the hook adds a note that names the helper ``upload_file``.
"""

from __future__ import annotations

import json
import os
import sys
import threading
from typing import Any, Optional
from urllib.parse import quote

BROWSER_TOOLS = {"browser_exec", "browser_cdp", "browser_dialog"}

BROWSER_UNAVAILABLE = (
    "browser_unavailable: The shared browser could not start. This is a system problem, not a "
    "task problem: do not debug the box, read or change Hermes config, curl local services, or "
    "switch to another browser path. Retry this tool once; if it fails again, kanban_block with "
    "reason 'system: browser unavailable'."
)
BROWSER_BUSY = (
    "browser_busy: Each worker browser of this box is in use by another task. This is a limit "
    "of the box, not a task problem: do not debug the box and do not switch to another browser "
    "path. Wait 2 minutes and retry this tool. When it fails 3 times, kanban_block with reason "
    "'system: browser busy'."
)
VAULT_TOOL = "browser_vault"
# The actions of browser_vault that write into the page of the browser.
VAULT_PAGE_ACTIONS = {"fill", "enter_code"}
SAVE_LOGIN_REFUSED = (
    "save_login_refused: Only the owner saves a login. Do not try another way to save it, and "
    "never ask the owner to send a password. When the website needs a sign-in and browser_vault "
    "list has no login for it, call browser_handoff_request on the sign-in page. The page of the "
    "link offers to save the login after the owner signs in. The owner can also add a login in "
    "Logins in jWeb."
)
HANDOFF_LOCKED = (
    "browser_handoff_locked: The browser is locked for a browser handoff to the owner. "
    "Wait for browser_handoff_status=completed before you use the browser."
)


def _log(message: str) -> None:
    print(f"[joshu-runtime-guard] {message}", file=sys.stderr)


def _api_base() -> str:
    return os.getenv("JOSHU_CONNECTORS_API_BASE", "http://127.0.0.1:8788/joshu").strip().rstrip("/")


def _request(method: str, path: str, timeout: float, body: Optional[dict] = None):
    """(status, payload) of a Joshu API call, or None when the call failed."""
    try:
        import requests
    except Exception:  # pragma: no cover - requests ships with Hermes
        return None
    try:
        resp = requests.request(method, f"{_api_base()}{path}", json=body, timeout=timeout)
    except Exception as exc:
        _log(f"{method} {path} failed: {exc}")
        return None
    try:
        payload = resp.json() if resp.content else {}
    except ValueError:
        payload = {}
    return resp.status_code, payload if isinstance(payload, dict) else {}


# Hermes builds this key for a browser_exec call with a session name.
NAMED_KEY_PREFIX = "bu-named-"
# No process listens on this address. The provider returns it when it has no address of a
# browser, so the call fails with a connection error. The provider must not raise: Hermes
# starts a browser inside the stack container when a provider raises.
DEAD_CDP_URL = "http://127.0.0.1:9"
MAX_TRACKED = 256

_lock = threading.RLock()
# Browser name ("" is the shared browser) -> generation of the browser that this process saw.
_generations: dict[str, str] = {}
# Hermes task id -> name of the worker browser that the task used in this process.
_task_browsers: dict[str, str] = {}
# True after the provider returned DEAD_CDP_URL: the next hook call drops the cached sessions.
_stale = False
# While above zero, provider_close does not tell Joshu: the hook drops only what Hermes cached.
_keep_browsers = 0


def _remember(table: dict[str, str], key: str, value: str) -> None:
    table.pop(key, None)
    table[key] = value
    while len(table) > MAX_TRACKED:
        table.pop(next(iter(table)))


def _drop_cached_sessions() -> None:
    """Drop each browser session that Hermes cached in this process, and stop its browser
    harness processes. The browsers keep running: the next call of each task reads the address
    of its browser again."""
    global _keep_browsers
    with _lock:
        _keep_browsers += 1
    try:
        from tools.browser_session_lifecycle import cleanup_all_browsers

        cleanup_all_browsers()
    except Exception as exc:
        _log(f"dropping cached browser sessions failed: {exc}")
    finally:
        with _lock:
            _keep_browsers -= 1


def _drop_run_session(name: str) -> None:
    """Drop the Hermes session and the browser harness process of one worker browser that Joshu
    stopped. Hermes does not stop the browser harness process of a session by itself, so without
    this step each run of a Hermes cron job leaves one process in the Hermes gateway."""
    global _keep_browsers
    with _lock:
        _keep_browsers += 1
        _generations.pop(name, None)
    try:
        from tools.browser_session_lifecycle import cleanup_single_session

        cleanup_single_session(f"{NAMED_KEY_PREFIX}{name}")
    except Exception as exc:
        _log(f"dropping the browser session of {name} failed: {exc}")
    finally:
        with _lock:
            _keep_browsers -= 1
    try:
        # Hermes has no public call that stops one browser harness process. These two names are
        # private in tools.browser_use_cli of Hermes v0.23.5 (docs/hermes-customizations.md).
        from tools import browser_use_cli as cli

        with cli._driven_daemons_lock:
            daemons = [key for key in cli._driven_daemons if key and key[-1] == name]
            for key in daemons:
                cli._driven_daemons.pop(key, None)
        cli._reload_daemons(daemons)
    except Exception as exc:
        _log(f"stopping the browser harness process of {name} failed: {exc}")


def _caller(task_id: Any, session_id: Any) -> dict:
    return {
        "hermesTaskId": str(task_id or ""),
        "hermesSessionId": str(session_id or ""),
        "kanbanTaskId": os.getenv("HERMES_KANBAN_TASK", "").strip(),
        "kanbanBoard": os.getenv("HERMES_KANBAN_BOARD", "").strip(),
    }


def ensure_browser(task_id: Any = "", session_id: Any = "") -> tuple[Optional[str], Optional[str]]:
    """Wake the browser of the caller. Returns (block message or None, session name or None).
    The session name is None when Joshu does not set one: the shared browser is local Chromium,
    or the route gave no answer."""
    global _stale
    result = _request("POST", "/api/browser/ensure", timeout=60, body=_caller(task_id, session_id))
    if result is None:
        # On Browser Use Cloud the call must not run without the answer of Joshu: the provider
        # would have no browser that Joshu made ready for this caller.
        cloud = os.environ.get("JOSHU_SHARED_BROWSER_BACKEND", "").strip() == "cloud"
        return (BROWSER_UNAVAILABLE if cloud else None), None
    status, payload = result
    if status == 404:
        return None, None
    backend = str(payload.get("backend") or "").strip()
    if backend:
        os.environ["JOSHU_SHARED_BROWSER_BACKEND"] = backend
    error = str(payload.get("error") or "").strip()
    if error == "browser_busy":
        return BROWSER_BUSY, None
    if error == "browser_unavailable":
        return BROWSER_UNAVAILABLE, None
    if status >= 400:
        _log(f"browser ensure HTTP {status}")
        return (BROWSER_UNAVAILABLE if backend == "cloud" else None), None
    name = str(payload.get("session") or "").strip() if backend == "cloud" else None
    browser = name or ""
    generation = str(payload.get("generation") or "").strip()
    with _lock:
        previous = _generations.get(browser, "")
        if generation:
            _remember(_generations, browser, generation)
        replaced = bool(generation and previous and generation != previous) or _stale
        _stale = False
        if name and task_id:
            _remember(_task_browsers, str(task_id), name)
    if replaced:
        _drop_cached_sessions()
    restarted = payload.get("restarted")
    if isinstance(restarted, dict) and restarted.get("message"):
        return f"browser_restarted: {restarted.get('message')}", name
    return None, name


def handoff_locked(browser: Optional[str] = None) -> Optional[str]:
    path = "/api/browser-handoff/lock" + (f"?browser={quote(browser, safe='')}" if browser else "")
    result = _request("GET", path, timeout=10)
    if result is None:
        return None
    status, payload = result
    if status >= 400 or not payload.get("locked"):
        return None
    page = payload.get("pageUrl")
    return HANDOFF_LOCKED + (f" Page: {page}" if page else "")


def _browser_of_key(key: str) -> Optional[str]:
    """The browser of a Hermes session key: the name of a worker browser, "" for the shared
    browser, or None for a key that must not get a browser. Hermes can add ``@<profile>`` to a
    key."""
    base = key.split("@", 1)[0]
    if base.startswith(NAMED_KEY_PREFIX):
        return base[len(NAMED_KEY_PREFIX):]
    # A worker and a run of a Hermes cron job always get a session name from the hook. A key of
    # one of them without a name means that the hook did not run, and the shared browser is not
    # theirs.
    if base.startswith("cron:") or os.getenv("HERMES_KANBAN_TASK", "").strip():
        return None
    return ""


def provider_session(key: str) -> dict:
    """``create_session`` of the browser provider: the CDP address of the browser of a key. The
    hook made the browser ready before Hermes asks, so this function only reads the address."""
    global _stale
    browser = _browser_of_key(str(key or ""))
    cdp_url = ""
    if browser is not None:
        path = "/api/browser/address" + (f"?name={quote(browser, safe='')}" if browser else "")
        result = _request("GET", path, timeout=10)
        if result is not None and result[0] == 200:
            cdp_url = str(result[1].get("cdpUrl") or "").strip()
    if not cdp_url:
        _log(f"no browser address for session key {str(key)[:80]}")
        with _lock:
            _stale = True
        return {"session_name": "joshu_none", "bb_session_id": None, "cdp_url": DEAD_CDP_URL,
                "features": {"joshu": True}}
    # Hermes gives bb_session_id to close_session. The shared browser has none: its idle stop
    # is the work of the Joshu server.
    return {"session_name": f"joshu_{browser or 'shared'}", "bb_session_id": browser or None,
            "cdp_url": cdp_url, "features": {"joshu": True}}


def provider_close(session_id: Any, timeout: float = 10) -> bool:
    """``close_session`` of the browser provider: Hermes closed the session of a worker browser.
    Joshu stops the browser, unless a browser handoff of that browser is pending."""
    name = str(session_id or "").strip()
    if not name:
        return True
    with _lock:
        if _keep_browsers > 0:
            return True
    result = _request("POST", "/api/browser/close", timeout=timeout, body={"name": name})
    return result is not None and result[0] < 400


def on_session_end(task_id: Any = "", session_id: Any = "", **_kwargs) -> None:
    """A run of Hermes ended. Joshu stops the worker browser of a run of a Hermes cron job. A
    Kanban worker keeps its browser, because the state of the Kanban task decides."""
    task = str(task_id or "")
    with _lock:
        name = _task_browsers.get(task)
    if not name:
        return
    result = _request("POST", "/api/browser/run-ended", timeout=20, body=_caller(task, session_id))
    if result is None or result[0] >= 400 or not result[1].get("stopped"):
        return
    with _lock:
        _task_browsers.pop(task, None)
    _drop_run_session(name)


def _write_gate_on() -> bool:
    return os.getenv("JOSHU_ACTION_GUARD_BROWSER_GATE", "").strip().lower() in {"1", "true", "yes", "on"}


def write_gate(tool_name: str, args: dict) -> Optional[str]:
    if not _write_gate_on():
        return None
    result = _request("POST", "/api/action-guard/browser", timeout=60 * 30,
                      body={"kind": tool_name, "args": args})
    if result is None:
        return None
    status, payload = result
    if status >= 400 or payload.get("allowed") is True:
        return None
    stub = payload.get("stub")
    if isinstance(stub, dict):
        return str(stub.get("message") or stub.get("error") or "The owner did not allow this browser action.")
    return "The owner did not allow this browser action."


def vault_pre_tool_call(call_args: dict, task_id: Any, session_id: Any):
    """The guard of ``browser_vault`` (spec saved-logins, requirements "A login fill follows the
    rules of the shared browser" and "Only the owner changes the saved logins")."""
    action = str(call_args.get("action") or "").strip().lower()
    if action == "save_login":
        _log("blocked browser_vault save_login: only the owner saves a login")
        return {"action": "block", "message": SAVE_LOGIN_REFUSED}
    if action not in VAULT_PAGE_ACTIONS:
        return None
    message, name = ensure_browser(task_id, session_id)
    message = message or handoff_locked(name)
    if message:
        _log(f"blocked browser_vault {action}: {message[:80]}")
        return {"action": "block", "message": message}
    return None


def pre_tool_call(tool_name: str = "", args=None, task_id: Any = "", session_id: Any = "", **_kwargs):
    if tool_name == VAULT_TOOL:
        return vault_pre_tool_call(args if isinstance(args, dict) else {}, task_id, session_id)
    if tool_name not in BROWSER_TOOLS:
        return None
    call_args = args if isinstance(args, dict) else {}
    message, name = ensure_browser(task_id, session_id)
    message = message or handoff_locked(name) or write_gate(tool_name, call_args)
    if message:
        _log(f"blocked {tool_name}: {message[:80]}")
        return {"action": "block", "message": message}
    # Joshu sets the session name, so a name that the model wrote cannot move the call to the
    # browser of another task. Only browser_exec has the argument.
    if name is not None and tool_name == "browser_exec" and (call_args.get("session") or "") != name:
        return {"action": "modify", "args": {"session": name}}
    return None


def bot_check_advice(title: str = "") -> str:
    lead = f"Page title '{title}' looks like a bot check (a captcha or a 'checking your browser' page). "
    no_fetch = (
        "Do not decide that the site blocks the shared browser from a fetch with curl or another "
        "tool on the box, because the box has a different network address from the shared browser."
    )
    if os.environ.get("JOSHU_SHARED_BROWSER_BACKEND", "").strip() == "cloud":
        advice = (
            "The shared browser is a Browser Use Cloud session with a residential proxy and a "
            "captcha solver. Do not refresh the page, click the challenge, or open another browser. "
            "Wait about 10 seconds and look at the page again. When the bot check is still there "
            "after two checks, stage the page and call browser_handoff_request so the owner can clear it. "
        )
    else:
        advice = (
            "The shared browser on this box has no captcha solver. Do not refresh the page or click "
            "the challenge. Stage the page and call browser_handoff_request so the owner can clear it. "
        )
    return lead + advice + no_fetch


# What Browser Use Cloud answers to ``DOM.setFileInputFiles`` with a file path of the box.
FILE_PATH_REFUSED = "Files must exist in the downloads directory"
UPLOAD_NOTE = (
    "The browser runs on another computer and cannot read the files of the box. In browser_exec, "
    "call upload_file(target, path), which sends the bytes of the file through the page. target is "
    "a CSS selector, or the backendDOMNodeId of the file input when it is in a shadow root or a "
    "frame of the same site. Pick the file input whose accept attribute fits the file. Do not download the file in "
    "the browser and do not switch to another browser: the form and the login are in this one."
)


def transform_tool_result(tool_name: str = "", result: Any = None, **_kwargs):
    """Replace the upstream proxy and bot check warnings of a browser tool result, and add the upload note."""
    if tool_name not in BROWSER_TOOLS or not isinstance(result, str):
        return None
    if "warning" not in result and FILE_PATH_REFUSED not in result:
        return None
    try:
        data = json.loads(result)
    except ValueError:
        return None
    if not isinstance(data, dict):
        return None
    changed = data.pop("stealth_warning", None) is not None
    if "bot_detection_warning" in data:
        data["bot_detection_warning"] = bot_check_advice(str(data.get("title") or ""))
        changed = True
    if FILE_PATH_REFUSED in result:
        data["upload_note"] = UPLOAD_NOTE
        changed = True
    return json.dumps(data) if changed else None
