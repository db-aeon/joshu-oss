"""DSML scrub of the final reply.

DeepSeek V4 sometimes writes its native tool markup (``<DSMLtool_calls>``, ``<DSMLinvoke>``)
and ``mcp__…`` tool names into the reply text instead of structured tool calls. The owner
must never see that text, on any surface. The Joshu API scrubs the jChat and SMS streams
(src/hermesStreamContentScrubber.ts); this hook scrubs the final reply that Hermes sends to
Slack and Telegram and keeps in the session history.
"""

from __future__ import annotations

import re

_DSML_BLOCK = re.compile(r"<DSML[^>]*>.*?(?:</DSML[^>]*>|$)", re.DOTALL | re.IGNORECASE)
_DSML_ORPHAN_TAG = re.compile(r"</?DSML[^>]*>\s*", re.IGNORECASE)
_MCP_TOOL_NAME = re.compile(r"\bmcp__[a-z0-9_]+__\w+\b", re.IGNORECASE)


def strip_dsml(text: str) -> str:
    """The text without DSML tool markup and mcp__ tool names."""
    if not text:
        return text
    text = _DSML_BLOCK.sub("", text)
    text = _DSML_ORPHAN_TAG.sub("", text)
    text = _MCP_TOOL_NAME.sub(" ", text)
    return text.strip()


def transform_llm_output(response_text: str = "", **_kwargs):
    """Return the scrubbed reply when it had DSML markup, else None (Hermes keeps the reply)."""
    if not isinstance(response_text, str) or not response_text:
        return None
    if "dsml" not in response_text.lower() and "mcp__" not in response_text.lower():
        return None
    cleaned = strip_dsml(response_text)
    if cleaned == response_text.strip():
        return None
    # An empty rewrite would leave the original; a reply that was only markup becomes a short note.
    return cleaned or "(no reply text)"
