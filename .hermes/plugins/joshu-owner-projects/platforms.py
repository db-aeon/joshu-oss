"""Platforms `joshu_sms`, `joshu_email`, and `joshu_inbox` of plugin joshu-owner-projects (change
owner-projects, design decisions 4, 5, and 8; change owner-email-companion-turn, design decisions 1
and 2).

`joshu_sms`: Joshu keeps the Twilio webhook. After the signature check and the safety replies, it
posts each owner text to the local listener of this platform (`POST /in`). The listener binds to
127.0.0.1 only and accepts a request only with the Bearer key of the gateway (HERMES_API_KEY).

`joshu_email`: Joshu posts each email of the owner to the companion alone to the same listener, with
`platform: "joshu_email"`. The chat id is the id of the email thread, so each email thread is its own
owner email chat. Joshu replies to the latest email of the owner in the thread.

`joshu_inbox`: one chat (`owner`). Kanban wakes the companion there when a task of the owner is done
or blocked. Nobody outside writes to it.

The `send` of each platform hands the reply to the owner outbox of Joshu, which chooses the route and
sends. Neither platform edits a sent message, so the gateway sends only the final text. Hermes
approval prompts do not come through `send`: the approval transport of plugin joshu-owner-prompts
asks the owner (change owner-prompt-store). The approval timeout notice of the gateway never reaches
the owner: `send` drops it.
"""

from __future__ import annotations

import asyncio
import datetime
import hmac
import json
import logging
import os
import re
import threading
import time
import uuid
from pathlib import Path

from gateway.config import Platform
from gateway.platforms.base import BasePlatformAdapter, SendResult
from gateway.platforms.event import MessageEvent, MessageType

from . import joshu_api

logger = logging.getLogger(__name__)

PLATFORM_SMS = "joshu_sms"
PLATFORM_EMAIL = "joshu_email"
PLATFORM_INBOX = "joshu_inbox"
# Every sender on both platforms is the owner: Joshu checks the sender before it posts a text, and
# the owner inbox has no outside sender. The config allows this one user id (extra.allow_from).
OWNER_USER = "owner"
DEFAULT_SMS_PORT = 8789
# A Kanban task id: "t_" and hex (hermes_cli/kanban_db.py makes 8 hex digits).
TASK_ID_RE = re.compile(r"\bt_[0-9a-f]{6,32}\b")
OUTBOX_PATH = "/api/owner-projects/outbox/platform-send"
# The start of the approval timeout notice of the gateway (gateway/platforms/base_exec_approval.py).
APPROVAL_TIMEOUT_NOTICE_PREFIX = "⌛ Approval timed out"
# A wake turn of the owner inbox writes its message within minutes.
INBOX_TASK_MAX_AGE_SECONDS = 3600
# The owner outbox may wait for the SMS receipt before it answers.
SEND_TIMEOUT_SECONDS = 60.0

# Live adapters by platform name, so the listener of joshu_sms can reach the owner inbox too.
_LIVE: dict[str, "_JoshuOwnerAdapter"] = {}
# Task id of the Kanban event that the current owner inbox turn answers, by session id.
_INBOX_TASKS: dict[str, str] = {}
_INBOX_LOCK = threading.Lock()


def sms_listener_port() -> int:
    raw = os.environ.get("JOSHU_OWNER_SMS_PLATFORM_PORT", "").strip()
    try:
        port = int(raw) if raw else DEFAULT_SMS_PORT
    except ValueError:
        return DEFAULT_SMS_PORT
    return port if 0 < port < 65536 else DEFAULT_SMS_PORT


def request_authorized(headers) -> bool:
    """True when the request carries `Authorization: Bearer <HERMES_API_KEY>`. No key, no access."""
    key = joshu_api.api_key()
    if not key:
        return False
    raw = ""
    try:
        raw = str(headers.get("Authorization") or headers.get("authorization") or "")
    except Exception:
        return False
    if not raw.startswith("Bearer "):
        return False
    return hmac.compare_digest(raw[len("Bearer "):].strip().encode("utf-8"), key.encode("utf-8"))


# ── task id of the owner inbox turn ─────────────────────────────────────────────────────────────


def _state_dir() -> Path:
    home = os.environ.get("HERMES_HOME", "").strip() or os.path.join(os.path.expanduser("~"), ".hermes")
    return Path(home) / "joshu-owner-projects"


