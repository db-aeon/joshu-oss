#!/usr/bin/env python3
"""Unit tests of Hermes plugin joshu-owner-prompts (change owner-prompt-store, tasks 3.1 and 3.2).

Stand-ins for the Hermes modules and a fake Joshu API let the test run without Hermes. Covered:
the hook opens the owner prompt and `present` returns the choice of the owner (once, session, deny);
an expired owner prompt gives no choice and no return before the deadline of Hermes; an email turn
gets a denial at once; a failed open makes `present` raise; a refused post in Slack cancels the owner
prompt; hook `post_approval_response` cancels when Hermes stopped waiting; hook `pre_gateway_dispatch`
sends a reply with the tokens of its chat and skips the turn only when the Joshu API handled it.

Usage: python3 scripts/test-owner-prompts-plugin.py
"""

from __future__ import annotations

import asyncio
import importlib.util
import sys
import time
import types
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parent.parent
PLUGIN = ROOT / ".hermes/plugins/joshu-owner-prompts"

SESSION_ENV: dict[str, str] = {}


def install_stubs() -> None:
    gateway = types.ModuleType("gateway")
    session_context = types.ModuleType("gateway.session_context")
    session_context.get_session_env = lambda name, default="": SESSION_ENV.get(name, default)
    tools = types.ModuleType("tools")
    approval_context = types.ModuleType("tools.approval_context")
    approval_context._get_approval_timeout = lambda: 300
    sys.modules.update({"gateway": gateway, "gateway.session_context": session_context,
                        "tools": tools, "tools.approval_context": approval_context})


def load_plugin():
    install_stubs()
    spec = importlib.util.spec_from_file_location("joshu_owner_prompts", PLUGIN / "__init__.py",
                                                  submodule_search_locations=[str(PLUGIN)])
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules["joshu_owner_prompts"] = module
    spec.loader.exec_module(module)
    return module


PKG = load_plugin()
PROMPTS = sys.modules["joshu_owner_prompts.prompts"]
API = sys.modules["joshu_owner_prompts.joshu_api"]


# ── fakes ───────────────────────────────────────────────────────────────────────────────────────


class FakeApi:
    """The Joshu API: records each call and answers from a script."""

    def __init__(self):
        self.calls: list[dict] = []
        self.open_answer: dict = {}
        self.wait_answers: list[dict] = []
        self.reply_answer: dict = {"ok": True, "handled": False}
        self.fail_open = False

    def __call__(self, method, path, payload=None, timeout=10.0, headers=None):
        self.calls.append({"method": method, "path": path, "payload": payload, "headers": headers or {}})
        if method == "POST" and path == "/api/owner-prompts":
            if self.fail_open:
                raise OSError("connection refused")
            return dict(self.open_answer)
        if method == "GET" and "/wait" in path:
            return self.wait_answers.pop(0) if self.wait_answers else {"ok": True, "state": "open"}
        if path.endswith("/cancel"):
            return {"ok": True, "state": "cancelled"}
        if path == "/api/owner-prompts/reply":
            return dict(self.reply_answer)
        raise AssertionError(f"unexpected call {method} {path}")

    def paths(self) -> list[str]:
        return [f"{c['method']} {c['path'].split('?')[0]}" for c in self.calls]


class FakeCtx:
    def __init__(self, ok=True, pending=False):
        self.posts: list[str] = []
        self.ok = ok
        self.pending = pending
        self.transports: dict = {}
        self.hooks: dict = {}

    def post_message(self, text):
        self.posts.append(text)
        return SimpleNamespace(ok=self.ok, pending=self.pending)

    def register_approval_transport(self, name, present):
        self.transports[name] = present

    def register_hook(self, name, fn):
        self.hooks[name] = fn


class FakeRequest:
    def __init__(self, request_id, timeout_seconds=300.0):
        self.request_id = request_id
        self.timeout_seconds = timeout_seconds
        self.allowed_choices = ("once", "session", "deny")
        self.responses: list[str] = []

    def respond(self, choice):
        self.responses.append(choice)
        return choice


