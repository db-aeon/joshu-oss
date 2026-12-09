# Skill harness

## Purpose

The skill harness runs a skill with many steps outside the companion, in a separate small agent program (pi) with its own session. Code decides when the skill run is done, and code checks in the session log that the required steps of the skill ran. Any skill can use the skill harness with one flag in its front matter, so the mechanism is not tied to one skill.

## Motivation

A long skill, for example a report skill with an outline stop, four drafts, a critic subagent, and a final read of a style guide, does not run well inside the companion. In tests, the companion skipped steps, and it approved a stop of the skill in place of the owner. The same skill ran much better in pi, a small agent program that follows a skill as written. One step still failed: pi read only 32 of the 504 lines of the style guide before the last draft, and its own process log said that it had read the guide again. So the claims of the model are not proof that a step ran. The session log is proof, because it records each tool call and each tool result.

Three constraints shaped the design. First, Joshu treats Hermes as an upstream project, so the skill harness is a Hermes plugin and not a change of Hermes. Second, skills from outside Joshu must stay as they were published, so the step checks live in a separate file next to the skill. Third, the Hermes guards (the action guard, the terminal secrets guard, and the Composio MCP guard) do not cover pi, so pi must run with as little access as the skill needs.

## Architecture

![Architecture diagram of the skill harness. The companion or a Kanban worker loads a skill with skill_view. The plugin joshu-skill-harness reads the harness flag of the skill and returns the instruction to call run_skill in place of the steps. The tool run_skill starts pi in the run folder with one session per skill run, the box copy of the skill, the model of the flag, and only the keys of its models. pi writes the session log and saves drafts in the run folder and the finished document in final/. After each turn, run_skill sets the state from final/, tests the step checks of harness-checks.json on the session log, sends one extra turn on a miss, and copies the finished document to the owner Desktop. On a box with owner projects, the question of a stopped skill run goes to the owner through the owner outbox as the question of the task.](diagrams/skill-harness.svg)

Source of the diagram: [`diagrams/skill-harness.json`](diagrams/skill-harness.json).

| Component | What it does | What it owns |
|---|---|---|
| Harness flag | The block `metadata.joshu` in the front matter of a skill: `harness` (the name of the skill harness, `pi`), and optional `model` and `tools`. | Nothing. It is part of the skill. |
| Step checks (`harness-checks.json`) | The list of steps that code tests in the session log before a skill run is done. It lives next to `SKILL.md`, so the text of the skill stays as published. | Nothing. It is part of the skill folder. |
| Plugin `joshu-skill-harness` (`.hermes/plugins/joshu-skill-harness/`) | The hook on `skill_view` that sends a flagged skill to the skill harness, and the tool `run_skill`. | The run records (`runs.json`) and the pi sessions under `$HERMES_HOME/plugin-data/joshu-skill-harness/`. |
| pi (`/opt/pi`) | Runs one turn of a skill run with `pi -p`, and keeps the context of the skill run in its session file. The subagent extension that the pi package ships runs the critic of a skill in a fresh context. | The session file of each skill run. |
| Run folder (`/tmp/joshu-scratch/skill-runs/<run id>/`) | The working folder of pi for one skill run. Drafts go here, and the finished document goes in `final/`. | Drafts and the finished document until delivery. |
| Owner projects | On a box with switch `JOSHU_OWNER_PROJECTS` on, a skill run is the work on a task, and a stop of the skill run is the question of the task (see [`owner-projects.md`](owner-projects.md)). | The task, the question, and the delivery to the owner. |

## Theory of operation

### A skill run from start to finish

1. The companion or a worker loads a skill with `skill_view`. The hook of the plugin reads the harness flag of the skill. For a flagged skill it removes the text and the linked files of the skill from the result and puts the instruction to call `run_skill` in their place. On a box with owner projects, a chat turn gets the instruction to start a task instead, so the owner does not wait while the skill runs.
2. The caller calls `run_skill` with the skill and the request of the owner, word for word. The plugin makes a run id and a run folder, and it starts pi in the run folder with these settings:
   - `--session-id <run id>` and a session folder of the plugin, so each turn of the skill run continues the same session;
   - `--no-skills --skill <box copy of the skill>`, so pi loads only this skill, with the box pitfalls that the skills seed kept;
   - `--model` from the harness flag, or the main model of the box;
   - `--tools` from the harness flag (default `read,write,edit`, so no shell), and the subagent extension when the flag lists `subagent`;
   - `--no-extensions --no-mcp --no-prompt-templates`, no standard input, and an environment with only the path, the folders of pi, and the keys of the providers of its models.

   The first prompt is `/skill:<name> <request>` with a handoff text. The handoff text tells pi that it cannot talk to the owner while it works, that it ends its reply where the skill needs the owner, and that it saves the finished document in `final/`.
