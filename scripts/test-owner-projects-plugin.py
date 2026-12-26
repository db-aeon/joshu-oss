#!/usr/bin/env python3
"""Unit tests of Hermes plugin joshu-owner-projects (change owner-projects, tasks 4.1 to 4.4 and 5.3).

Stand-ins for the Hermes modules let the test run without Hermes. Covered: `send` hands a reply to
the owner outbox, the approval timeout notice of the gateway is dropped, the owner inbox keeps the task id of
its turn, `pre_llm_call` adds the project block only on turns with the owner and fails open, the
Slack channel window (at most 20 messages, none older than 24 hours), the owner message record for
Slack and Telegram, the Bearer check of the local listener, the cron delivery guard, and the
guard that drops kind dependency from a block of a card with no open parent.

Usage: python3 scripts/test-owner-projects-plugin.py
"""

from __future__ import annotations

import asyncio
import dataclasses
import enum
import importlib.util
import json
import os
import sys
import tempfile
import time
import types
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parent.parent
PLUGIN = ROOT / ".hermes/plugins/joshu-owner-projects"


# ── stand-ins for Hermes ────────────────────────────────────────────────────────────────────────


class Platform:
    def __init__(self, value: str):
        self.value = value

    def __eq__(self, other):
        return isinstance(other, Platform) and other.value == self.value

    def __hash__(self):
        return hash(self.value)


@dataclasses.dataclass
class SendResult:
    success: bool
    message_id: str | None = None
    error: str | None = None
    retryable: bool = False


class MessageType(enum.Enum):
    TEXT = "text"


@dataclasses.dataclass
class MessageEvent:
    text: str
    message_type: MessageType = MessageType.TEXT
    source: object = None
    raw_message: object = None
    message_id: str | None = None
    timestamp: object = None
    allow_gateway_control: bool = True


class BasePlatformAdapter:
    def __init__(self, config, platform):
        self.config = config
        self.platform = platform
        self.handled: list[MessageEvent] = []
        self.connected = False

    def build_source(self, chat_id, chat_name=None, chat_type="dm", user_id=None, user_name=None, message_id=None,
                     **_kw):
        return SimpleNamespace(platform=self.platform, chat_id=chat_id, chat_name=chat_name, chat_type=chat_type,
                               user_id=user_id, user_name=user_name, message_id=message_id, thread_id=None)

    async def handle_message(self, event):
        self.handled.append(event)

    def _mark_connected(self, **_kw):
        self.connected = True

    def _mark_disconnected(self):
        self.connected = False

    def _wire_plugin_handlers(self, _native=None):
        return None


def install_stubs() -> None:
    gateway = types.ModuleType("gateway")
    config = types.ModuleType("gateway.config")
    config.Platform = Platform
    gplatforms = types.ModuleType("gateway.platforms")
    base = types.ModuleType("gateway.platforms.base")
    base.BasePlatformAdapter = BasePlatformAdapter
    base.SendResult = SendResult
    event = types.ModuleType("gateway.platforms.event")
    event.MessageEvent = MessageEvent
    event.MessageType = MessageType
    sys.modules.update({"gateway": gateway, "gateway.config": config, "gateway.platforms": gplatforms,
                        "gateway.platforms.base": base, "gateway.platforms.event": event})


def load_plugin():
    install_stubs()
    spec = importlib.util.spec_from_file_location("joshu_owner_projects", PLUGIN / "__init__.py",
                                                  submodule_search_locations=[str(PLUGIN)])
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules["joshu_owner_projects"] = module
    spec.loader.exec_module(module)
    return module


PKG = load_plugin()
P = PKG.platforms
H = PKG.hooks
G = PKG.cron_guard
B = PKG.block_guard
API = PKG.joshu_api

CALLS: list[tuple[str, str, dict | None, float]] = []
ANSWERS: dict[str, object] = {}


def fake_request_json(method, path, payload=None, timeout=10.0):
    CALLS.append((method, path, payload, timeout))
    answer = ANSWERS.get(path.split("?")[0], {"ok": True})
    if isinstance(answer, Exception):
        raise answer
    return answer


API.request_json = fake_request_json

