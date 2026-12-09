#!/usr/bin/env python3
"""Tests: Hermes plugin joshu-skill-activation (change technical-writing-box-skill, spec
portable-skills, requirement "The companion keeps the stops of a skill that it loads itself").

Runs without Hermes. Usage: npm run test:skill-activation-plugin
"""

from __future__ import annotations

import importlib.util
import json
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PLUGIN = ROOT / ".hermes/plugins/joshu-skill-activation"
spec = importlib.util.spec_from_file_location("joshu_skill_activation", PLUGIN / "__init__.py")
plugin = importlib.util.module_from_spec(spec)
spec.loader.exec_module(plugin)
hook = plugin.transform_tool_result

SKILL = json.dumps({"success": True, "name": "technical-writing", "content": "---\nname: technical-writing\n---\nBody"})

# The first skill_view of a skill gets the note in front of its content; the rest stays.
out = hook(tool_name="skill_view", args={"name": "technical-writing"}, result=SKILL)
data = json.loads(out)
assert data["content"].startswith('[IMPORTANT: You loaded the "technical-writing" skill'), data["content"][:80]
assert "stop there and wait for the reply" in data["content"]
assert "Do every step of the skill in its order" in data["content"]
assert data["content"].endswith("---\nname: technical-writing\n---\nBody")
assert data["name"] == "technical-writing" and data["success"] is True

# The name comes from the call when the result has none.
out = hook(tool_name="skill_view", args={"name": "diagram-design"},
           result=json.dumps({"content": "Body"}))
assert '"diagram-design" skill' in json.loads(out)["content"]
assert "The skill links these files" not in json.loads(out)["content"]

# A skill with linked files: the note names each file and how to read it.
linked = json.dumps({"success": True, "name": "technical-writing", "content": "Body",
                     "linked_files": {"references": ["references/humanizer.md", "references/technical-writing-guide.md"]}})
body = json.loads(hook(tool_name="skill_view", args={"name": "technical-writing"}, result=linked))["content"]
assert "The skill links these files: references/humanizer.md, references/technical-writing-guide.md." in body, body
assert 'skill_view(name="technical-writing", file_path=...)' in body
assert body.endswith("]\n\nBody")
assert plugin.linked_file_paths(["a.md", "a.md", "", 3]) == ["a.md"]
assert plugin.linked_file_paths(None) == []

# No note twice, no note on a linked file, a failure, another tool, or a result that is not JSON.
assert hook(tool_name="skill_view", args={"name": "technical-writing"}, result=out) is None
# A linked file gets no note in front, but a reminder at its end, once.
ref = json.dumps({"success": True, "name": "technical-writing", "file": "references/humanizer.md", "content": "Guide"})
rout = hook(tool_name="skill_view", args={"name": "technical-writing", "file_path": "references/humanizer.md"}, result=ref)
rbody = json.loads(rout)["content"]
assert rbody.startswith("Guide\n\n[End of references/humanizer.md.") and "IMPORTANT" not in rbody, rbody
assert '"technical-writing" skill' in rbody and "stop there and wait for the reply" in rbody
assert hook(tool_name="skill_view", args={"name": "technical-writing", "file_path": "references/humanizer.md"}, result=rout) is None
assert plugin.loaded_skill_names([{"role": "tool", "content": rout}]) == []
assert hook(tool_name="skill_view", args={"name": "nope"},
            result=json.dumps({"success": False, "error": "Skill 'nope' not found."})) is None
assert hook(tool_name="read_file", args={"path": "x"}, result=SKILL) is None
assert hook(tool_name="skill_view", args={"name": "x"}, result="not json") is None
assert hook(tool_name="skill_view", args={"name": "x"}, result=json.dumps({"content": ""})) is None

# A cron job gets no note: no one can answer it.
os.environ["HERMES_CRON_SESSION"] = "1"
try:
    assert hook(tool_name="skill_view", args={"name": "technical-writing"}, result=SKILL) is None
    assert hook(tool_name="skill_view", args={"name": "technical-writing", "file_path": "references/humanizer.md"}, result=ref) is None
finally:
    del os.environ["HERMES_CRON_SESSION"]
assert hook(tool_name="skill_view", args={"name": "technical-writing"}, result=SKILL) is not None


# pre_llm_call: a later turn of a conversation that loaded a skill gets the reminder.
noted = hook(tool_name="skill_view", args={"name": "technical-writing"}, result=SKILL)
history = [
    {"role": "user", "content": "Write a design doc"},
    {"role": "assistant", "content": "", "tool_calls": []},
    {"role": "tool", "content": noted},
    {"role": "assistant", "content": "Here is the outline. Approve?"},
    {"role": "user", "content": "Approved."},
]
assert plugin.loaded_skill_names(history) == ["technical-writing"]
ctx_out = plugin.pre_llm_call(conversation_history=history, is_first_turn=False)
assert ctx_out and '"technical-writing" skill' in ctx_out["context"]
assert "each remaining step" in ctx_out["context"]
# Two skills: one reminder each, in load order; the same skill twice: once.
noted2 = hook(tool_name="skill_view", args={"name": "diagram-design"}, result=json.dumps({"name": "diagram-design", "content": "D"}))
both = history[:3] + [{"role": "tool", "content": noted2}, {"role": "tool", "content": noted}] + history[3:]
assert plugin.loaded_skill_names(both) == ["technical-writing", "diagram-design"]
# Content as a list of parts counts too.
assert plugin.loaded_skill_names([{"role": "tool", "content": [{"type": "text", "text": noted}]}]) == ["technical-writing"]
# No reminder: first turn, no skill loaded, a user message that only quotes the note, or a cron job.
assert plugin.pre_llm_call(conversation_history=history, is_first_turn=True) is None
assert plugin.pre_llm_call(conversation_history=[{"role": "user", "content": "hi"}], is_first_turn=False) is None
assert plugin.pre_llm_call(conversation_history=[{"role": "user", "content": noted}], is_first_turn=False) is None
os.environ["HERMES_CRON_SESSION"] = "true"
try:
    assert plugin.pre_llm_call(conversation_history=history, is_first_turn=False) is None