3. When pi ends its turn, the plugin looks at `final/`. When pi saved no file there in this turn, the skill run has state `needs_owner`, and the reply of pi is the question for the owner. The result tells the caller to send the reply to the owner word for word and not to answer it. A Kanban worker blocks the task with kind `needs_input` and the whole reply as the reason, also when the reply is long.
4. When the owner answers, the caller calls `run_skill` with the run id and the answer, word for word. pi continues in the same session, with its context, its files, and its tool history. In a Kanban task, the answer starts a new worker run that does not know the run id. The run record keeps the id of the Kanban task, so a call without a run id in a task whose skill run waits on the owner fails with an error that names the run id.
5. When pi saved a file in `final/`, the plugin tests the step checks of the skill on the whole session log. On a miss, it sends one extra turn into the same session that names each missed step and its fix, and it tests the step checks again.
6. The plugin copies each file of `final/` to the owner Desktop, with a new name when the owner already has a file with that name. The result lists the paths and any step that is still missed, and it tells the caller to start the message to the owner with the first path. A Kanban worker completes the task with the path on the first line of the summary, because the companion gets only the first line of the summary when the task ends.

### Step checks

Each step check names something that the session log can prove. The plugin tests the tool calls and the tool results, never the text of the replies of pi.

| Kind | Fields | Passes when |
|---|---|---|
| `read_full` | `file` (path in the skill folder), `after` (optional file pattern), `min_share` (default 0.9) | The tool results after the anchor hold at least `min_share` of the lines of the file that have 8 characters or more. |
| `file` | `pattern` (relative to the run folder), `count` (default 1) | The run folder has at least `count` files that match and changed in the skill run. |
| `subagent` | `agent` | The session log has a call of tool `subagent` in which that agent answered without an error. A call whose agent failed, for example because the provider refused its model, does not count. |
| `owner_stop` | `before` (file pattern) | A turn ended with state `needs_owner` before the first tool call that names a file that matches `before`. |

The anchor `after` is the first call of a writing tool (write, edit, or the shell) that names a file that matches the pattern. The test of `read_full` compares text, so it passes for a full read with any tool and fails for a search that prints a few lines. Each step check also has an `id` and a `fix`, the text of the extra turn on a miss.

An example `harness-checks.json` of a report skill:

```json
{
  "checks": [
    {"id": "guide", "kind": "read_full", "file": "references/technical-writing-guide.md",
     "fix": "Read references/technical-writing-guide.md in full before the outline."},
    {"id": "outline-stop", "kind": "owner_stop", "before": "*-draft-1.md",
     "fix": "Stop for the approval of the outline before Draft 1."},
    {"id": "drafts", "kind": "file", "pattern": "*-draft-[123].md", "count": 3,
     "fix": "Save Draft 1, 2, and 3 in the run folder."},
    {"id": "critic", "kind": "subagent", "agent": "reviewer",
     "fix": "Run the cold-read critic on Draft 2 in subagent reviewer."},
    {"id": "humanizer-reread", "kind": "read_full", "file": "references/humanizer.md", "after": "*-draft-3.md",
     "fix": "Read references/humanizer.md in full again, then redo Draft 4 against each pattern."}
  ]
}
```

### The flag of a skill

```yaml
metadata:
  joshu:
    harness: pi
    model: openrouter/deepseek/deepseek-v4.1-flash-1017   # optional; default: the main model of the box
    tools: [read, write, edit, subagent]                   # optional; default: read, write, edit
    agents:                                                # optional; a model for a subagent
      reviewer: openrouter/anthropic/claude-haiku-5.5
```

The plugin reads the block as text with a regular expression, because the Python of the Hermes gateway has no YAML parser for plugins. A harness name that the box does not know counts as no flag, and the plugin logs the name. The agent `reviewer` of the plugin has no model of its own, so a subagent uses the model of the skill run, unless `agents` names a model for it. For each skill run, the plugin writes the agents into a pi folder of that skill run (`pi-agent/runs/<run id>/`) with the model line of `agents`, and the environment of pi gets the key of each provider that the skill run uses. A name in `agents` that is not an agent of the plugin is dropped with a log line.

## Design decisions

### 2026-12-05: pi as the skill harness, started once per turn

The plugin starts `pi -p` once for each turn of a skill run, with the same session id each time. The process ends after the turn, and the session file keeps the context. The alternatives were three. First, the Hermes tool `delegate_task` to a Hermes subagent, which keeps the harness whose tool set and prompt made the model skip steps. Second, pi through ACP as a model provider of Hermes, which worked in a test but nests one harness inside the other, so Hermes sees only text and the handoff at each stop is fragile. Third, a pi process that stays up in RPC mode, which needs a supervisor and gives nothing that the session file does not give, because a stop for the owner can last hours. pi won because it is small, it runs a skill as written, it has subagents as an extension, and its session file is a complete trace that code can read.

### 2026-12-05: The flag and the step checks live with the skill

The harness flag is in the front matter of the skill, and the step checks are in `harness-checks.json` next to it. The alternative was to put the checks in `SKILL.md`. That changes the text of skills from outside Joshu, and a merge of a new version of such a skill would lose the checks. A strong model can write the first version of the check file from the `SKILL.md`, and a person approves it.