TMP = tempfile.mkdtemp(prefix="joshu-owner-projects-test-")
os.environ["HERMES_HOME"] = TMP
os.environ["HERMES_API_KEY"] = "secret-key"
for key in ("HERMES_KANBAN_TASK", "HERMES_KANBAN_BOARD", "HERMES_TENANT"):
    os.environ.pop(key, None)


def reset() -> None:
    CALLS.clear()
    ANSWERS.clear()


# ── 4.1 send to the owner outbox ────────────────────────────────────────────────────────────────


def check_send_to_outbox() -> None:
    reset()
    ANSWERS[P.OUTBOX_PATH] = {"ok": True, "itemId": "ob_1"}
    sms = P.JoshuSmsAdapter(SimpleNamespace(extra={}))
    result = asyncio.run(sms.send("+15550001111", "The flight is held.", metadata={"notify": True, "x": object()}))
    assert result.success and result.message_id == "ob_1", result
    method, path, payload, timeout = CALLS[-1]
    assert (method, path) == ("POST", P.OUTBOX_PATH)
    assert payload["platform"] == "joshu_sms" and payload["chat_id"] == "+15550001111"
    assert payload["text"] == "The flight is held."
    assert payload["metadata"]["notify"] is True and isinstance(payload["metadata"]["x"], str)
    assert "task_id" not in payload, "joshu_sms sends no task id"
    assert timeout == P.SEND_TIMEOUT_SECONDS
    # Joshu refuses or is down: the send fails, so the gateway knows.
    ANSWERS[P.OUTBOX_PATH] = {"ok": False, "error": "no route"}
    assert not asyncio.run(sms.send("+15550001111", "x")).success
    ANSWERS[P.OUTBOX_PATH] = OSError("connection refused")
    failed = asyncio.run(sms.send("+15550001111", "x"))
    assert not failed.success and failed.retryable


# ── owner-prompt-store 4.4: no approval path; the approval timeout notice is dropped ──────────────


def check_approval_timeout_notice_dropped() -> None:
    reset()
    ANSWERS[P.OUTBOX_PATH] = {"ok": True, "itemId": "item-1"}
    sms = P.JoshuSmsAdapter(SimpleNamespace(extra={}))
    notice = "⌛ Approval timed out after 5 minutes — the command was NOT run. Ask me to try again if you still want it."
    result = asyncio.run(sms.send("+15550001111", notice, metadata={"is_approval_prompt": True}))
    assert result.success and CALLS == [], "the notice never reaches the owner"
    mail = P.JoshuEmailAdapter(SimpleNamespace(extra={}))
    assert asyncio.run(mail.send("thread-1", notice)).success and CALLS == []
    assert not hasattr(P, "APPROVAL_PATH")
    result = asyncio.run(sms.send("+15550001111", "Your flight is booked.", metadata={"is_approval_prompt": True}))
    assert result.success and CALLS[-1][1] == P.OUTBOX_PATH, "other text goes to the outbox"


# ── 4.1 task id of the owner inbox turn ─────────────────────────────────────────────────────────


def check_inbox_task_id() -> None:
    reset()
    ANSWERS[H.BLOCK_PATH] = {"ok": True, "text": "Projects: Chicago trip"}
    wake = "Kanban task t_4bab6c61 is done: Book the Chicago flight (board project-chicago-trip)."
    out = H.pre_llm_call(session_id="s-inbox", platform="joshu_inbox", user_message=wake)
    assert out == {"context": "Projects: Chicago trip"}, out
    assert P.current_inbox_task_id() == "t_4bab6c61"
    assert P._INBOX_TASKS["s-inbox"] == "t_4bab6c61"
    saved = json.loads((Path(TMP) / "joshu-owner-projects" / "inbox-task.json").read_text())
    assert saved["task_id"] == "t_4bab6c61" and saved["session_id"] == "s-inbox"
    inbox = P.JoshuInboxAdapter(SimpleNamespace(extra={}))
    asyncio.run(inbox.send("owner", "Your flight is booked.", metadata={"notify": True}))
    _method, path, payload, _timeout = CALLS[-1]
    assert path == P.OUTBOX_PATH and payload["task_id"] == "t_4bab6c61" and payload["platform"] == "joshu_inbox"
    # The next wake replaces the id; a turn of another platform does not touch it.
    H.pre_llm_call(session_id="s-sms", platform="joshu_sms", user_message="about t_99999999?")
    assert P.current_inbox_task_id() == "t_4bab6c61"
    H.pre_llm_call(session_id="s-inbox", platform="joshu_inbox", user_message="Kanban task t_0badc0de is blocked")
    assert P.current_inbox_task_id() == "t_0badc0de"
    # An old id is not sent: a later send to the owner inbox does not answer that event.
    assert P.current_inbox_task_id(now=time.time() + P.INBOX_TASK_MAX_AGE_SECONDS + 5) is None