def setup(api: FakeApi, ctx: FakeCtx | None = None, env: dict | None = None) -> FakeCtx:
    ctx = ctx or FakeCtx()
    API.request_json = api
    PROMPTS.joshu_api.request_json = api
    PROMPTS.bind_context(ctx)
    PROMPTS._pending.clear()
    PROMPTS._chat_tokens.clear()
    SESSION_ENV.clear()
    SESSION_ENV.update(env or {"HERMES_SESSION_PLATFORM": "joshu_sms", "HERMES_SESSION_CHAT_ID": "+15550100"})
    return ctx


def opened(route="sms", id_=7, token="tok-7"):
    return {"ok": True, "id": id_, "token": token, "channel": "sms", "route": route,
            "text": f"Your companion asks for your OK (request {id_}, from SMS)", "expires_at": "x"}


def hook(request_id, session_key="agent:main:joshu_sms:dm:+15550100"):
    PROMPTS.pre_approval_request(command="rm -rf build", description="delete build", session_key=session_key,
                                 surface="transport:joshu", request_id=request_id, session_id="s1")


# ── tests ───────────────────────────────────────────────────────────────────────────────────────

failures: list[str] = []


def check(name, condition, detail=""):
    if not condition:
        failures.append(f"{name}: {detail}")
        print(f"FAIL {name} {detail}")
    else:
        print(f"ok   {name}")


def test_register():
    ctx = FakeCtx()
    PKG.register(ctx)
    check("register: transport joshu", ctx.transports.get("joshu") is PROMPTS.present)
    check("register: three hooks", set(ctx.hooks) == {"pre_approval_request", "post_approval_response",
                                                      "pre_gateway_dispatch"}, str(ctx.hooks))


def test_choices():
    for state, choice, expected in (("approved", "once", "once"), ("approved", "session", "session"),
                                    ("denied", "deny", "deny"), ("approved", "always", "deny")):
        api = FakeApi()
        api.open_answer = opened()
        api.wait_answers = [{"ok": True, "state": "open"}, {"ok": True, "state": state, "choice": choice}]
        setup(api)
        hook("r1")
        request = FakeRequest("r1")
        result = PROMPTS.present(request)
        check(f"present: {state} {choice} -> {expected}", result == expected and request.responses == [expected],
              f"{result} {request.responses}")
        opened_call = api.calls[0]
        check(f"open: payload ({state} {choice})",
              opened_call["payload"]["session_key"] == "agent:main:joshu_sms:dm:+15550100"
              and opened_call["payload"]["timeout_seconds"] == 300.0
              and opened_call["payload"]["choices"] == ["once", "deny"]
              and opened_call["payload"]["chat_id"] == "+15550100", str(opened_call["payload"]))
        waits = [c for c in api.calls if "/wait" in c["path"]]
        check(f"wait: token header ({state} {choice})",
              all(c["headers"].get("X-Owner-Prompt-Token") == "tok-7" for c in waits) and len(waits) == 2)


def test_expired_waits_for_deadline():
    api = FakeApi()
    api.open_answer = opened()
    api.wait_answers = [{"ok": True, "state": "expired"}]
    setup(api)
    hook("r2")
    request = FakeRequest("r2", timeout_seconds=0.3)
    started = time.monotonic()
    result = PROMPTS.present(request)
    elapsed = time.monotonic() - started
    check("expired: no choice", result is None and request.responses == [], f"{result} {request.responses}")
    check("expired: returns after the deadline", elapsed >= 0.3, f"{elapsed:.2f}s")


