"""Approval transport `joshu` and its hooks (change owner-prompt-store, design.md, decisions 2 to 4).

Hermes fires hook `pre_approval_request` on the agent thread just before it calls `present` on a
worker thread, with the same request id. So the hook opens the owner prompt in the Joshu API (it has
the session key and the chat of the request) and posts its text to a Slack or Telegram chat with
`ctx.post_message`, which works only on the agent thread. `present` then waits for the end of the
owner prompt. Hook `post_approval_response` cancels the owner prompt when Hermes stopped waiting.

The resolve token of each owner prompt stays in the memory of this process only: never in a file,
an environment variable, or a log (design.md, decision 3). Hook `pre_gateway_dispatch` sends a reply
in a Slack or Telegram chat to the Joshu API with the tokens of the owner prompts of that chat.

Every failure fails closed: with no owner prompt, `present` raises, and Hermes denies the step.
"""

from __future__ import annotations

import asyncio
import logging
import threading
import time
import urllib.parse

from . import joshu_api

logger = logging.getLogger(__name__)

TRANSPORT_NAME = "joshu"
SURFACE = f"transport:{TRANSPORT_NAME}"
CHAT_PLATFORMS = ("slack", "telegram")
WAIT_STEP_S = 25.0
# The Joshu API asks a model to describe the step before it opens the owner prompt.
OPEN_TIMEOUT_S = 20.0
DEFAULT_TIMEOUT_S = 300.0
# Tokens of a chat stay for late replies ("already ended") for this long after the owner prompt opened.
CHAT_TOKEN_TTL_S = 2 * 60 * 60

_lock = threading.Lock()
# request id of Hermes -> {"id", "token", "deny_now", "failed", "route"}
_pending: dict[str, dict] = {}
# (platform, chat id) -> [(token, added at)]
_chat_tokens: dict[tuple[str, str], list[tuple[str, float]]] = {}
_ctx = None


def bind_context(ctx) -> None:
    global _ctx
    _ctx = ctx


def _session_env(name: str) -> str:
    try:
        from gateway.session_context import get_session_env
        return str(get_session_env(name, "") or "")
    except Exception:
        return ""


def _approval_timeout() -> float:
    try:
        from tools.approval_context import _get_approval_timeout
        return float(_get_approval_timeout())
    except Exception:
        return DEFAULT_TIMEOUT_S


def _remember_chat_token(platform: str, chat_id: str, token: str) -> None:
    now = time.time()
    with _lock:
        for key in list(_chat_tokens):
            _chat_tokens[key] = [(t, at) for t, at in _chat_tokens[key] if now - at < CHAT_TOKEN_TTL_S]
            if not _chat_tokens[key]:
                del _chat_tokens[key]
        _chat_tokens.setdefault((platform, chat_id), []).append((token, now))


def chat_tokens(platform: str, chat_id: str) -> list[str]:
    now = time.time()
    with _lock:
        return [t for t, at in _chat_tokens.get((platform, chat_id), []) if now - at < CHAT_TOKEN_TTL_S]


def _cancel(entry: dict) -> None:
    try:
        joshu_api.request_json(
            "POST", f"/api/owner-prompts/{entry['id']}/cancel",
            {"reason": "producer_stopped"}, timeout=5.0,
            headers={"X-Owner-Prompt-Token": entry["token"]},
        )
    except Exception as error:
        logger.warning("joshu-owner-prompts: cancel of owner prompt %s failed: %s", entry.get("id"), error)


def pre_approval_request(command="", description="", session_key="", surface="", request_id="",
                         session_id="", **_kwargs) -> None:
    """Open the owner prompt of a Hermes approval prompt (agent thread)."""
    if surface != SURFACE or not request_id:
        return
    entry: dict = {"failed": True}
    with _lock:
        _pending[request_id] = entry
    platform = _session_env("HERMES_SESSION_PLATFORM")
    chat_id = _session_env("HERMES_SESSION_CHAT_ID")
    try:
        answer = joshu_api.request_json("POST", "/api/owner-prompts", {
            "kind": "hermes_approval",
            "session_key": session_key,
            "session_id": session_id or _session_env("HERMES_SESSION_ID"),
            "platform": platform,
            "chat_id": chat_id,
            "thread_id": _session_env("HERMES_SESSION_THREAD_ID"),
            "command": command,
            "description": description,
            "choices": ["once", "deny"],
            "timeout_seconds": _approval_timeout(),
        }, timeout=OPEN_TIMEOUT_S)
    except Exception as error:
        logger.warning("joshu-owner-prompts: open of the owner prompt failed: %s", error)
        return
    if answer.get("deny_now"):
        entry.update(failed=False, deny_now=True)
        return
    if not answer.get("ok") or not answer.get("id") or not answer.get("token"):
        logger.warning("joshu-owner-prompts: the Joshu API opened no owner prompt: %s", answer.get("error"))
        return
    entry.update(id=answer["id"], token=answer["token"], route=answer.get("route"), failed=False)
    if answer.get("route") != "chat":
        return
    posted = None
    try:
        posted = _ctx.post_message(str(answer.get("text") or "")) if _ctx is not None else None
    except Exception as error:
        logger.warning("joshu-owner-prompts: post of owner prompt %s failed: %s", answer["id"], error)
    # A slow post (`pending`) still lands later, so only a refused post counts as not delivered.
    if posted is None or not (getattr(posted, "ok", False) or getattr(posted, "pending", False)):
        logger.warning("joshu-owner-prompts: owner prompt %s did not reach the chat", answer["id"])
        entry["failed"] = True
        _cancel(entry)
        return
    if platform in CHAT_PLATFORMS and chat_id:
        _remember_chat_token(platform, chat_id, answer["token"])