# ── 4.3 project block only on turns with the owner ──────────────────────────────────────────────


def set_worker(board: str | None, tenant: str | None = None) -> None:
    for key in ("HERMES_KANBAN_TASK", "HERMES_KANBAN_BOARD", "HERMES_TENANT"):
        os.environ.pop(key, None)
    if board:
        os.environ.update({"HERMES_KANBAN_TASK": "t_11112222", "HERMES_KANBAN_BOARD": board})
    if tenant:
        os.environ["HERMES_TENANT"] = tenant


def check_project_block() -> None:
    reset()
    ANSWERS[H.BLOCK_PATH] = {"ok": True, "text": "BLOCK"}
    for platform in ("joshu_sms", "joshu_inbox", "slack", "telegram", "api_server"):
        assert H.pre_llm_call(session_id="s", platform=platform, user_message="hi") == {"context": "BLOCK"}, platform
    # The turn also asks for the setup mention of its channel. jChat and voice (api_server) add their own.
    assert [c[1] for c in CALLS] == [f"{H.BLOCK_PATH}?setup_mention=sms", H.BLOCK_PATH, f"{H.BLOCK_PATH}?setup_mention=slack",
                                     f"{H.BLOCK_PATH}?setup_mention=telegram", H.BLOCK_PATH]
    assert all(c[0] == "GET" and c[3] == 3.0 for c in CALLS)
    assert H.setup_mention_channel("joshu_email") == "email"
    for platform in ("cron", "cli", "", "discord"):
        assert H.pre_llm_call(session_id="s", platform=platform, user_message="hi") is None, platform
    try:
        set_worker("project-chicago-trip", "owner")
        assert H.pre_llm_call(platform="cli", user_message="work the task") == {"context": "BLOCK"}
        assert CALLS[-1][1] == H.BLOCK_PATH, "a worker makes no setup mention"
        set_worker("team-acme", "owner")
        assert H.pre_llm_call(platform="cli", user_message="team task") is None, "team work gets no block"
        set_worker("project-chicago-trip")
        assert H.pre_llm_call(platform="cli", user_message="track") is None, "a track is not an owner task"
        set_worker("ea-mail-ingress")
        owner_mail = 'kind: mail_ingress\nauthorization_reason: "owner_sent_to_companion"'
        assert H.pre_llm_call(platform="cli", user_message=owner_mail) == {"context": "BLOCK"}
        history = [{"role": "user", "content": owner_mail}]
        assert H.pre_llm_call(platform="cli", user_message="continue", conversation_history=history) == {"context": "BLOCK"}
        other_mail = 'kind: mail_ingress\nauthorization_reason: "not_copied_or_delegated"'
        assert H.pre_llm_call(platform="cli", user_message=other_mail) is None
        set_worker("ea-scheduling")
        assert H.pre_llm_call(platform="api_server", user_message="x") is None, "worker env wins over platform"
    finally:
        set_worker(None)
    # Fail open: Joshu down, slow, or an empty block.
    ANSWERS[H.BLOCK_PATH] = TimeoutError("timed out")
    assert H.pre_llm_call(platform="joshu_sms", user_message="hi") is None
    ANSWERS[H.BLOCK_PATH] = {"ok": True, "text": "  "}
    assert H.pre_llm_call(platform="joshu_sms", user_message="hi") is None
    ANSWERS[H.BLOCK_PATH] = {"ok": False, "text": "x"}
    assert H.pre_llm_call(platform="joshu_sms", user_message="hi") is None


# ── 4.4 Slack channel window and 5.3 owner message record ───────────────────────────────────────