def test_email_denies_now():
    api = FakeApi()
    api.open_answer = {"ok": True, "deny_now": True, "channel": "email"}
    setup(api, env={"HERMES_SESSION_PLATFORM": "joshu_email", "HERMES_SESSION_CHAT_ID": "thread-1"})
    hook("r3", session_key="agent:main:joshu_email:dm:thread-1")
    request = FakeRequest("r3")
    result = PROMPTS.present(request)
    check("email: deny at once", result == "deny", str(result))
    check("email: no wait call", not any("/wait" in c["path"] for c in api.calls), str(api.paths()))


def test_failed_open_raises():
    api = FakeApi()
    api.fail_open = True
    setup(api)
    hook("r4")
    try:
        PROMPTS.present(FakeRequest("r4"))
        raised = False
    except RuntimeError:
        raised = True
    check("failed open: present raises", raised)
    PROMPTS.post_approval_response(request_id="r4", choice="transport_error", surface="transport:joshu")
    check("failed open: no cancel without an owner prompt", not any(p.endswith("/cancel") for p in api.paths()))


def test_no_present_without_hook():
    api = FakeApi()
    setup(api)
    try:
        PROMPTS.present(FakeRequest("never-opened"))
        raised = False
    except RuntimeError:
        raised = True
    check("no hook: present raises", raised)


def test_other_surface_ignored():
    api = FakeApi()
    setup(api)
    PROMPTS.pre_approval_request(command="x", surface="gateway", request_id="r5")
    check("other surface: no call", api.calls == [], str(api.paths()))


def test_slack_post_and_reply():
    api = FakeApi()
    api.open_answer = {**opened(route="chat", id_=2, token="tok-2"), "channel": "slack"}
    ctx = setup(api, env={"HERMES_SESSION_PLATFORM": "slack", "HERMES_SESSION_CHAT_ID": "C1",
                          "HERMES_SESSION_THREAD_ID": "T1"})
    hook("r6", session_key="agent:main:slack:channel:W1:C1:T1")
    check("slack: posted in the chat", ctx.posts == [api.open_answer["text"]], str(ctx.posts))
    check("slack: token kept for the chat", PROMPTS.chat_tokens("slack", "C1") == ["tok-2"])
    check("slack: thread sent on open", api.calls[0]["payload"]["thread_id"] == "T1")

    sent: list[tuple] = []

    class Adapter:
        async def send(self, chat_id, text, metadata=None):
            sent.append((chat_id, text, metadata))

    class Platform:
        def __init__(self, value):
            self.value = value

    slack = Platform("slack")
    gateway = SimpleNamespace(adapters={slack: Adapter()}, _is_user_authorized=lambda source: True,
                              _thread_metadata_for_source=lambda source: {"thread_id": source.thread_id})
    source = SimpleNamespace(platform=slack, chat_id="C1", thread_id="T1")

    api.reply_answer = {"ok": True, "handled": True, "reply_text": "Done: request 2 is allowed once."}
    result = asyncio.run(PROMPTS.pre_gateway_dispatch(event=SimpleNamespace(source=source, text="YES 2"),
                                                      gateway=gateway))
    reply_call = api.calls[-1]
    check("dispatch: YES 2 skipped", result == {"action": "skip"}, str(result))
    check("dispatch: tokens of the chat sent", reply_call["payload"]["tokens"] == ["tok-2"]
          and reply_call["payload"]["text"] == "YES 2", str(reply_call["payload"]))
    check("dispatch: answer sent in the thread", sent == [("C1", "Done: request 2 is allowed once.",
                                                           {"thread_id": "T1"})], str(sent))

    api.reply_answer = {"ok": True, "handled": False}
    result = asyncio.run(PROMPTS.pre_gateway_dispatch(
        event=SimpleNamespace(source=source, text="what is the weather?"), gateway=gateway))
    check("dispatch: a question goes to the companion", result is None, str(result))

    calls = len(api.calls)
    other = SimpleNamespace(platform=slack, chat_id="C2", thread_id=None)
    result = asyncio.run(PROMPTS.pre_gateway_dispatch(event=SimpleNamespace(source=other, text="yes"),
                                                      gateway=gateway))
    check("dispatch: no tokens, no call", result is None and len(api.calls) == calls)

    unauthorized = SimpleNamespace(adapters=gateway.adapters, _is_user_authorized=lambda source: False)
    result = asyncio.run(PROMPTS.pre_gateway_dispatch(event=SimpleNamespace(source=source, text="yes"),
                                                      gateway=unauthorized))
    check("dispatch: unauthorized sender, no call", result is None and len(api.calls) == calls)

    sms = SimpleNamespace(platform=Platform("joshu_sms"), chat_id="C1", thread_id=None)
    result = asyncio.run(PROMPTS.pre_gateway_dispatch(event=SimpleNamespace(source=sms, text="yes"),
                                                      gateway=gateway))
    check("dispatch: other platform ignored", result is None and len(api.calls) == calls)

    def broken(*_a, **_kw):
        raise OSError("down")

    PROMPTS.joshu_api.request_json = broken
    result = asyncio.run(PROMPTS.pre_gateway_dispatch(event=SimpleNamespace(source=source, text="yes"),
                                                      gateway=gateway))
    check("dispatch: fails open", result is None, str(result))