def _inbox_task_file() -> Path:
    return _state_dir() / "inbox-task.json"


def remember_inbox_task(session_id: str, user_message: str) -> str | None:
    """Keep the Kanban task id of the wake event that this owner inbox turn answers.

    The `pre_llm_call` hook calls this. The hook can run in another process than the adapter, so
    the id also goes to a small file that `send` reads. The owner inbox has one chat and the gateway
    queues its turns, so the latest id belongs to the turn that sends next.
    """
    match = TASK_ID_RE.search(str(user_message or ""))
    if not match:
        return None
    task_id = match.group(0)
    with _INBOX_LOCK:
        _INBOX_TASKS[str(session_id or "")] = task_id
        try:
            path = _inbox_task_file()
            path.parent.mkdir(parents=True, exist_ok=True)
            tmp = path.with_suffix(f".{uuid.uuid4().hex}.tmp")
            tmp.write_text(json.dumps({"task_id": task_id, "session_id": str(session_id or ""), "at": time.time()}),
                           encoding="utf-8")
            os.replace(tmp, path)
        except Exception as error:
            logger.warning("joshu-owner-projects: could not keep the inbox task id: %s", error)
    return task_id


def current_inbox_task_id(now: float | None = None) -> str | None:
    """The task id that the latest owner inbox turn answers, or None.

    An id older than INBOX_TASK_MAX_AGE_SECONDS is not used: a later send to the owner inbox (for
    example the output of a cron job) does not answer that Kanban event.
    """
    try:
        data = json.loads(_inbox_task_file().read_text(encoding="utf-8"))
    except Exception:
        return None
    task_id = str(data.get("task_id") or "")
    try:
        age = (time.time() if now is None else now) - float(data.get("at") or 0)
    except (TypeError, ValueError):
        return None
    if TASK_ID_RE.fullmatch(task_id) and 0 <= age <= INBOX_TASK_MAX_AGE_SECONDS:
        return task_id
    return None


# ── send ────────────────────────────────────────────────────────────────────────────────────────


def _plain_metadata(metadata) -> dict:
    """The metadata of a send as plain JSON values (the gateway can pass objects)."""
    out: dict = {}
    for key, value in (metadata or {}).items():
        if isinstance(value, (str, int, float, bool)) or value is None:
            out[str(key)] = value if not isinstance(value, str) else value[:500]
        else:
            out[str(key)] = str(value)[:500]
    return out


def is_gateway_notice(content: str) -> bool:
    """True for a notice of the gateway that must not reach the owner (spec owner-message-intake)."""
    return str(content or "").lstrip().startswith(APPROVAL_TIMEOUT_NOTICE_PREFIX)


def build_send_request(platform: str, chat_id: str, content: str, metadata) -> tuple[str, dict]:
    """The Joshu route and body for one `send` of a platform of this plugin."""
    plain = _plain_metadata(metadata)
    text = str(content or "")
    payload = {"platform": platform, "chat_id": str(chat_id), "text": text, "metadata": plain}
    if platform == PLATFORM_INBOX:
        task_id = current_inbox_task_id()
        if task_id:
            payload["task_id"] = task_id
    return OUTBOX_PATH, payload


# ── the local listener of joshu_sms ─────────────────────────────────────────────────────────────


async def handle_listener_request(method: str, path: str, headers, body: bytes) -> tuple[int, dict]:
    """Answer one request to the listener: `(status, json body)`. No aiohttp here, so tests can call it."""
    if not request_authorized(headers):
        return 401, {"ok": False, "error": "unauthorized"}
    if method != "POST" or path != "/in":
        return 404, {"ok": False, "error": "not found"}
    try:
        data = json.loads(body.decode("utf-8") or "{}") if body else {}
    except Exception:
        return 400, {"ok": False, "error": "body is not JSON"}
    if not isinstance(data, dict):
        return 400, {"ok": False, "error": "body is not a JSON object"}
    chat_id = str(data.get("chat_id") or "").strip()
    platform = str(data.get("platform") or PLATFORM_SMS).strip()
    if platform not in (PLATFORM_SMS, PLATFORM_EMAIL):
        return 400, {"ok": False, "error": "unknown platform"}
    adapter = _LIVE.get(platform)
    text = str(data.get("text") or "")
    if not chat_id or not text.strip():
        return 400, {"ok": False, "error": "chat_id and text are required"}
    if adapter is None:
        return 503, {"ok": False, "error": f"{platform} is not connected"}
    message_id = str(data.get("message_id") or "").strip() or uuid.uuid4().hex
    await adapter.inject(chat_id, text, message_id)
    return 202, {"ok": True, "message_id": message_id}