def check_slack_window_filter() -> None:
    now = 1_800_000_000.0
    messages = [{"ts": f"{now - 60 * i:.6f}", "user": f"U{i}", "text": f"message {i}"} for i in range(1, 26)]
    messages.append({"ts": f"{now - 25 * 3600:.6f}", "user": "UOLD", "text": "too old"})
    messages.append({"ts": f"{now:.6f}", "user": "UOWNER", "text": "<@UBOT> what do you think?"})
    window = H.build_slack_window(messages, now, {"U1": "Sam"}, mention_ts=f"{now:.6f}")
    lines = window.splitlines()[1:-1]
    assert len(lines) == 20, len(lines)
    assert "too old" not in window and "what do you think" not in window
    assert lines[-1] == "Sam: message 1", lines[-1]
    assert lines[0] == "U20: message 20", "oldest first, the 20 newest kept"
    assert H.build_slack_window([{"ts": f"{now - 90000:.6f}", "text": "old"}], now) == ""


class FakeSlackClient:
    def __init__(self, messages):
        self.messages = messages
        self.calls = []

    async def conversations_history(self, **kwargs):
        self.calls.append(kwargs)
        return SimpleNamespace(data={"ok": True, "messages": self.messages})


class FakeSlackAdapter:
    def __init__(self, client):
        self._bot_user_id = "UBOT"
        self._team_bot_user_ids = {}
        self.client = client

    def _get_client(self, chat_id, team_id=None):
        return self.client

    async def _resolve_user_name(self, user_id, chat_id=None, team_id=None):
        return {"U1": "Sam", "UOWNER": "Dana"}.get(user_id, user_id)


class FakeGateway:
    def __init__(self, adapter, authorized=True):
        self.adapters = {Platform("slack"): adapter}
        self.authorized = authorized

    def _is_user_authorized(self, _source):
        return self.authorized


def slack_event(text, *, chat_type="group", ts="1800000000.000100", thread_ts=None, platform="slack"):
    raw = {"ts": ts, "text": text, "team": "T1"}
    if thread_ts:
        raw["thread_ts"] = thread_ts
    source = SimpleNamespace(platform=Platform(platform), chat_id="C1", chat_type=chat_type,
                             thread_id=thread_ts, scope_id="T1", shared_session=False)
    return SimpleNamespace(text=text, source=source, raw_message=raw, message_id=ts)


def check_slack_dispatch_and_record() -> None:
    recorded: list[dict] = []
    original = H._record_owner_message
    H._record_owner_message = lambda payload: recorded.append(payload)
    try:
        now = time.time()
        history = [
            {"ts": f"{now - 120:.6f}", "user": "U1", "text": "Should we move the launch to Friday?"},
            {"ts": f"{now - 30 * 3600:.6f}", "user": "U1", "text": "old message"},
        ]
        client = FakeSlackClient(history)
        gateway = FakeGateway(FakeSlackAdapter(client))

        async def run(event, gw=gateway):
            out = await H.pre_gateway_dispatch(event=event, gateway=gw, session_store=None)
            await asyncio.sleep(0.05)  # the record runs in a worker thread
            return out

        event = slack_event("<@UBOT> what do you think?", ts=f"{now:.6f}")
        event.text = "what do you think?"
        out = asyncio.run(run(event))
        assert out and out["action"] == "rewrite", out
        assert "Sam: Should we move the launch to Friday?" in out["text"] and "old message" not in out["text"]
        assert out["text"].endswith("\n\nwhat do you think?")
        call = client.calls[-1]
        assert call["channel"] == "C1" and call["limit"] == 21 and call["latest"] == f"{now:.6f}"
        assert float(call["oldest"]) >= now - 24 * 3600 - 1
        assert recorded[-1] == {"channel": "slack", "direction": "in", "chat": "C1", "thread": "", "text": "what do you think?"}

        # Inside a thread, in a DM, or without a mention: no window, but the record still gets the message.
        calls_before = len(client.calls)
        assert asyncio.run(run(slack_event("<@UBOT> and this?", ts="1800000000.000200", thread_ts="1800000000.000001"))) is None
        assert asyncio.run(run(slack_event("hello", chat_type="dm"))) is None
        assert asyncio.run(run(slack_event("talking to <@USAM> only"))) is None
        assert len(client.calls) == calls_before, "no history read without a top-level mention"
        assert len(recorded) == 4

        # Telegram: record only. A slash command is not recorded. Not the owner: nothing at all.
        assert asyncio.run(run(slack_event("on my way", platform="telegram"))) is None
        assert recorded[-1]["channel"] == "telegram"
        assert asyncio.run(run(slack_event("/new"))) is None
        assert len(recorded) == 5
        assert asyncio.run(run(slack_event("<@UBOT> hi"), FakeGateway(FakeSlackAdapter(client), authorized=False))) is None
        assert len(recorded) == 5
        # Fail open when Slack fails.
        class Broken(FakeSlackClient):
            async def conversations_history(self, **kwargs):
                raise RuntimeError("slack down")
        broken = FakeGateway(FakeSlackAdapter(Broken([])))
        assert asyncio.run(run(slack_event("<@UBOT> hi", ts=f"{now:.6f}"), broken)) is None
        # Other platforms are left alone.
        assert asyncio.run(run(slack_event("hi", platform="joshu_sms"))) is None
    finally:
        H._record_owner_message = original