def test_refused_post_cancels():
    api = FakeApi()
    api.open_answer = {**opened(route="chat", id_=3, token="tok-3"), "channel": "telegram"}
    setup(api, ctx=FakeCtx(ok=False, pending=False),
          env={"HERMES_SESSION_PLATFORM": "telegram", "HERMES_SESSION_CHAT_ID": "42"})
    hook("r7", session_key="agent:main:telegram:dm:42")
    check("refused post: cancel sent", "POST /api/owner-prompts/3/cancel" in api.paths(), str(api.paths()))
    cancel = next(c for c in api.calls if c["path"].endswith("/cancel"))
    check("refused post: cancel has token and reason", cancel["headers"].get("X-Owner-Prompt-Token") == "tok-3"
          and cancel["payload"] == {"reason": "producer_stopped"})
    check("refused post: no token kept", PROMPTS.chat_tokens("telegram", "42") == [])
    try:
        PROMPTS.present(FakeRequest("r7"))
        raised = False
    except RuntimeError:
        raised = True
    check("refused post: present raises", raised)

    api = FakeApi()
    api.open_answer = {**opened(route="chat", id_=4, token="tok-4"), "channel": "telegram"}
    setup(api, ctx=FakeCtx(ok=False, pending=True),
          env={"HERMES_SESSION_PLATFORM": "telegram", "HERMES_SESSION_CHAT_ID": "42"})
    hook("r8", session_key="agent:main:telegram:dm:42")
    check("pending post: no cancel", not any(p.endswith("/cancel") for p in api.paths()), str(api.paths()))


def test_post_approval_response():
    api = FakeApi()
    api.open_answer = opened(id_=9, token="tok-9")
    setup(api)
    hook("r9")
    PROMPTS.post_approval_response(request_id="r9", choice="once", surface="transport:joshu")
    check("response once: no cancel", not any(p.endswith("/cancel") for p in api.paths()))
    check("response: entry forgotten", "r9" not in PROMPTS._pending)

    hook("r10")
    PROMPTS.post_approval_response(request_id="r10", choice="transport_timeout", surface="transport:joshu")
    check("response transport_timeout: cancel", "POST /api/owner-prompts/9/cancel" in api.paths(), str(api.paths()))


def main() -> int:
    test_register()
    test_choices()
    test_expired_waits_for_deadline()
    test_email_denies_now()
    test_failed_open_raises()
    test_no_present_without_hook()
    test_other_surface_ignored()
    test_slack_post_and_reply()
    test_refused_post_cancels()
    test_post_approval_response()
    if failures:
        print(f"\n{len(failures)} failure(s)")
        return 1
    print("\nall owner prompt plugin tests passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
