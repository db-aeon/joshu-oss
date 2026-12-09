"""The session file of pi as a list of events in order.

pi writes one JSON object per line. Entries with `type` `message` hold a user message, an assistant
message with its tool calls and its cost, or a tool result. This module turns them into events that
the step checks read: each tool call with its arguments and its result text, and the cost.
"""
from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path


@dataclass
class ToolCall:
    index: int  # position in the session, counted over all tool calls
    line: int  # line of the session file with the call
    name: str
    args: dict
    result: str = ""
    subagents: list[str] = field(default_factory=list)  # agents that a call of tool subagent ran and that answered
    failed_subagents: list[str] = field(default_factory=list)  # agents whose run failed, with the error

    def mentions(self) -> str:
        """The text of the arguments, for a test whether the call names a file."""
        return json.dumps(self.args, ensure_ascii=False)


@dataclass
class SessionLog:
    calls: list[ToolCall] = field(default_factory=list)
    cost: float = 0.0
    lines: int = 0
    last_reply: str = ""


def _text(content) -> str:
    if isinstance(content, str):
        return content
    return "".join(c.get("text", "") for c in content or [] if isinstance(c, dict) and c.get("type") == "text")


def read_session(path: Path | None, since_line: int = 0) -> SessionLog:
    """The events of the session file after line `since_line` (0 reads all)."""
    log = SessionLog()
    if not path or not path.is_file():
        return log
    by_id: dict[str, ToolCall] = {}
    with path.open(encoding="utf-8", errors="replace") as fh:
        for number, raw in enumerate(fh):
            log.lines = number + 1
            if number < since_line:
                continue
            try:
                entry = json.loads(raw)
            except ValueError:
                continue
            if entry.get("type") != "message":
                continue
            msg = entry.get("message") or {}
            role = msg.get("role")
            if role == "assistant":
                log.cost += float(((msg.get("usage") or {}).get("cost") or {}).get("total") or 0)
                reply = _text(msg.get("content"))
                if reply.strip():
                    log.last_reply = reply
                for part in msg.get("content") or []:
                    if isinstance(part, dict) and part.get("type") == "toolCall":
                        call = ToolCall(index=len(log.calls), line=number, name=str(part.get("name") or ""),
                                        args=part.get("arguments") or {})
                        log.calls.append(call)
                        by_id[str(part.get("id") or "")] = call
            elif role == "toolResult":
                call = by_id.get(str(msg.get("toolCallId") or ""))
                if call is None:
                    continue
                call.result = _text(msg.get("content"))
                if msg.get("toolName") == "subagent":
                    for result in (msg.get("details") or {}).get("results") or []:
                        log.cost += float((result.get("usage") or {}).get("cost") or 0)
                        if not result.get("agent"):
                            continue
                        error = result.get("errorMessage") or (
                            "stopped with an error" if result.get("stopReason") in ("error", "aborted") else "")
                        if error:
                            call.failed_subagents.append(f"{result['agent']}: {str(error)[:200]}")
                        else:
                            call.subagents.append(str(result["agent"]))
    return log
