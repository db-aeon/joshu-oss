"""The harness flag of a skill and its step checks.

The harness flag is the block `metadata.joshu` in the front matter of `SKILL.md`, with `harness`,
and optional `model`, `tools`, and `agents` (a model for each subagent of the skill harness). The Python of the Hermes gateway has no YAML parser for plugins,
so this module reads the block as text. The step checks are in `harness-checks.json` next to
`SKILL.md`.
"""
from __future__ import annotations

import json
import logging
import os
import re
from dataclasses import dataclass, field
from pathlib import Path

logger = logging.getLogger(__name__)

HARNESSES = {"pi"}
DEFAULT_TOOLS = ("read", "write", "edit")
CHECK_KINDS = {"read_full", "file", "subagent", "owner_stop"}
CHECKS_FILE = "harness-checks.json"

_FRONT = re.compile(r"\A---\s*\n(.*?)\n---", re.S)
_KEY = re.compile(r"^(\s*)([A-Za-z_][A-Za-z0-9_-]*):\s*(.*?)\s*$")


@dataclass
class HarnessFlag:
    harness: str
    model: str = ""
    tools: tuple[str, ...] = DEFAULT_TOOLS
    skill_dir: Path | None = None
    checks: list[dict] = field(default_factory=list)
    agents: dict[str, str] = field(default_factory=dict)


def hermes_home() -> Path:
    return Path(os.environ.get("HERMES_HOME") or Path.home() / ".hermes")


def _scalar(raw: str) -> str:
    raw = raw.split(" #", 1)[0].strip()
    if len(raw) >= 2 and raw[0] == raw[-1] and raw[0] in "\"'":
        raw = raw[1:-1]
    return raw.strip()


def _items(raw: str) -> tuple[str, ...]:
    raw = raw.split(" #", 1)[0].strip().strip("[]")
    return tuple(item for item in (_scalar(part) for part in raw.split(",")) if item)


def joshu_block(text: str) -> dict[str, str]:
    """The `key: value` lines of the block `joshu:` in the front matter of `text`."""
    front = _FRONT.match(text or "")
    if not front:
        return {}
    out: dict[str, str] = {}
    indent = None
    for line in front.group(1).splitlines():
        m = _KEY.match(line)
        if not m:
            continue
        depth = len(m.group(1))
        if indent is None:
            if m.group(2) == "joshu" and not m.group(3):
                indent = depth
            continue
        if depth <= indent:
            break
        out.setdefault(m.group(2), m.group(3))
    return out


def agents_block(text: str) -> dict[str, str]:
    """The models of `agents:` in the block `joshu:`, as a block of `name: model` lines or as a flow
    mapping `{name: model, ...}`."""
    front = _FRONT.match(text or "")
    if not front:
        return {}
    out: dict[str, str] = {}
    joshu = agents = None
    for line in front.group(1).splitlines():
        m = _KEY.match(line)
        if not m:
            continue
        depth, key, value = len(m.group(1)), m.group(2), m.group(3)
        if joshu is None:
            if key == "joshu" and not value:
                joshu = depth
            continue
        if depth <= joshu:
            break
        if agents is not None:
            if depth > agents:
                if _scalar(value):
                    out[key] = _scalar(value)
                continue
            agents = None
        if key == "agents":
            flow = value.split(" #", 1)[0].strip()
            if flow.startswith("{"):
                for part in flow.strip("{}").split(","):
                    name, _, model = part.partition(":")
                    if _scalar(name) and _scalar(model):
                        out[_scalar(name)] = _scalar(model)
                break
            agents = depth
    return out


def parse_flag(text: str) -> HarnessFlag | None:
    """The harness flag of a `SKILL.md` text, or None. An unknown harness name counts as no flag."""
    block = joshu_block(text)
    harness = _scalar(block.get("harness", "")).lower()
    if not harness:
        return None
    if harness not in HARNESSES:
        logger.warning("joshu-skill-harness: unknown harness %r in a skill; the skill runs in Hermes", harness)
        return None
    tools = _items(block.get("tools", "")) or DEFAULT_TOOLS
    return HarnessFlag(harness=harness, model=_scalar(block.get("model", "")), tools=tools,
                       agents=agents_block(text))


def find_skill(name: str) -> Path | None:
    """The folder of the box copy of skill `name` under the Hermes skills folder."""
    leaf = (name or "").strip().split("/")[-1]
    if not leaf or not re.fullmatch(r"[A-Za-z0-9._-]+", leaf):
        return None
    for path in sorted((hermes_home() / "skills").glob(f"**/{leaf}/SKILL.md")):
        return path.parent
    return None


def load_checks(skill_dir: Path) -> list[dict]:
    """The step checks of `harness-checks.json`; an entry with an unknown kind or no id is dropped."""
    path = skill_dir / CHECKS_FILE
    if not path.is_file():
        return []
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        logger.warning("joshu-skill-harness: %s is not valid JSON: %s", path, exc)
        return []
    checks = []
    for entry in data.get("checks") or []:
        if isinstance(entry, dict) and entry.get("id") and entry.get("kind") in CHECK_KINDS:
            checks.append(entry)
        else:
            logger.warning("joshu-skill-harness: %s has a step check that is not valid: %r", path, entry)
    return checks


def skill_flag(name: str, content: str = "") -> HarnessFlag | None:
    """The harness flag of skill `name`, from `content` when given, else from the box copy."""
    skill_dir = find_skill(name)
    if not content and skill_dir:
        content = (skill_dir / "SKILL.md").read_text(encoding="utf-8", errors="replace")
    flag = parse_flag(content)
    if flag and skill_dir:
        flag.skill_dir = skill_dir
        flag.checks = load_checks(skill_dir)
    return flag