# ── 4.1 and 4.2 the local listener of joshu_sms ─────────────────────────────────────────────────


def check_listener() -> None:
    sms = P.JoshuSmsAdapter(SimpleNamespace(extra={}))
    inbox = P.JoshuInboxAdapter(SimpleNamespace(extra={}))
    mail = P.JoshuEmailAdapter(SimpleNamespace(extra={}))
    asyncio.run(P._JoshuOwnerAdapter.connect(sms))
    asyncio.run(inbox.connect())
    asyncio.run(mail.connect())
    good = {"Authorization": "Bearer secret-key"}
    body = json.dumps({"chat_id": "+15550001111", "user_id": "+15550001111", "text": "restart gateway",
                       "message_id": "SM1"}).encode()

    def call(path, headers, payload):
        return asyncio.run(P.handle_listener_request("POST", path, headers, payload))

    assert call("/in", {}, body)[0] == 401
    assert call("/in", {"Authorization": "Bearer wrong"}, body)[0] == 401
    assert call("/in", {"Authorization": "secret-key"}, body)[0] == 401
    status, answer = call("/in", good, body)
    assert status == 202 and answer == {"ok": True, "message_id": "SM1"}, (status, answer)
    event = sms.handled[-1]
    assert event.text == "restart gateway" and event.allow_gateway_control is False
    assert event.source.user_id == "owner" and event.source.chat_id == "+15550001111"
    assert call("/in", good, json.dumps({"chat_id": "+1", "text": " "}).encode())[0] == 400
    assert call("/other", good, body)[0] == 404
    assert call("/in", good, b"not json")[0] == 400

    # joshu_email (change owner-email-companion-turn): the chat is the email thread.
    mail_body = json.dumps({"platform": "joshu_email", "chat_id": "thread-1", "text": "Save for later: blog posts",
                            "message_id": "msg-1"}).encode()
    status, answer = call("/in", good, mail_body)
    assert status == 202 and answer == {"ok": True, "message_id": "msg-1"}, (status, answer)
    assert mail.handled[-1].source.chat_id == "thread-1" and mail.handled[-1].allow_gateway_control is False
    assert call("/in", good, json.dumps({"platform": "joshu_inbox", "chat_id": "owner", "text": "x"}).encode())[0] == 400
    asyncio.run(mail.disconnect())
    assert call("/in", good, mail_body)[0] == 503

    # The listener has no /decision route any more (change owner-prompt-store, task 4.4).
    assert call("/decision", good, json.dumps({"chat_id": "+15550001111", "decision": "approve"}).encode())[0] == 404

    asyncio.run(P._JoshuOwnerAdapter.disconnect(sms))
    assert call("/in", good, body)[0] == 503
    asyncio.run(inbox.disconnect())

    saved = os.environ.pop("HERMES_API_KEY")
    try:
        assert call("/in", {"Authorization": "Bearer "}, body)[0] == 401, "no key on the box, no access"
    finally:
        os.environ["HERMES_API_KEY"] = saved

    os.environ["JOSHU_OWNER_SMS_PLATFORM_PORT"] = "8801"
    assert P.sms_listener_port() == 8801
    os.environ["JOSHU_OWNER_SMS_PLATFORM_PORT"] = "nope"
    assert P.sms_listener_port() == 8789
    del os.environ["JOSHU_OWNER_SMS_PLATFORM_PORT"]


