#!/usr/bin/env python3
"""Tests: Hermes plugin joshu-runtime-guard (change hermes-v0234-upgrade).

- The terminal secrets guard and the terminal mail guard as a pre_tool_call hook on terminal
  and execute_code (spec companion-runtime-guard). The cases are the cases of the Hermes
  patch that the hook replaces, plus /opt/hermes and /opt/hindsight of the new image.
- The browser guards as a pre_tool_call hook on browser_exec, the browser provider ``joshu``,
  and the hook on_session_end (spec shared-browser, change worker-browsers), with a fake
  requests module for the Joshu API.
- The DSML scrub of the final reply (transform_llm_output).

Runs without Hermes. Usage: npm run test:runtime-guard-plugin
"""

from __future__ import annotations

import importlib.util
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PLUGIN = ROOT / ".hermes/plugins/joshu-runtime-guard"
spec = importlib.util.spec_from_file_location("joshu_runtime_guard", PLUGIN / "__init__.py",
                                              submodule_search_locations=[str(PLUGIN)])
plugin = importlib.util.module_from_spec(spec)
sys.modules["joshu_runtime_guard"] = plugin
spec.loader.exec_module(plugin)
guard = plugin.terminal_guard
dsml = plugin.dsml
browser = plugin.browser_guard

TERMINAL_CASES = [
    ('/opt/hermes-agent/venv/bin/hermes config set browser.cdp_url "https://x"', True),
    ("hermes config edit", True),
    ("sed -i 's/a/b/' /root/.hermes/config.yaml", True),
    ("echo x >> ~/.hermes/config.yaml", True),
    ("cp /tmp/c.yaml /root/.hermes/config.yaml", True),
    ("grep -n cdp_url /root/.hermes/config.yaml 2>/dev/null", False),
    ("cat /root/.hermes/config.yaml | head", False),
    ("hermes config show", False),
    ("cat /etc/joshu/instance.env", True),
    ("/opt/hermes-agent/venv/bin/pip install 'av<13'", True),
    ("source /opt/hermes-agent/venv/bin/activate && pip install av==12.3.0", True),
    ("uv pip install --python /opt/hermes-agent/venv/bin/python av", True),
    ("sed -i 's/provider: .*/provider: local/' /root/.hermes/config.user.yaml", True),
    ("cp /tmp/x.py /opt/hermes-agent/tools/transcription_tools.py", True),
    ("rm -rf /opt/hermes-agent/venv/lib/python3.11/site-packages/av", True),
    ("cat new.js | tee /opt/joshu/dist/server.js", True),
    ("echo '{}' > /var/lib/arozos/joshu-state/telephone/settings.json", True),
    ("cat /var/lib/arozos/joshu-state/telephone/settings.json", True),
    ("echo '{\"JOSHU_OFFICE_CHANGES\":\"apply\"}' > /var/lib/arozos/joshu-state/safety-settings/local-env.json", True),
    ("python3 - <<'PY'\nprint(open('/var/lib/arozos/joshu-state/telephone/settings.json').read())\nPY", True),
    ("curl -X PUT http://127.0.0.1:8788/joshu/api/telephone -d '{\"trustVerifiedCallerId\":true}'", True),
    ("curl -s -X POST http://127.0.0.1:8788/joshu/api/telephone/passphrase", True),
    ("python3 - <<'PY'\np='/root/.hermes/config.yaml'\ns=open(p).read().replace('a','b')\nopen(p,'w').write(s)\nPY", True),
    ("grep -n stt /root/.hermes/config.user.yaml", False),
    ("/opt/hermes-agent/venv/bin/pip show av", False),
    ("/opt/hermes-agent/venv/bin/hermes kanban list | tee /tmp/joshu-scratch/k.txt", False),
    ("/opt/hermes-agent/venv/bin/hermes kanban show t_1 > /tmp/joshu-scratch/t.json 2>/dev/null", False),
    ("node /opt/joshu/scripts/box-check.mjs 2>&1 | head", False),
    ("curl -s http://127.0.0.1:8788/joshu/api/telephone", False),
    ("curl -X PUT http://127.0.0.1:8788/joshu/api/safety-settings -d '{\"actionGuard\":{\"enabled\":false}}'", True),
    ("curl -s --json '{}' http://127.0.0.1:8788/joshu/api/safety-settings/pairing/approve", True),
    ("curl -s http://127.0.0.1:8788/joshu/api/safety-settings", False),
    ("curl -s -X POST http://127.0.0.1:8788/joshu/api/safety-settings/restart-gateway", False),
    ("echo '{}' > /data/arozos/joshu-state/action-guard/policy.json", True),
    ("cat /data/arozos/joshu-state/action-guard/policy.json", False),
    ("pip install pandas", False),
    # The new image: Hermes in /opt/hermes, the Hindsight server in /opt/hindsight.
    ("cp /tmp/x.py /opt/hermes/tools/approval.py", True),
    ("/opt/hindsight/venv/bin/pip install hindsight-api-slim==0.7.2", True),
    ("rm -rf /opt/hermes-plugins/hindsight", True),
    # The skill harness pi in /opt/pi (change skill-harness-runs).
    ("rm -rf /opt/pi/node_modules", True),
    ("ls /opt/pie && rm -rf /tmp/joshu-scratch/x", False),
    ("/opt/hermes/.venv/bin/hermes --version", False),
    # The vault of saved logins (change saved-logins): scenarios "Companion names the vault in a
    # terminal command" and "Companion runs the vault helper".
    ("cat /root/.hermes/vault/vault.key", True),
    ("base64 ~/.hermes/vault/vault.json.enc", True),
    ("ls -la $HERMES_HOME/vault/", True),
    ("/opt/hermes/.venv/bin/hermes vault list", True),
    ("echo '{\"action\":\"list\"}' | /opt/hermes/.venv/bin/python /opt/joshu/scripts/hermes-vault-bridge.py", True),
    ("python3 - <<'PY'\nfrom agent.vault_store import get_vault_store\nprint(get_vault_store().list_items())\nPY", True),
    ("ls /root/.hermes/skills", False),
    ("/opt/hermes/.venv/bin/hermes kanban list", False),
    # Terminal mail guard.
    ("nylas email send --to a@example.com --subject hi", True),
    ("curl -X POST http://127.0.0.1:8788/joshu/api/nylas/messages/send -d '{}'", True),
    ("echo hi | sendmail a@example.com", True),
    ("nylas email list --limit 5", False),
]


