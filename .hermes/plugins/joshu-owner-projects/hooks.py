"""Hooks of plugin joshu-owner-projects.

`pre_llm_call` (task 4.3, design decision 3): each turn that answers the owner gets the project block
of Joshu (`GET /api/owner-projects/block`). It fails open: no block when Joshu does not answer in
3 seconds. Turns that are not with the owner (Hermes cron jobs, the team stand-up, a Kanban worker of
another task) get no block. A turn on SMS, email, Slack, or Telegram also asks for the setup mention of
the day on that channel (capability owner-setup). jChat and the voice service add it on their own.

`pre_gateway_dispatch` (tasks 4.4 and 5.3, design decision 8): each owner message on Slack and Telegram
goes to the owner message record of Joshu. A mention of the companion at the top level of a Slack
channel gets the channel window: the last 20 messages of the channel, none older than 24 hours.
The hook is async, so the gateway awaits it on its own event loop and nothing here blocks that loop.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import time
import urllib.parse
import urllib.request

from . import joshu_api, platforms

logger = logging.getLogger(__name__)

# Surfaces where a turn answers the owner. api_server is jChat, the voice think calls, and the
# other owner turns that Joshu starts.
# "local" is a gateway socket session: jChat since change jchat-full-chat.
OWNER_PLATFORMS = frozenset({platforms.PLATFORM_SMS, platforms.PLATFORM_EMAIL, platforms.PLATFORM_INBOX, "slack",
                             "telegram", "api_server", "local"})
BLOCK_PATH = "/api/owner-projects/block"
BLOCK_TIMEOUT_SECONDS = 3.0
# Gateway platform → channel of the setup mention (src/onboarding/setupMention.ts).
SETUP_MENTION_CHANNELS = {platforms.PLATFORM_SMS: "sms", platforms.PLATFORM_EMAIL: "email", "slack": "slack",
                          "telegram": "telegram"}
RECORD_PATH = "/api/owner-projects/messages"
RECORD_TIMEOUT_SECONDS = 3.0
MAIL_INGRESS_BOARD = "ea-mail-ingress"
# Lines of a mail ingress task (src/ea/mailCron.ts) that say that the owner wrote the email.
OWNER_MAIL_MARKERS = (
    'authorization_reason: "owner_sent_to_companion"',
    'authorization_reason: "owner_delegated_trigger"',
    "from_owner: true",
)

SLACK_WINDOW_MESSAGES = 20
SLACK_WINDOW_SECONDS = 24 * 3600
SLACK_LINE_CHARS = 500
SLACK_HISTORY_TIMEOUT_SECONDS = 4.0


# ── project block ───────────────────────────────────────────────────────────────────────────────


def _first_user_text(user_message, conversation_history) -> str:
    parts = [str(user_message or "")]
    for message in conversation_history or []:
        if isinstance(message, dict) and message.get("role") == "user":
            content = message.get("content")
            parts.append(content if isinstance(content, str) else json.dumps(content, default=str))
            break
    return "\n".join(parts)


def owner_turn(platform: str, user_message="", conversation_history=None) -> bool:
    """True when this turn answers the owner, so it gets the project block."""
    if os.environ.get("HERMES_KANBAN_TASK", "").strip():
        # A Kanban worker runs in its own interpreter with the env of its task (gateway/session_kanban.py).
        board = os.environ.get("HERMES_KANBAN_BOARD", "").strip()
        if board.startswith("team-"):
            return False  # work for the team room, not a talk with the owner
        if os.environ.get("HERMES_TENANT", "").strip() == "owner":
            return True  # a task of the owner (tenant owner)
        if board == MAIL_INGRESS_BOARD:
            text = _first_user_text(user_message, conversation_history)
            return any(marker in text for marker in OWNER_MAIL_MARKERS)
        return False
    return str(platform or "").strip().lower() in OWNER_PLATFORMS


def setup_mention_channel(platform: str) -> str:
    """The channel of the setup mention for a companion turn, or "" for a worker and other surfaces."""
    if os.environ.get("HERMES_KANBAN_TASK", "").strip():
        return ""
    return SETUP_MENTION_CHANNELS.get(str(platform or "").strip().lower(), "")


def fetch_block(setup_mention: str = "") -> str | None:
    """The project block, or None when Joshu does not answer (fail open)."""
    try:
        path = f"{BLOCK_PATH}?setup_mention={setup_mention}" if setup_mention else BLOCK_PATH
        result = joshu_api.request_json("GET", path, None, BLOCK_TIMEOUT_SECONDS)
    except Exception as error:
        logger.debug("joshu-owner-projects: project block not fetched: %s", error)
        return None
    text = result.get("text") if result.get("ok", True) else None
    return text if isinstance(text, str) and text.strip() else None


def pre_llm_call(session_id: str = "", platform: str = "", user_message="", conversation_history=None,
                 **_kwargs):
    try:
        if str(platform or "").lower() == platforms.PLATFORM_INBOX:
            platforms.remember_inbox_task(session_id, str(user_message or ""))
        if not owner_turn(platform, user_message, conversation_history):
            return None
        block = fetch_block(setup_mention_channel(platform))
        return {"context": block} if block else None
    except Exception as error:
        logger.warning("joshu-owner-projects: pre_llm_call failed open: %s", error)
        return None


# ── owner message record (Slack, Telegram) ──────────────────────────────────────────────────────


def _record_owner_message(payload: dict) -> None:
    try:
        joshu_api.request_json("POST", RECORD_PATH, payload, RECORD_TIMEOUT_SECONDS)
    except Exception as error:
        logger.debug("joshu-owner-projects: owner message not recorded: %s", error)


def record_payload(platform: str, source, text: str) -> dict:
    return {
        "channel": platform,
        "direction": "in",
        "chat": str(getattr(source, "chat_id", "") or ""),
        "thread": str(getattr(source, "thread_id", "") or ""),
        "text": text,
    }


# ── Slack channel window ────────────────────────────────────────────────────────────────────────


def _slack_adapter(gateway, source):
    try:
        return gateway.adapters.get(source.platform)
    except Exception:
        return None


def is_top_level_channel_mention(event, adapter) -> bool:
    """A message in a Slack channel (not a DM), not inside a thread, that mentions the companion."""
    source = getattr(event, "source", None)
    if str(getattr(source, "chat_type", "") or "") == "dm" or getattr(source, "shared_session", False):
        return False
    raw = getattr(event, "raw_message", None)
    if not isinstance(raw, dict):
        return False
    ts = str(raw.get("ts") or "")
    thread_ts = str(raw.get("thread_ts") or "")
    if thread_ts and thread_ts != ts:
        return False
    raw_text = str(raw.get("text") or "")
    team = str(raw.get("team") or getattr(source, "scope_id", "") or "")
    bot_ids = set()
    if adapter is not None:
        team_ids = getattr(adapter, "_team_bot_user_ids", None) or {}
        for value in (team_ids.get(team) if isinstance(team_ids, dict) else None, getattr(adapter, "_bot_user_id", None)):
            if value:
                bot_ids.add(str(value))
    if bot_ids:
        return any(f"<@{uid}>" in raw_text for uid in bot_ids)
    # The companion is unknown here; with strict_mention a top-level channel message reaches the
    # gateway only when it mentions the companion.
    return "<@" in raw_text


def _message_name(message: dict, names: dict) -> str:
    user = str(message.get("user") or "")
    if user and names.get(user):
        return str(names[user])
    profile = message.get("bot_profile") if isinstance(message.get("bot_profile"), dict) else {}
    return str(message.get("username") or profile.get("name") or user or "someone")


def build_slack_window(messages, now: float, names: dict | None = None, mention_ts: str = "") -> str:
    """Context lines `name: text` for the channel window, oldest first, or "" when none qualify."""
    names = names or {}
    oldest = now - SLACK_WINDOW_SECONDS
    kept = []
    for message in messages or []:
        if not isinstance(message, dict):
            continue
        ts = str(message.get("ts") or "")
        try:
            when = float(ts)
        except ValueError:
            continue
        if ts == mention_ts or when < oldest or when > now + 60:
            continue
        if message.get("subtype") in ("channel_join", "channel_leave"):
            continue
        text = " ".join(str(message.get("text") or "").split())
        if not text:
            continue
        kept.append((when, f"{_message_name(message, names)}: {text[:SLACK_LINE_CHARS]}"))
    kept.sort(key=lambda item: item[0])
    lines = [line for _when, line in kept[-SLACK_WINDOW_MESSAGES:]]
    if not lines:
        return ""
    return ("[The latest messages in this Slack channel, oldest first. The owner's message below "
            "may refer to them.]\n" + "\n".join(lines) + "\n[End of the channel messages]")


def _history_with_token(channel: str, oldest: float, latest: str) -> list:
    """conversations.history with the bot token of the Hermes process (fallback when the adapter
    has no client)."""
    token = os.environ.get("SLACK_BOT_TOKEN", "").strip()
    if not token:
        return []
    query = {"channel": channel, "limit": str(SLACK_WINDOW_MESSAGES + 1), "oldest": f"{oldest:.6f}"}
    if latest:
        query.update({"latest": latest, "inclusive": "false"})
    request = urllib.request.Request(
        "https://slack.com/api/conversations.history?" + urllib.parse.urlencode(query),
        headers={"Authorization": f"Bearer {token}"},
    )
    with urllib.request.urlopen(request, timeout=SLACK_HISTORY_TIMEOUT_SECONDS) as response:
        data = json.loads(response.read().decode("utf-8"))
    return list(data.get("messages") or []) if data.get("ok") else []


async def fetch_slack_history(adapter, channel: str, team: str, latest: str, now: float) -> list:
    oldest = now - SLACK_WINDOW_SECONDS
    client = None
    get_client = getattr(adapter, "_get_client", None)
    if callable(get_client):
        try:
            client = get_client(channel, team_id=team or None)
        except Exception:
            client = None
    if client is not None and hasattr(client, "conversations_history"):
        kwargs = {"channel": channel, "limit": SLACK_WINDOW_MESSAGES + 1, "oldest": f"{oldest:.6f}"}
        if latest:
            kwargs.update({"latest": latest, "inclusive": False})
        response = await asyncio.wait_for(client.conversations_history(**kwargs), SLACK_HISTORY_TIMEOUT_SECONDS)
        data = getattr(response, "data", response)
        return list((data.get("messages") if hasattr(data, "get") else None) or [])
    return await asyncio.to_thread(_history_with_token, channel, oldest, latest)


async def _resolve_names(adapter, messages, channel: str, team: str) -> dict:
    names: dict = {}
    resolve = getattr(adapter, "_resolve_user_name", None)
    if not callable(resolve):
        return names
    for user in {str(m.get("user")) for m in messages if isinstance(m, dict) and m.get("user")}:
        try:
            names[user] = await asyncio.wait_for(resolve(user, chat_id=channel, team_id=team), 2.0)
        except Exception:
            continue
    return names


async def slack_window_text(event, adapter) -> str:
    source = event.source
    raw = event.raw_message if isinstance(event.raw_message, dict) else {}
    channel = str(getattr(source, "chat_id", "") or "")
    team = str(raw.get("team") or getattr(source, "scope_id", "") or "")
    mention_ts = str(raw.get("ts") or getattr(event, "message_id", "") or "")
    now = time.time()
    messages = await fetch_slack_history(adapter, channel, team, mention_ts, now)
    names = await _resolve_names(adapter, messages, channel, team)
    return build_slack_window(messages, now, names, mention_ts)


async def pre_gateway_dispatch(event=None, gateway=None, **_kwargs):
    try:
        source = getattr(event, "source", None)
        platform = str(getattr(getattr(source, "platform", None), "value", "") or "")
        if platform not in ("slack", "telegram"):
            return None
        text = str(getattr(event, "text", "") or "")
        # The hook runs before auth: act only for the owner (the gateway's own decision).
        if gateway is None or not gateway._is_user_authorized(source):
            return None
        if text.strip() and not text.lstrip().startswith(("/", "!")):
            loop = asyncio.get_running_loop()
            loop.run_in_executor(None, _record_owner_message, record_payload(platform, source, text))
        if platform != "slack":
            return None
        adapter = _slack_adapter(gateway, source)
        if not is_top_level_channel_mention(event, adapter):
            return None
        window = await slack_window_text(event, adapter)
        if not window:
            return None
        return {"action": "rewrite", "text": f"{window}\n\n{text}"}
    except Exception as error:
        logger.warning("joshu-owner-projects: pre_gateway_dispatch failed open: %s", error)
        return None