# ── cron guard and registration ─────────────────────────────────────────────────────────────────


def check_cron_guard() -> None:
    assert G.undeliverable_reason("joshu_sms", "joshu_sms") is None
    assert G.undeliverable_reason("origin", "joshu_inbox") is None
    assert G.undeliverable_reason("slack:C1", "api_server") is None
    assert "api_server" in G.undeliverable_reason("origin", "api_server")
    assert "discord" in G.undeliverable_reason("discord", "joshu_sms")
    os.environ["HERMES_SESSION_PLATFORM"] = "api_server"
    try:
        blocked = G.pre_tool_call(tool_name="cronjob_manage", args={"action": "create", "deliver": "origin"})
        assert blocked and blocked["action"] == "block"
        assert G.pre_tool_call(tool_name="cronjob_manage", args={"action": "create", "deliver": "local"}) is None
        assert G.pre_tool_call(tool_name="terminal", args={}) is None
    finally:
        del os.environ["HERMES_SESSION_PLATFORM"]


def check_block_guard() -> None:
    seen: list[tuple[str, str | None]] = []
    answer: dict[str, object] = {"no_task": True}

    def fake_waits_on_no_task(task_id, board):
        seen.append((task_id, board))
        if isinstance(answer["no_task"], Exception):
            raise answer["no_task"]
        return answer["no_task"]

    real = B.waits_on_no_task
    B.waits_on_no_task = fake_waits_on_no_task
    os.environ["HERMES_KANBAN_TASK"] = "t_track"
    try:
        # No open parent: the kind is dropped, so Hermes stores a wait, not an owner question.
        changed = B.pre_tool_call(tool_name="kanban_block", args={"kind": "dependency", "reason": "awaiting reply: Derek"})
        assert changed == {"action": "modify", "args": {"kind": None}}
        assert seen[-1] == ("t_track", None)
        # An explicit task and board win over the env of the worker.
        B.pre_tool_call(tool_name="kanban_block", args={"kind": "dependency", "task_id": "t_x", "board": "project-a", "reason": "r"})
        assert seen[-1] == ("t_x", "project-a")
        # An open parent or a goal-mode task: Hermes handles the call as it is.
        answer["no_task"] = False
        assert B.pre_tool_call(tool_name="kanban_block", args={"kind": "dependency", "reason": "r"}) is None
        # Fail open when the board cannot be read, Hermes is missing, or the card is unknown.
        answer["no_task"] = RuntimeError("db locked")
        assert B.pre_tool_call(tool_name="kanban_block", args={"kind": "dependency", "reason": "r"}) is None
        answer["no_task"] = None
        assert B.pre_tool_call(tool_name="kanban_block", args={"kind": "dependency", "reason": "r"}) is None
        # Other kinds and other tools pass without a board read.
        count = len(seen)
        assert B.pre_tool_call(tool_name="kanban_block", args={"reason": "awaiting reply: Derek"}) is None
        assert B.pre_tool_call(tool_name="kanban_block", args={"kind": "needs_input", "reason": "q"}) is None
        assert B.pre_tool_call(tool_name="kanban_complete", args={"kind": "dependency"}) is None
        assert len(seen) == count
        del os.environ["HERMES_KANBAN_TASK"]
        # No task id at all: Hermes rejects the call itself.
        assert B.pre_tool_call(tool_name="kanban_block", args={"kind": "dependency", "reason": "r"}) is None
    finally:
        B.waits_on_no_task = real
        os.environ.pop("HERMES_KANBAN_TASK", None)
    check_block_guard_board()


