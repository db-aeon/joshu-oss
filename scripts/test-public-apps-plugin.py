#!/usr/bin/env python3
"""Unit tests of Hermes plugin joshu-public-apps (change public-apps, task 7.1).

A fake Joshu API on localhost lets the test run without Hermes and without a box. Covered: the
plugin registers the eight tools in toolset joshu-public-apps; each tool calls its route with the
key of the Hermes gateway; public_app_publish sends the session of the tool call, waits in steps
until the owner answered, and returns the passcode of the answer; a refusal and an API that does
not answer come back as ok=false with the reason; no tool writes to stdout.

Usage: python3 scripts/test-public-apps-plugin.py
"""

from __future__ import annotations

import contextlib
import importlib.util
import io
import json
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PLUGIN = ROOT / ".hermes/plugins/joshu-public-apps"

CALLS: list[dict] = []
# path -> list of (status, body) answers, used in order; the last one repeats.
ANSWERS: dict[str, list[tuple[int, dict]]] = {}


class FakeApi(BaseHTTPRequestHandler):
    def _handle(self) -> None:
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length).decode("utf-8") if length else ""
        CALLS.append({
            "method": self.command,
            "path": self.path,
            "auth": self.headers.get("Authorization"),
            "body": json.loads(raw) if raw else None,
        })
        answers = ANSWERS.get(f"{self.command} {self.path}") or [(404, {"ok": False, "error": "no such route in the fake"})]
        status, body = answers.pop(0) if len(answers) > 1 else answers[0]
        data = json.dumps(body).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    do_GET = do_POST = do_DELETE = _handle

    def log_message(self, *_args) -> None:  # keep the test output clean
        return


def load_plugin():
    spec = importlib.util.spec_from_file_location("joshu_public_apps", PLUGIN / "__init__.py",
                                                  submodule_search_locations=[str(PLUGIN)])
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules["joshu_public_apps"] = module
    spec.loader.exec_module(module)
    return module


class Ctx:
    def __init__(self) -> None:
        self.tools: dict[str, dict] = {}

    def register_tool(self, name, toolset, schema, handler, emoji=None, **_kwargs) -> None:
        self.tools[name] = {"toolset": toolset, "schema": schema, "handler": handler}