finally:
    del os.environ["HERMES_CRON_SESSION"]


# After the note, each other tool result of the same session ends with the reminder.
plugin._ACTIVE.clear()
assert hook(tool_name="read_file", args={"path": "x"}, result="data", session_id="s1") is None
hook(tool_name="skill_view", args={"name": "technical-writing"}, result=SKILL, session_id="s1")
tr = hook(tool_name="read_file", args={"path": "x"}, result="data", session_id="s1")
assert tr.startswith("data\n\n[Skill in progress: you loaded the \"technical-writing\" skill.") and "up to its last one" in tr, tr
assert hook(tool_name="read_file", args={"path": "x"}, result="data", session_id="s2") is None
assert hook(tool_name="read_file", args={"path": "x"}, result="", session_id="s1") is None
assert hook(tool_name="read_file", args={"path": "x"}, result=None, session_id="s1") is None
hook(tool_name="skill_view", args={"name": "diagram-design"}, result=json.dumps({"content": "Body"}), session_id="s1")
assert 'the "technical-writing" and "diagram-design" skills' in hook(tool_name="terminal", args={}, result="ok", session_id="s1")
os.environ["HERMES_CRON_SESSION"] = "1"
try:
    assert hook(tool_name="read_file", args={"path": "x"}, result="data", session_id="s1") is None
finally:
    del os.environ["HERMES_CRON_SESSION"]
# pre_llm_call fills the state again from the history, for example after a gateway restart.
plugin._ACTIVE.clear()
assert plugin.pre_llm_call(conversation_history=history, is_first_turn=False, session_id="s3")
assert "technical-writing" in hook(tool_name="terminal", args={}, result="ok", session_id="s3")
for i in range(plugin._MAX_SESSIONS + 5):
    plugin._remember(f"k{i}", ["x"])
assert len(plugin._ACTIVE) == plugin._MAX_SESSIONS and "k0" not in plugin._ACTIVE

# A skill with a harness flag gets no note and no reminder: plugin joshu-skill-harness routes it.
import tempfile
FLAGGED = "---\nname: report-writer\nmetadata:\n  joshu:\n    harness: pi  # skill harness\n    tools: [read]\n---\nBody"
plugin._ACTIVE.clear()
flagged = json.dumps({"success": True, "name": "report-writer", "content": FLAGGED})
assert hook(tool_name="skill_view", args={"name": "report-writer"}, result=flagged, session_id="h1") is None
assert "h1" not in plugin._ACTIVE
assert hook(tool_name="terminal", args={}, result="ok", session_id="h1") is None
assert plugin.harness_of(FLAGGED) == "pi"
assert plugin.harness_of("---\nname: x\nmetadata:\n  joshu:\n    harness: other\n---\n") == "other"
assert not plugin.runs_in_skill_harness("x", "---\nname: x\nmetadata:\n  joshu:\n    harness: other\n---\n")
assert plugin.harness_of("---\nname: x\nharness: pi\n---\n") == ""
with tempfile.TemporaryDirectory() as home:
    skill = Path(home) / "skills/writing/report-writer"
    skill.mkdir(parents=True)
    (skill / "SKILL.md").write_text(FLAGGED)
    saved = os.environ.get("HERMES_HOME")
    os.environ["HERMES_HOME"] = home
    try:
        ref = json.dumps({"success": True, "name": "report-writer", "file": "references/guide.md", "content": "Guide"})
        assert hook(tool_name="skill_view", args={"name": "report-writer", "file_path": "references/guide.md"},
                    result=ref, session_id="h2") is None
    finally:
        if saved is None:
            os.environ.pop("HERMES_HOME", None)
        else:
            os.environ["HERMES_HOME"] = saved

# The factory skill technical-writing has a harness flag (change skill-harness-runs, task 4.1).
factory = (ROOT / "integrations/hermes/skills/writing/technical-writing/SKILL.md").read_text()
assert plugin.runs_in_skill_harness("technical-writing", factory)


class Ctx:
    def __init__(self):
        self.hooks = []

    def register_hook(self, name, fn):
        self.hooks.append((name, fn))


ctx = Ctx()
plugin.register(ctx)
assert ctx.hooks == [("transform_tool_result", hook), ("pre_llm_call", plugin.pre_llm_call)]

print("test-skill-activation-plugin: ok")