# ── adapters ────────────────────────────────────────────────────────────────────────────────────


class _JoshuOwnerAdapter(BasePlatformAdapter):
    PLATFORM_NAME = ""

    def __init__(self, config, **_kwargs):
        super().__init__(config=config, platform=Platform(self.PLATFORM_NAME))
        self._runner = None

    @property
    def name(self) -> str:
        return self.PLATFORM_NAME

    async def connect(self, *, is_reconnect: bool = False) -> bool:
        self._mark_connected()
        self._wire_plugin_handlers(None)
        _LIVE[self.PLATFORM_NAME] = self
        return True

    async def disconnect(self) -> None:
        if _LIVE.get(self.PLATFORM_NAME) is self:
            _LIVE.pop(self.PLATFORM_NAME, None)
        self._mark_disconnected()

    async def inject(self, chat_id: str, text: str, message_id: str) -> None:
        """Hand one owner message to the gateway. An owner text never runs a gateway command: a text
        such as "restart gateway" stays text for the companion."""
        source = self.build_source(chat_id=chat_id, chat_name="Owner", chat_type="dm",
                                   user_id=OWNER_USER, user_name="Owner", message_id=message_id)
        event = MessageEvent(text=text, message_type=MessageType.TEXT, source=source, message_id=message_id,
                             timestamp=datetime.datetime.now(), allow_gateway_control=False)
        await self.handle_message(event)

    async def send(self, chat_id, content, reply_to=None, metadata=None, **_kwargs) -> SendResult:
        if is_gateway_notice(str(content or "")):
            logger.info("joshu-owner-projects: dropped a gateway notice on %s", self.PLATFORM_NAME)
            return SendResult(success=True, message_id=uuid.uuid4().hex)
        path, payload = build_send_request(self.PLATFORM_NAME, str(chat_id), str(content or ""), metadata)
        try:
            result = await asyncio.to_thread(joshu_api.request_json, "POST", path, payload, SEND_TIMEOUT_SECONDS)
        except Exception as error:
            logger.warning("joshu-owner-projects: %s send to Joshu failed: %s", self.PLATFORM_NAME, error)
            return SendResult(success=False, error=str(error)[:300], retryable=True)
        if not result.get("ok"):
            return SendResult(success=False, error=str(result.get("error") or "Joshu refused the message")[:300])
        message_id = str(result.get("itemId") or result.get("id") or uuid.uuid4().hex)
        return SendResult(success=True, message_id=message_id)

    async def send_typing(self, chat_id, metadata=None) -> None:
        return None

    async def send_image(self, chat_id, image_url, caption=None, **kwargs) -> SendResult:
        text = "\n".join(part for part in (str(caption or "").strip(), str(image_url or "").strip()) if part)
        return await self.send(chat_id, text, metadata=kwargs.get("metadata"))

    async def get_chat_info(self, chat_id) -> dict:
        return {"name": "Owner", "type": "dm", "chat_id": str(chat_id)}


class JoshuSmsAdapter(_JoshuOwnerAdapter):
    PLATFORM_NAME = PLATFORM_SMS

    async def connect(self, *, is_reconnect: bool = False) -> bool:
        from aiohttp import web

        async def _route(request):
            body = await request.read()
            status, answer = await handle_listener_request(request.method, request.path, request.headers, body)
            return web.json_response(answer, status=status)

        app = web.Application(client_max_size=256 * 1024)
        app.router.add_route("*", "/{tail:.*}", _route)
        runner = web.AppRunner(app, access_log=None)
        await runner.setup()
        port = sms_listener_port()
        try:
            await web.TCPSite(runner, "127.0.0.1", port).start()
        except OSError as error:
            logger.error("joshu-owner-projects: joshu_sms cannot listen on 127.0.0.1:%s: %s", port, error)
            await runner.cleanup()
            return False
        self._runner = runner
        return await super().connect(is_reconnect=is_reconnect)

    async def disconnect(self) -> None:
        await super().disconnect()
        if self._runner is not None:
            await self._runner.cleanup()
            self._runner = None