def main() -> None:
    server = ThreadingHTTPServer(("127.0.0.1", 0), FakeApi)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    os.environ["JOSHU_API_BASE_URL"] = f"http://127.0.0.1:{server.server_address[1]}/joshu"
    os.environ["HERMES_API_KEY"] = "gateway-key"

    plugin = load_plugin()
    ctx = Ctx()
    stdout = io.StringIO()
    with contextlib.redirect_stdout(stdout):
        plugin.register(ctx)

        names = ["public_app_create", "public_app_restart", "public_app_preview_link", "public_app_publish",
                 "public_app_status", "public_app_offline", "public_app_delete", "public_app_rename"]
        assert sorted(ctx.tools) == sorted(names), sorted(ctx.tools)
        declared = [line.strip()[2:] for line in (PLUGIN / "plugin.yaml").read_text().splitlines() if line.strip().startswith("- ")]
        assert sorted(declared) == sorted(names), "plugin.yaml lists the same eight tools"
        for name, tool in ctx.tools.items():
            assert tool["toolset"] == "joshu-public-apps"
            assert tool["schema"]["name"] == name
            assert tool["schema"]["parameters"]["type"] == "object"
        # No tool sets a public app online by itself, and none makes a new passcode.
        assert not any("online" in name or "passcode" in name for name in ctx.tools)
        assert ctx.tools["public_app_publish"]["schema"]["parameters"]["required"] == ["name", "access"]

        def call(name: str, args: dict, **kwargs) -> dict:
            return json.loads(ctx.tools[name]["handler"](args, **kwargs))

        # Create, restart, preview link, status, offline, delete: one route each, with the key.
        ANSWERS["POST /joshu/api/public-apps"] = [(200, {"ok": True, "app": {"name": "pallets"}, "rules": ["r"]})]
        ANSWERS["POST /joshu/api/public-apps/pallets/restart"] = [(200, {"ok": True, "answers": False, "output": "boom"})]
        ANSWERS["POST /joshu/api/public-apps/pallets/preview-link"] = [(200, {"ok": True, "preview_link": "https://x/?__joshu_preview=t"})]
        ANSWERS["GET /joshu/api/public-apps"] = [(200, {"ok": True, "apps": []})]
        ANSWERS["GET /joshu/api/public-apps/pallets"] = [(200, {"ok": True, "app": {"name": "pallets", "state": "preview"}})]
        ANSWERS["POST /joshu/api/public-apps/pallets/offline"] = [(200, {"ok": True, "app": {"state": "offline"}})]
        ANSWERS["DELETE /joshu/api/public-apps/pallets"] = [(200, {"ok": True, "deleted": "pallets"})]

        assert call("public_app_create", {"name": " Pallets "})["rules"] == ["r"]
        assert CALLS[-1] == {"method": "POST", "path": "/joshu/api/public-apps", "auth": "Bearer gateway-key", "body": {"name": "pallets", "session_id": ""}}
        call("public_app_create", {"name": "pallets", "title": " Pallet calculator "}, session_id="jchat-1")
        assert CALLS[-1]["body"] == {"name": "pallets", "title": "Pallet calculator", "session_id": "jchat-1"}
        ANSWERS["POST /joshu/api/public-apps/pallets/title"] = [(200, {"ok": True, "app": {"title": "Pallets"}})]
        assert call("public_app_rename", {"name": "pallets", "title": "Pallets"})["app"]["title"] == "Pallets"
        assert CALLS[-1]["body"] == {"title": "Pallets"}
        assert call("public_app_restart", {"name": "pallets"})["output"] == "boom"
        assert call("public_app_preview_link", {"name": "pallets"})["preview_link"].startswith("https://")
        assert call("public_app_status", {})["apps"] == []
        assert CALLS[-1]["path"] == "/joshu/api/public-apps"
        assert call("public_app_status", {"name": "pallets"})["app"]["state"] == "preview"
        assert call("public_app_offline", {"name": "pallets"})["app"]["state"] == "offline"
        assert call("public_app_delete", {"name": "pallets"})["deleted"] == "pallets"
        assert CALLS[-1]["method"] == "DELETE"
        assert all(c["auth"] == "Bearer gateway-key" for c in CALLS)

        # A tool that needs a name asks for it and calls nothing.
        before = len(CALLS)
        for name in ("public_app_create", "public_app_restart", "public_app_preview_link", "public_app_publish",
                     "public_app_offline", "public_app_delete", "public_app_rename"):
            assert call(name, {}) == {"ok": False, "error": "name is required"}, name
        assert len(CALLS) == before
        # A name cannot leave its place in the path.
        call("public_app_status", {"name": "../owner-prompts/1"})
        assert CALLS[-1]["path"] == "/joshu/api/public-apps/..%2Fowner-prompts%2F1"

        # Publish: the tool sends the session, waits in steps, and returns the passcode of the answer.
        ANSWERS["POST /joshu/api/public-apps/pallets/publish"] = [
            (200, {"ok": True, "online": False, "waiting_for_owner": True, "prompt_id": 7}),
        ]
        ANSWERS["GET /joshu/api/public-apps/pallets/publish/7/wait"] = [
            (200, {"ok": True, "online": False, "waiting_for_owner": True, "prompt_id": 7}),
            (200, {"ok": True, "online": True, "address": "https://maya-pallets.box.joshu.me", "passcode": "harbor-lamp-42"}),
        ]
        before = len(CALLS)
        result = call("public_app_publish", {"name": "pallets", "access": "passcode"},
                      session_id="jchat-1", gateway_session_key="agent:main:local:dm:jchat-1")
        assert result["online"] is True and result["passcode"] == "harbor-lamp-42"
        publish_calls = CALLS[before:]
        assert publish_calls[0]["body"] == {"access": "passcode", "session_key": "agent:main:local:dm:jchat-1", "session_id": "jchat-1"}
        assert [c["path"] for c in publish_calls[1:]] == ["/joshu/api/public-apps/pallets/publish/7/wait"] * 2

        # The owner said no: online=false with the reason, and no more waiting.
        ANSWERS["POST /joshu/api/public-apps/pallets/publish"] = [
            (200, {"ok": True, "online": False, "waiting_for_owner": False, "reason": "denied", "note": "The owner said no."}),
        ]
        before = len(CALLS)
        result = call("public_app_publish", {"name": "pallets", "access": "anyone"})
        assert result["online"] is False and result["reason"] == "denied"
        assert len(CALLS) == before + 1
        assert CALLS[-1]["body"] == {"access": "anyone", "session_key": "", "session_id": ""}

        # No setting of who gets in: the refusal of the Joshu API comes back as it is.
        ANSWERS["POST /joshu/api/public-apps/pallets/publish"] = [
            (400, {"ok": False, "reason": "access_needed", "error": "Ask the owner who gets in."}),
        ]
        result = call("public_app_publish", {"name": "pallets"})
        assert result == {"ok": False, "reason": "access_needed", "error": "Ask the owner who gets in."}

        # The owner does not answer before the tool stops waiting: the tool says how to keep waiting.
        plugin.tools.PUBLISH_WAIT_S = 0
        ANSWERS["POST /joshu/api/public-apps/pallets/publish"] = [
            (200, {"ok": True, "online": False, "waiting_for_owner": True, "prompt_id": 8}),
        ]
        result = call("public_app_publish", {"name": "pallets", "access": "anyone"})
        assert result["waiting_for_owner"] is True and "again" in result["note"]

        # A refusal without a body, and an API that does not answer.
        ANSWERS["POST /joshu/api/public-apps"] = [(503, {"reason": "host_cannot_run_public_apps", "error": "This box cannot run a public app."})]
        result = call("public_app_create", {"name": "quotes"})
        assert result["ok"] is False and result["reason"] == "host_cannot_run_public_apps"
        server.shutdown()
        server.server_close()
        result = call("public_app_status", {})
        assert result["ok"] is False and "did not answer" in result["error"]

    assert stdout.getvalue() == "", "a plugin never writes to stdout"
    print("test-public-apps-plugin: ok")


if __name__ == "__main__":
    main()