### 2026-12-05: Step checks test the session log, not the claims of the model

The alternatives were to trust the process log that the skill asks the model to write, or to ask a second model to judge from the session log whether each step ran. A test showed a process log that claimed a read that did not happen, and a judge model costs a call per skill run and can be wrong in the same way. Text tests on tool results are cheap, they give the same answer each time, and they do not depend on which tool pi used.

### 2026-12-05: One extra turn on a miss, then report

On a miss, the plugin sends one extra turn with the fix of each missed step and tests again. A step that is still missed goes to the owner with the document. A loop of extra turns can run long and makes the owner wait, and a document with a named gap is more use to the owner than no document.

### 2026-12-05: The run folder decides done

pi saves the finished document in `final/` of its run folder, and the plugin sets `done` only from a new file there. A first version looked for write calls on the owner Desktop, but pi wrote drafts with shell commands, which that test did not see. A folder of its own makes the test simple and keeps drafts off the owner Desktop.

### 2026-12-05: On a box with owner projects, a skill run is the work on a task

`run_skill` refuses a call outside a Kanban worker when switch `JOSHU_OWNER_PROJECTS` is on. The Kanban worker posts a stop of the skill run as the question of the task, and the answer of the owner continues the skill run. A new worker run of the task does not see the run id, so the run record keeps the id of the Kanban task, and `run_skill` refuses a second skill run of the same skill in that task while the first one waits on the owner. The alternative was a background thread in the plugin that delivers through the owner outbox. That copies what owner projects already do, and the thread would end with the gateway.

### 2026-12-05: A small environment, and no shell unless the skill asks

pi gets only the keys of the providers of its models, no shell by default, and no MCP servers, because the Hermes guards do not cover pi. With no key that sends anything and no shell, pi cannot send what it reads. A skill that needs a shell lists it in `tools`.

### 2026-12-05: The strong model runs the whole skill run, and `agents` sets the model of a helper

A skill names one model for its skill run, and it can name a different model for a subagent in `agents`, for example a critic of another model family, which reads the draft more independently than the model that wrote it. The alternative was a cheap model for the main agent of pi, which follows the steps, and a writer subagent on a strong model for the drafts. In pi, the model that runs the loop also writes, because a draft is a write call of that model. A writer subagent would see only what the main agent passes to it, not the guide and the locks in the context, and the skill would have to tell the main agent to use it, which changes the text of a skill from outside Joshu.

### 2026-12-05: The skill activation note leaves a flagged skill alone

Plugin `joshu-skill-activation` puts a note in front of a skill that the companion loads itself and adds reminders of the skill to later tool results. Hermes gives each `transform_tool_result` hook the same result and keeps the first string that a hook returns, so the note could hide the route note, and the reminders would tell the companion to do the steps itself. So that plugin does nothing for a skill with a harness flag. The alternative was an order of the plugins in `plugins.enabled`. It was rejected, because the reminders of the other tools would still run, and an order of a list is easy to break.

## Limits and failure modes

- A skill run in a chat turn holds the turn until pi stops, up to 30 minutes for one turn. This happens only on a box with owner projects off, where the owner uses jChat and sees that the companion works.
- pi can read files outside the run folder with its read tool. It has no shell and no network tool by default, so it cannot send them anywhere.
- The skill harness has no Hermes memory and no owner rules. The request that the caller sends carries the facts of the owner. A skill that needs the owner rules should not have a harness flag.
- When pi fails or runs past the time limit, the result is an error with the run id, and the caller can continue the skill run later. The result tells the caller not to do the steps of the skill itself.
- A new version of pi can change the format of the session file. The image pins pi, and the unit tests parse a session file that the pinned version recorded.
- Providers outside the providers that the plugin knows (`openrouter`, `anthropic`, `openai`, `google`) fail at the start with an error that names the provider.

## Code map

| What | Where |
|---|---|
| Hook, tool registration, time limit of the tool | `.hermes/plugins/joshu-skill-harness/__init__.py` |
| Harness flag and step check file | `.hermes/plugins/joshu-skill-harness/flag.py` |
| Session log of pi | `.hermes/plugins/joshu-skill-harness/session_log.py` |
| Step checks | `.hermes/plugins/joshu-skill-harness/checks.py` |
| Tool `run_skill`, environment of pi, delivery | `.hermes/plugins/joshu-skill-harness/runner.py` |
| pi settings and the agent `reviewer` | `.hermes/plugins/joshu-skill-harness/pi/` |
| pi install and pin | `deploy/pi/package.json`, `deploy/Dockerfile` |
| Plugin enable at config sync | `syncSkillHarnessPlugin` and `syncInteractivePlatformKanbanToolsets` in `src/hermesApi.ts` |
| Tests | `npm run test:skill-harness-plugin`, `npm run test:skill-harness-hermes-config`, test data in `scripts/fixtures/skill-harness/` |
| Environment overrides (tests and local stacks) | `JOSHU_PI_ROOT`, `JOSHU_PI_COMMAND`, `JOSHU_SKILL_RUNS_DIR` |