def present(request):
    """Wait for the end of the owner prompt of `request` (transport worker thread)."""
    with _lock:
        entry = dict(_pending.get(request.request_id) or {})
    if not entry or entry.get("failed"):
        raise RuntimeError("no owner prompt for this approval request")
    if entry.get("deny_now"):
        return request.respond("deny")
    deadline = time.monotonic() + float(getattr(request, "timeout_seconds", DEFAULT_TIMEOUT_S))
    path = f"/api/owner-prompts/{entry['id']}/wait"
    headers = {"X-Owner-Prompt-Token": entry["token"]}
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return None
        step = min(WAIT_STEP_S, remaining)
        try:
            answer = joshu_api.request_json(
                "GET", f"{path}?{urllib.parse.urlencode({'max_ms': int(step * 1000)})}",
                timeout=step + 10.0, headers=headers,
            )
        except Exception as error:
            # The Joshu API may restart: wait a little and ask again until the deadline of Hermes.
            logger.warning("joshu-owner-prompts: wait for owner prompt %s failed: %s", entry["id"], error)
            time.sleep(min(2.0, max(0.0, deadline - time.monotonic())))
            continue
        state = answer.get("state")
        choice = answer.get("choice")
        if state == "approved" and choice in request.allowed_choices:
            return request.respond(choice)
        if state in ("approved", "denied"):
            return request.respond("deny")
        if state in ("expired", "cancelled"):
            # No choice: Hermes reports its own timeout, which says that the owner did not consent.
            # A denial would tell the companion that the owner said no.
            time.sleep(max(0.0, deadline - time.monotonic()) + 1.0)
            return None


def post_approval_response(request_id="", choice="", surface="", **_kwargs) -> None:
    """Forget the request, and cancel its owner prompt when Hermes stopped waiting first."""
    if surface != SURFACE:
        return
    with _lock:
        entry = _pending.pop(request_id, None)
    if entry and entry.get("id") and entry.get("token") and str(choice).startswith("transport_"):
        _cancel(entry)


def _authorized(gateway, source) -> bool:
    try:
        return gateway is not None and bool(gateway._is_user_authorized(source))
    except Exception:
        return False


async def pre_gateway_dispatch(event=None, gateway=None, **_kwargs):
    """A reply in a Slack or Telegram chat with owner prompts goes to the Joshu API first."""
    try:
        source = getattr(event, "source", None)
        platform = str(getattr(getattr(source, "platform", None), "value", "") or "")
        if platform not in CHAT_PLATFORMS:
            return None
        chat_id = str(getattr(source, "chat_id", "") or "")
        tokens = chat_tokens(platform, chat_id)
        text = str(getattr(event, "text", "") or "")
        if not tokens or not text.strip() or not _authorized(gateway, source):
            return None
        loop = asyncio.get_running_loop()
        answer = await loop.run_in_executor(None, lambda: joshu_api.request_json(
            "POST", "/api/owner-prompts/reply",
            {"channel": platform, "chat_id": chat_id, "thread_id": str(getattr(source, "thread_id", "") or ""),
             "text": text, "tokens": tokens},
            timeout=10.0,
        ))
        if not answer.get("handled"):
            return None
        reply = str(answer.get("reply_text") or "")
        if reply:
            adapter = gateway.adapters.get(source.platform)
            try:
                metadata = gateway._thread_metadata_for_source(source)
            except Exception:
                metadata = None
            await adapter.send(chat_id, reply, metadata=metadata)
        return {"action": "skip"}
    except Exception as error:
        logger.warning("joshu-owner-prompts: pre_gateway_dispatch failed open: %s", error)
        return None
