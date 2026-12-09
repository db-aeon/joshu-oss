#!/usr/bin/env python3
"""Tests: Hermes plugin joshu-browser-handoff (change handoff-owner-sign, issue #389).

- Hook pre_llm_call keeps the start of an owner turn for each Hermes session, and forgets it
  when a turn starts without a message of the owner (cron job, Kanban worker, subagent).
- browser_handoff_complete sends that start as ownerTurnAt, which the model cannot set.
- browser_handoff_cancel calls the cancel route.

Runs without Hermes and without Joshu: the HTTP helper is replaced. Usage: npm run test:browser-handoff-plugin
"""

from __future__ import annotations

import datetime
import importlib.util
import json
import os
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PLUGIN = ROOT / ".hermes/plugins/joshu-browser-handoff"
spec = importlib.util.spec_from_file_location("joshu_browser_handoff", PLUGIN / "__init__.py",
                                              submodule_search_locations=[str(PLUGIN)])
plugin = importlib.util.module_from_spec(spec)
sys.modules["joshu_browser_handoff"] = plugin
spec.loader.exec_module(plugin)
tools = sys.modules["joshu_browser_handoff.tools"]

calls: list[tuple[str, dict]] = []


def fake_post(path: str, body: dict):
    calls.append((path, body))
    return 200, {"handoff": {"status": "completed"}}


tools._post_json = fake_post
os.environ.pop("HERMES_KANBAN_TASK", None)


def complete(session_id: str, **args) -> dict:
    calls.clear()
    out = json.loads(tools.browser_handoff_complete(args, session_id=session_id))
    assert out["ok"] is True, out
    assert len(calls) == 1, calls
    return calls[0][1]


# A turn that the owner started: the completion carries its start.
before = time.time()
tools.pre_llm_call(session_id="s1", platform="joshu_sms", user_message="I'm done")
body = complete("s1", handoff_id="h1")
assert calls[0][0] == "/api/browser-handoff/h1/complete-confirmed"
started = datetime.datetime.fromisoformat(body["ownerTurnAt"].replace("Z", "+00:00")).timestamp()
assert before - 1 <= started <= time.time() + 1, body

# Without a handoff id, the call without an id carries it too.
body = complete("s1")
assert calls[0][0] == "/api/browser-handoff/complete-pending-confirmed"
assert body["hermesSessionKey"] == "s1" and "ownerTurnAt" in body, body

# A session with no owner turn sends no start, so Joshu refuses the completion.
assert "ownerTurnAt" not in complete("other", handoff_id="h1")

# Turns that no owner message started do not count, and they clear an older owner turn.
for kwargs in (
    {"platform": "cron", "user_message": "run the job"},
    {"platform": "kanban", "user_message": "work the task"},
    {"platform": "api_server", "user_message": "sub task", "parent_session_id": "parent"},
    {"platform": "api_server", "user_message": ""},
):
    tools.pre_llm_call(session_id="s1", platform="joshu_sms", user_message="hi")
    tools.pre_llm_call(session_id="s1", **kwargs)
    assert "ownerTurnAt" not in complete("s1", handoff_id="h1"), kwargs

os.environ["HERMES_KANBAN_TASK"] = "t_1"
tools.pre_llm_call(session_id="w1", platform="api_server", user_message="task")
assert "ownerTurnAt" not in complete("w1", handoff_id="h1"), "a Kanban worker has no owner turn"
os.environ.pop("HERMES_KANBAN_TASK", None)

# The model cannot pass the start as an argument.
tools.pre_llm_call(session_id="s2", platform="cron", user_message="x")
assert "ownerTurnAt" not in complete("s2", handoff_id="h1", ownerTurnAt="2099-01-01T00:00:00Z")

# The map stays small.
for i in range(tools._OWNER_TURNS_MAX + 20):
    tools.pre_llm_call(session_id=f"bulk{i}", platform="telegram", user_message="hi")
assert len(tools._OWNER_TURNS) == tools._OWNER_TURNS_MAX

# browser_handoff_cancel calls the cancel route.
calls.clear()
out = json.loads(tools.browser_handoff_cancel({"handoff_id": "h9"}))
assert out["ok"] is True and calls == [("/api/browser-handoff/h9/cancel", {})], calls
assert json.loads(tools.browser_handoff_cancel({}))["ok"] is False


class Ctx:
    def __init__(self):
        self.tools: list[str] = []
        self.hooks: list[str] = []

    def register_tool(self, name, **_kwargs):
        self.tools.append(name)

    def register_hook(self, name, _fn):
        self.hooks.append(name)


ctx = Ctx()
plugin.register(ctx)
assert "browser_handoff_cancel" in ctx.tools and "pre_llm_call" in ctx.hooks, (ctx.tools, ctx.hooks)

print("browser-handoff plugin: ok")