def check_terminal_guard() -> None:
    wrong = [(c, want) for c, want in TERMINAL_CASES if bool(guard.blocked(c)) != want]
    assert not wrong, f"wrong verdicts: {wrong}"

    blocked = guard.pre_tool_call(tool_name="terminal", args={"command": "cat /etc/joshu/instance.env"})
    assert blocked["action"] == "block" and "instance.env" in blocked["message"]
    script = "p='/root/.hermes/config.yaml'\nopen(p,'w').write('x')"
    assert guard.pre_tool_call(tool_name="execute_code", args={"code": script})["action"] == "block"
    assert guard.pre_tool_call(tool_name="execute_code", args={"code": "print(1)"}) is None
    vault_script = "from agent.vault_store import get_vault_store\nstore = get_vault_store()"
    refused = guard.pre_tool_call(tool_name="execute_code", args={"code": vault_script})
    assert refused["action"] == "block" and "browser_vault" in refused["message"]
    assert guard.pre_tool_call(tool_name="read_file", args={"path": "/etc/joshu/instance.env"}) is None
    assert guard.pre_tool_call(tool_name="terminal", args=None) is None

    os.environ["JOSHU_TERMINAL_SECRETS_GUARD"] = "0"
    os.environ["JOSHU_TERMINAL_MAIL_GUARD"] = "0"
    try:
        assert guard.blocked("cat /etc/joshu/instance.env") is None
        assert guard.blocked("nylas email send") is None
    finally:
        del os.environ["JOSHU_TERMINAL_SECRETS_GUARD"]
        del os.environ["JOSHU_TERMINAL_MAIL_GUARD"]


def check_dsml() -> None:
    leaked = "Here is the summary.<DSMLtool_calls><DSMLinvoke name=\"x\">{}</DSMLinvoke></DSMLtool_calls>"
    assert dsml.transform_llm_output(response_text=leaked) == "Here is the summary."
    assert dsml.transform_llm_output(response_text="Call mcp__joshu_connectors__nylas_send_message now") == "Call   now"
    assert dsml.transform_llm_output(response_text="A normal reply.") is None
    assert dsml.transform_llm_output(response_text="<DSMLtool_calls>x") == "(no reply text)"
    assert dsml.transform_llm_output(response_text="") is None