def check_block_guard_board() -> None:
    """waits_on_no_task against a stand-in of the Kanban modules of Hermes."""
    assert B.waits_on_no_task("t_track", None) is None  # no Hermes modules
    tasks = {"t_track": SimpleNamespace(goal_mode=False), "t_child": SimpleNamespace(goal_mode=False),
             "t_goal": SimpleNamespace(goal_mode=True)}
    parents = {"t_child": [("t_parent", "running")]}
    boards: list[str | None] = []

    class Conn:
        pass

    class Closing:
        def __init__(self, board):
            boards.append(board)

        def __enter__(self):
            return Conn()

        def __exit__(self, *exc):
            return False

    kb = types.ModuleType("hermes_cli.kanban_db")
    kb.get_task = lambda conn, task_id: tasks.get(task_id)
    kb.unsatisfied_parents = lambda conn, task_id: parents.get(task_id, [])
    kbc = types.ModuleType("hermes_cli.kanban_db_connect")
    kbc.connect_closing = lambda board=None: Closing(board)
    pkg = sys.modules.get("hermes_cli")
    added_pkg = pkg is None
    if added_pkg:
        pkg = types.ModuleType("hermes_cli")
        sys.modules["hermes_cli"] = pkg
    sys.modules["hermes_cli.kanban_db"] = kb
    sys.modules["hermes_cli.kanban_db_connect"] = kbc
    setattr(pkg, "kanban_db", kb)
    setattr(pkg, "kanban_db_connect", kbc)
    try:
        assert B.waits_on_no_task("t_track", "project-a") is True
        assert boards[-1] == "project-a"
        assert B.waits_on_no_task("t_child", None) is False
        assert B.waits_on_no_task("t_goal", None) is False
        assert B.waits_on_no_task("t_missing", None) is None
    finally:
        del sys.modules["hermes_cli.kanban_db"], sys.modules["hermes_cli.kanban_db_connect"]
        delattr(pkg, "kanban_db")
        delattr(pkg, "kanban_db_connect")
        if added_pkg:
            del sys.modules["hermes_cli"]


# PlatformEntry fields of Hermes v0.23.5 (gateway/platform_registry.py); an unknown key raises there.
PLATFORM_ENTRY_FIELDS = {
    "name", "label", "adapter_factory", "check_fn", "validate_config", "ensure_deps_fn", "is_connected",
    "required_env", "install_hint", "setup_fn", "source", "plugin_name", "allowed_users_env", "allow_all_env",
    "max_message_length", "pii_safe", "emoji", "allow_update_command", "platform_hint",
    "platform_hint_tool_notes", "env_enablement_fn", "apply_yaml_config_fn", "cron_deliver_env_var",
    "parse_target_ref_fn", "validate_target_ref_fn", "send_message_handler", "standalone_sender_fn",
    "trusted_inbound", "display_tier", "display_overrides", "shared_env_prefixes", "config_connected_fn",
    "allow_bots_env", "own_policy_env", "group_allowed_chats_env", "allowlist_suppresses_pairing",
    "target_ref_syntax_fn", "standalone_send",
}


def check_register() -> None:
    platforms_seen: dict[str, dict] = {}
    hooks_seen: list[str] = []

    class Ctx:
        def register_platform(self, **kwargs):
            unknown = set(kwargs) - PLATFORM_ENTRY_FIELDS
            assert not unknown, unknown
            platforms_seen[kwargs["name"]] = kwargs

        def register_hook(self, name, callback, **_kw):
            assert callable(callback)
            hooks_seen.append(name)

    PKG.register(Ctx())
    assert set(platforms_seen) == {"joshu_sms", "joshu_email", "joshu_inbox"}
    email_hint = platforms_seen["joshu_email"]["platform_hint"]
    assert "exactly one reply" in email_hint and "same email thread" in email_hint
    assert "do not say that the owner can leave" in email_hint
    assert hooks_seen == ["pre_llm_call", "pre_gateway_dispatch", "pre_tool_call", "pre_tool_call"]
    inbox_hint = platforms_seen["joshu_inbox"]["platform_hint"]
    assert "owner inbox" in inbox_hint and "task id" in inbox_hint
    assert "exactly as the worker wrote it" in inbox_hint and "add nothing" in inbox_hint
    assert "no markdown" in platforms_seen["joshu_sms"]["platform_hint"]
    for entry in platforms_seen.values():
        assert entry["display_tier"] == "minimal" and not entry.get("trusted_inbound")


def check_no_stdout() -> None:
    for path in PLUGIN.glob("*.py"):
        assert "print(" not in path.read_text(), f"{path.name} must not print (stdout blocks the gateway)"


if __name__ == "__main__":
    check_send_to_outbox()
    check_approval_timeout_notice_dropped()
    check_inbox_task_id()
    check_project_block()
    check_slack_window_filter()
    check_slack_dispatch_and_record()
    check_listener()
    check_cron_guard()
    check_block_guard()
    check_register()
    check_no_stdout()
    print("test-owner-projects-plugin: ok")