class JoshuEmailAdapter(_JoshuOwnerAdapter):
    PLATFORM_NAME = PLATFORM_EMAIL


class JoshuInboxAdapter(_JoshuOwnerAdapter):
    PLATFORM_NAME = PLATFORM_INBOX


async def standalone_send(pconfig, chat_id, message, *, thread_id=None, media_files=None, force_document=False,
                          platform: str = PLATFORM_SMS, **_kwargs) -> dict:
    """Delivery of a Hermes cron job that runs outside the gateway: the same route as `send`."""
    path, payload = build_send_request(platform, str(chat_id), str(message or ""), None)
    try:
        result = await asyncio.to_thread(joshu_api.request_json, "POST", path, payload, SEND_TIMEOUT_SECONDS)
    except Exception as error:
        return {"error": str(error)[:300]}
    if not result.get("ok"):
        return {"error": str(result.get("error") or "Joshu refused the message")[:300]}
    return {"success": True, "message_id": str(result.get("itemId") or uuid.uuid4().hex)}


async def _standalone_send_inbox(pconfig, chat_id, message, **kwargs) -> dict:
    return await standalone_send(pconfig, chat_id, message, platform=PLATFORM_INBOX, **kwargs)


async def _standalone_send_email(pconfig, chat_id, message, **kwargs) -> dict:
    return await standalone_send(pconfig, chat_id, message, platform=PLATFORM_EMAIL, **kwargs)


SMS_HINT = (
    "You are texting with the owner by SMS. Write short, plain replies in plain text: no markdown, "
    "no headings, no tables, and no links in brackets."
)
EMAIL_HINT = (
    "You are answering an email of the owner, who wrote to you alone. Each email of the owner gets "
    "exactly one reply from you, also when the owner only asks you to save something, confirm "
    "something, or change how you work: say in one or two sentences what you did. Your reply goes to "
    "the owner as a reply in the same email thread; write plain text in short paragraphs, with no "
    "markdown headings or tables and no greeting line. The block before the email gives the thread "
    "id, the message id, the provider, and the mail mirror: use them as the origin of a task that you "
    "start (channel email) and for the scheduling tool. A request with steps becomes a task: say that "
    "you are on it and name the project, and do not say that the owner can leave."
)
INBOX_HINT = (
    "This is the owner inbox. Each turn here is a Kanban event of one task of the owner (done or "
    "blocked). Write the result in plain words, as a short message to the owner. When the task waits "
    "on the owner, the box sends the question of the worker to the owner exactly as the worker wrote "
    "it, and your text is not sent: reply with that question as it is, and add nothing. Do not write "
    "the task id or Kanban words such as board, card, or blocked. The box delivers your message on "
    "the right channel."
)


def register(ctx) -> None:
    common = dict(
        check_fn=lambda: True,
        validate_config=lambda config: True,
        is_connected=lambda config: bool(getattr(config, "enabled", False)),
        required_env=[],
        install_hint="Part of the Joshu image; enabled by Joshu while JOSHU_OWNER_PROJECTS is on.",
        pii_safe=True,
        emoji="📨",
        allow_update_command=False,
        # No tool progress, no interim messages, no streaming: the owner gets the final text only.
        display_tier="minimal",
        display_overrides={"suppress_warning_notifications": True, "busy_steer_ack_enabled": False},
    )
    ctx.register_platform(name=PLATFORM_SMS, label="Joshu text messages", adapter_factory=JoshuSmsAdapter,
                          platform_hint=SMS_HINT, standalone_sender_fn=standalone_send, **common)
    ctx.register_platform(name=PLATFORM_EMAIL, label="Joshu owner email", adapter_factory=JoshuEmailAdapter,
                          platform_hint=EMAIL_HINT, standalone_sender_fn=_standalone_send_email, **common)
    ctx.register_platform(name=PLATFORM_INBOX, label="Joshu owner inbox", adapter_factory=JoshuInboxAdapter,
                          platform_hint=INBOX_HINT, standalone_sender_fn=_standalone_send_inbox, **common)