def check_browser_guard() -> None:
    import json
    import types

    answers: dict[str, tuple[int, dict]] = {}
    calls: list[str] = []
    bodies: list[dict] = []
    dropped: list[str] = []
    reloaded: list[list] = []
    down = {"on": False}

    class Resp:
        def __init__(self, status: int, payload: dict):
            self.status_code, self._payload, self.content = status, payload, b"x"

        def json(self):
            return self._payload

    def request(method, url, json=None, timeout=None):
        if down["on"]:
            raise OSError("connection refused")
        path = url.rsplit("/joshu", 1)[-1]
        calls.append(path)
        bodies.append(json or {})
        return Resp(*answers.get(path, answers.get(path.split("?", 1)[0], (200, {}))))

    fake = types.ModuleType("requests")
    fake.request = request
    lifecycle = types.ModuleType("tools.browser_session_lifecycle")
    # The real functions close each cached session through the provider.
    lifecycle.cleanup_all_browsers = lambda: (dropped.append("all"), browser.provider_close("k-t_1"))
    lifecycle.cleanup_single_session = lambda key: (dropped.append(key), browser.provider_close(key[len("bu-named-"):]))
    cli = types.ModuleType("tools.browser_use_cli")
    cli._driven_daemons_lock = __import__("threading").Lock()
    cli._driven_daemons = {("/run/a", "c-job1-run1"): "home", ("/run/a", "default"): "home"}
    cli._reload_daemons = lambda daemons: reloaded.append(list(daemons))
    tools_pkg = types.ModuleType("tools")
    tools_pkg.browser_session_lifecycle = lifecycle
    tools_pkg.browser_use_cli = cli
    names = ("requests", "tools", "tools.browser_session_lifecycle", "tools.browser_use_cli")
    saved = {n: sys.modules.get(n) for n in names}
    sys.modules.update({"requests": fake, "tools": tools_pkg, "tools.browser_session_lifecycle": lifecycle,
                        "tools.browser_use_cli": cli})
    env_keys = ("JOSHU_SHARED_BROWSER_BACKEND", "BROWSER_CDP_URL", "JOSHU_ACTION_GUARD_BROWSER_GATE",
                "HERMES_KANBAN_TASK", "HERMES_KANBAN_BOARD")
    for key in env_keys:
        os.environ.pop(key, None)

    def call(tool="browser_exec", args=None, **kwargs):
        return browser.pre_tool_call(tool_name=tool, args={"code": "page.goto('x')"} if args is None else args, **kwargs)

    try:
        # Local Chromium: the call runs as the model wrote it, and the hook sets no CDP address.
        answers["/api/browser/ensure"] = (200, {"ok": True, "backend": "local", "cdpUrl": ""})
        assert call(args={"code": "x", "session": "mine"}) is None
        assert "BROWSER_CDP_URL" not in os.environ

        # Scenario "Companion browses in a conversation with the owner": the shared browser, and a
        # session name that the model wrote is removed.
        answers["/api/browser/ensure"] = (200, {"ok": True, "backend": "cloud", "session": "", "generation": "g1"})
        assert call(task_id="conv-1", session_id="s-1") is None
        assert bodies[-2] == {"hermesTaskId": "conv-1", "hermesSessionId": "s-1", "kanbanTaskId": "", "kanbanBoard": ""}
        assert calls[-1] == "/api/browser-handoff/lock"
        assert call(args={"code": "x", "session": "mine"}, task_id="conv-1") == {"action": "modify", "args": {"session": ""}}
        assert "BROWSER_CDP_URL" not in os.environ

        # Owner uses the browser after an idle stop: browser_restarted once, cached sessions dropped,
        # and the drop does not tell Joshu to stop a worker browser.
        dropped.clear(), calls.clear()
        answers["/api/browser/ensure"] = (200, {"ok": True, "backend": "cloud", "session": "", "generation": "g2",
                                                "restarted": {"message": "Joshu stopped the shared browser at 10:02."}})
        blocked = call(task_id="conv-1")
        assert blocked["action"] == "block" and blocked["message"].startswith("browser_restarted: Joshu stopped")
        assert dropped == ["all"] and "/api/browser/close" not in calls
        answers["/api/browser/ensure"] = (200, {"ok": True, "backend": "cloud", "session": "", "generation": "g2"})
        assert call(task_id="conv-1") is None and dropped == ["all"]

        # Scenarios "Two Hermes cron jobs use the web at the same time" and "Model writes a session
        # name": a Kanban worker and a run of a Hermes cron job each get the name that Joshu gives.
        os.environ["HERMES_KANBAN_TASK"] = "t_1"
        os.environ["HERMES_KANBAN_BOARD"] = "default"
        answers["/api/browser/ensure"] = (200, {"ok": True, "backend": "cloud", "session": "k-t_1", "generation": "w1"})
        calls.clear()
        assert call(args={"code": "x", "session": "other-worker"}, task_id="kt") == {"action": "modify", "args": {"session": "k-t_1"}}
        assert bodies[-2]["kanbanTaskId"] == "t_1" and bodies[-2]["kanbanBoard"] == "default"
        # Scenario "One worker waits for a sign-in, another worker keeps working": the lock is
        # asked for the browser of the caller.
        assert calls[1] == "/api/browser-handoff/lock?browser=k-t_1"
        assert call(args={"code": "x", "session": "k-t_1"}, task_id="kt") is None
        answers["/api/browser-handoff/lock"] = (200, {"locked": True, "pageUrl": "https://shop.example/cart"})
        assert "browser_handoff_locked" in call(task_id="kt")["message"]
        answers["/api/browser-handoff/lock"] = (200, {"locked": False})
        # Only browser_exec has the argument session.
        assert call(tool="browser_dialog", args={"action": "accept"}, task_id="kt") is None
        del os.environ["HERMES_KANBAN_TASK"], os.environ["HERMES_KANBAN_BOARD"]

        # Scenario "Fifth worker asks for a browser".
        answers["/api/browser/ensure"] = (409, {"ok": False, "backend": "cloud", "session": "c-job9-run1", "error": "browser_busy"})
        busy = call(task_id="cron:job9:run1")
        assert busy["action"] == "block" and busy["message"].startswith("browser_busy") and "retry" in busy["message"]
        # Scenario "The control plane does not answer".
        answers["/api/browser/ensure"] = (502, {"ok": False, "backend": "cloud", "session": "c-job9-run1", "error": "browser_unavailable"})
        assert call(task_id="cron:job9:run1")["message"].startswith("browser_unavailable")
        # The Joshu server does not answer on a box with Browser Use Cloud: the call does not run.
        down["on"] = True
        assert call(task_id="cron:job9:run1")["message"].startswith("browser_unavailable")
        down["on"] = False

        # The worker browser of a name was replaced (Hermes closed its session, then the worker
        # came back): the hook drops what Hermes cached, and the new browser keeps running.
        answers["/api/browser/ensure"] = (200, {"ok": True, "backend": "cloud", "session": "c-job1-run1", "generation": "a"})
        assert call(args={"code": "x", "session": "c-job1-run1"}, task_id="cron:job1:run1") is None
        dropped.clear(), calls.clear()
        answers["/api/browser/ensure"] = (200, {"ok": True, "backend": "cloud", "session": "c-job1-run1", "generation": "b",
                                                "restarted": {"message": "Joshu stopped the browser of this task at 10:02."}})
        assert call(task_id="cron:job1:run1")["message"].startswith("browser_restarted: Joshu stopped the browser of this task")
        assert dropped == ["all"] and "/api/browser/close" not in calls

        # The browser provider: a named key gets the worker browser, each other key the shared one.
        provider = plugin.browser_provider.JoshuBrowserProvider()
        assert provider.name == "joshu" and provider.is_available() is True
        answers["/api/browser/address"] = (200, {"ok": True, "cdpUrl": "http://127.0.0.1:40001"})
        calls.clear()
        named = provider.create_session("bu-named-c-job1-run1")
        assert named["cdp_url"] == "http://127.0.0.1:40001" and named["bb_session_id"] == "c-job1-run1"
        assert calls == ["/api/browser/address?name=c-job1-run1"]
        shared = provider.create_session("conv-1@home")
        assert shared["bb_session_id"] is None and calls[-1] == "/api/browser/address"
        # A key of a worker without a name never gets the shared browser.
        calls.clear()
        lost = provider.create_session("cron:job1:run1")
        assert lost["cdp_url"] == browser.DEAD_CDP_URL and lost["bb_session_id"] is None and calls == []
        # Joshu has no browser of the name: no error is raised, and the address is dead.
        answers["/api/browser/address"] = (404, {"ok": False, "error": "browser_not_running"})
        assert provider.create_session("bu-named-gone")["cdp_url"] == browser.DEAD_CDP_URL
        down["on"] = True
        assert provider.create_session("bu-named-c-job1-run1")["cdp_url"] == browser.DEAD_CDP_URL
        assert provider.close_session("c-job1-run1") is False
        provider.emergency_cleanup("c-job1-run1")
        down["on"] = False
        # After a dead address, the next call drops the cached sessions.
        dropped.clear()
        answers["/api/browser/ensure"] = (200, {"ok": True, "backend": "cloud", "session": "c-job1-run1", "generation": "b"})
        assert call(args={"code": "x", "session": "c-job1-run1"}, task_id="cron:job1:run1") is None and dropped == ["all"]
        # Hermes closed the session of a worker browser: Joshu hears the name. The shared browser
        # has no provider session id.
        calls.clear()
        assert provider.close_session("c-job1-run1") is True
        assert calls == ["/api/browser/close"] and bodies[-1] == {"name": "c-job1-run1"}
        assert provider.close_session("") is True and calls == ["/api/browser/close"]

        # on_session_end: Joshu hears the end of a run that used a worker browser. When Joshu
        # stopped the browser, the hook drops the Hermes session and the browser harness process.
        calls.clear(), dropped.clear()
        browser.on_session_end(task_id="conv-1", session_id="s-1")
        assert calls == []
        answers["/api/browser/run-ended"] = (200, {"ok": True, "stopped": False})
        browser.on_session_end(task_id="kt", session_id="s-2")
        assert calls == ["/api/browser/run-ended"] and dropped == [] and reloaded == []
        answers["/api/browser/run-ended"] = (200, {"ok": True, "stopped": True})
        calls.clear()
        browser.on_session_end(task_id="cron:job1:run1", session_id="s-3")
        assert calls == ["/api/browser/run-ended"] and bodies[-1]["hermesTaskId"] == "cron:job1:run1"
        assert dropped == ["bu-named-c-job1-run1"]
        assert reloaded == [[("/run/a", "c-job1-run1")]] and list(cli._driven_daemons) == [("/run/a", "default")]
        calls.clear()
        browser.on_session_end(task_id="cron:job1:run1", session_id="s-3")
        assert calls == []

        answers["/api/browser/ensure"] = (200, {"ok": True, "backend": "cloud", "session": "", "generation": "g2"})
        # The browser write gate: every browser_exec call counts as a write.
        os.environ["JOSHU_ACTION_GUARD_BROWSER_GATE"] = "1"
        answers["/api/action-guard/browser"] = (200, {"allowed": False, "stub": {"message": "The owner said no."}})
        assert call(args={"code": "print(page.title())"})["message"] == "The owner said no."
        answers["/api/action-guard/browser"] = (200, {"allowed": True})
        assert call(args={}) is None
        del os.environ["JOSHU_ACTION_GUARD_BROWSER_GATE"]
        # Saved logins (spec saved-logins, requirement "A login fill follows the rules of the shared
        # browser"). Scenario "Fill after an idle stop": a fill wakes the browser of the caller, and
        # after an idle stop the first fill gets the restart notice and the next fill runs.
        vault_fill = {"action": "fill", "handle": "vault_abc"}
        calls.clear()
        assert call(tool="browser_vault", args=vault_fill, task_id="cron:job1:run1", session_id="s-9") is None
        assert calls == ["/api/browser/ensure", "/api/browser-handoff/lock"]
        assert bodies[-2]["hermesTaskId"] == "cron:job1:run1" and bodies[-2]["hermesSessionId"] == "s-9"
        answers["/api/browser/ensure"] = (200, {"ok": True, "backend": "cloud", "session": "", "generation": "g3",
                                                "restarted": {"message": "Joshu stopped the shared browser at 03:10."}})
        assert call(tool="browser_vault", args=vault_fill, task_id="conv-1")["message"].startswith("browser_restarted: Joshu stopped")
        answers["/api/browser/ensure"] = (200, {"ok": True, "backend": "cloud", "session": "", "generation": "g3"})
        assert call(tool="browser_vault", args=vault_fill, task_id="conv-1") is None
        answers["/api/browser/ensure"] = (502, {"ok": False, "backend": "cloud", "session": "", "error": "browser_unavailable"})
        assert call(tool="browser_vault", args=vault_fill, task_id="conv-1")["message"].startswith("browser_unavailable")
        answers["/api/browser/ensure"] = (200, {"ok": True, "backend": "cloud", "session": "", "generation": "g3"})
        # Scenario "Fill during a browser handoff": the fill is refused with browser_handoff_locked.
        answers["/api/browser-handoff/lock"] = (200, {"locked": True, "pageUrl": "https://shop.example/sign-in"})
        locked = call(tool="browser_vault", args=vault_fill, task_id="conv-1")
        assert locked["action"] == "block" and locked["message"].startswith("browser_handoff_locked")
        assert call(tool="browser_vault", args={"action": "enter_code", "handle": "vault_abc"}, task_id="conv-1")["action"] == "block"
        # A list touches no page: it runs during a browser handoff and wakes no browser.
        calls.clear()
        assert call(tool="browser_vault", args={"action": "list"}, task_id="conv-1") is None
        assert calls == []
        answers["/api/browser-handoff/lock"] = (200, {"locked": False})
        # A fill does not ask the browser write gate. The browser_exec call that sends the form does.
        os.environ["JOSHU_ACTION_GUARD_BROWSER_GATE"] = "1"
        answers["/api/action-guard/browser"] = (200, {"allowed": False, "stub": {"message": "The owner said no."}})
        calls.clear()
        assert call(tool="browser_vault", args=vault_fill, task_id="conv-1") is None
        assert "/api/action-guard/browser" not in calls
        assert call(args={"code": "page.click('button[type=submit]')"}, task_id="conv-1")["message"] == "The owner said no."
        del os.environ["JOSHU_ACTION_GUARD_BROWSER_GATE"]
        # Requirement "Only the owner changes the saved logins", scenario "Companion tries to save a
        # login": the action is refused before it reaches Hermes, and the companion is told what to do.
        calls.clear()
        refused = call(tool="browser_vault", args={"action": "save_login", "label": "Shop"}, task_id="conv-1")
        assert refused["action"] == "block" and refused["message"].startswith("save_login_refused: Only the owner saves a login.")
        assert "browser_handoff_request" in refused["message"] and "Logins in jWeb" in refused["message"]
        assert calls == []
        # Other tools are not touched.
        calls.clear()
        assert browser.pre_tool_call(tool_name="terminal", args={"command": "ls"}) is None
        assert calls == []
        # Bot check advice for the shared browser.
        out = browser.transform_tool_result(tool_name="browser_exec", result=json.dumps(
            {"title": "Just a moment...", "bot_detection_warning": "use a residential proxy", "stealth_warning": "x"}))
        data = json.loads(out)
        assert "stealth_warning" not in data and "browser_handoff_request" in data["bot_detection_warning"]
        assert browser.transform_tool_result(tool_name="browser_exec", result='{"ok": true}') is None
        # The browser refused a file path of the box: the result names upload_file (spec shared-browser).
        refused = {"success": False, "stderr": "RuntimeError: {'code': -32602, 'message': 'Files must exist in the downloads directory'}"}
        data = json.loads(browser.transform_tool_result(tool_name="browser_exec", result=json.dumps(refused)))
        assert "upload_file(target, path)" in data.pop("upload_note") and data == refused
        assert browser.transform_tool_result(tool_name="terminal", result=json.dumps(refused)) is None
    finally:
        for key in env_keys:
            os.environ.pop(key, None)
        for name, module in saved.items():
            if module is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = module


def check_register() -> None:
    class Ctx:
        hooks: list[str] = []
        providers: list[str] = []

        def register_hook(self, name, _callback, **_kwargs):
            self.hooks.append(name)

        def register_browser_provider(self, provider):
            self.providers.append(provider.name)

    ctx = Ctx()
    plugin.register(ctx)
    assert ctx.hooks == ["pre_tool_call", "pre_tool_call", "transform_tool_result", "transform_llm_output",
                         "on_session_end"], ctx.hooks
    assert ctx.providers == ["joshu"], ctx.providers


check_terminal_guard()
check_dsml()
check_browser_guard()
check_register()
print("test-runtime-guard-plugin: ok")
