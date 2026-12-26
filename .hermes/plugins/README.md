# Joshu Hermes Plugins

Project-local Hermes plugins live here.

Example layout:

```text
.hermes/plugins/joshu-browser/
├── plugin.yaml
├── __init__.py
├── schemas.py
└── tools.py
```

Joshu starts Hermes with `HERMES_ENABLE_PROJECT_PLUGINS=true`, so Hermes can
discover plugins from this directory. Discovery does not enable plugins by
itself; add plugin names to `JOSHU_HERMES_PLUGIN_NAMES` or to
`plugins.enabled` in `$HERMES_HOME/config.yaml`.

Kanban workers do not find these project plugins: the Kanban dispatcher starts each worker in the
owner's files folder, not in `/opt/joshu`. So `deploy/scripts/vps-start.sh` copies each plugin of
this folder into `$HERMES_HOME/plugins/` at every boot, and a worker gets the tools of the release,
for example the research tools for a request by text message. A project plugin overrides a user
plugin with the same name, so the gateway still runs the copy in `/opt/joshu`.

**Rule: Hermes plugins do not write to stdout.** Use Python `logging` (or
`print(…, file=sys.stderr)` for rare errors). Do not write a line at level INFO or
higher for each LLM call. A blocked write to stdout stops every turn in the Hermes
gateway.

## joshu-langfuse-relay

Fleet default observability path: posts turn/tool events to the control plane
(`JOSHU_LANGFUSE_RELAY_URL` / `CONTROL_PLANE_URL`) with instance-agent Bearer
auth. **No Langfuse pk/sk on the box.** Requires `JOSHU_INSTANCE_ID` +
`INSTANCE_AGENT_TOKEN`. Enable via `JOSHU_HERMES_PLUGIN_NAMES=joshu-langfuse-relay`
(and leave the Langfuse plugin `langfuse` of the image off; config sync does so when the relay plugin is in the list).

## joshu-research

Tools of Research reports (`research_report_make`, `research_report_find`), of
recurring reports (`research_recurring_save`, `research_recurring_list`,
`research_recurring_state`), and of report updates (`research_update_make`,
`research_update_pdf`). They call the Joshu API on localhost and wait for the answer
(at most 11 minutes for a new report or a report update). Joshu auto-enables this plugin and its toolset during gateway config
sync, and drops the retired `joshu-last30days`. Skill `research-report` tells the
companion how to answer on each channel; see
[`docs/hermes-customizations.md`](../../docs/hermes-customizations.md#joshu-research-plugin).

## joshu-public-apps

Gives the companion the eight tools of the public apps (change public-apps): `public_app_create`,
`public_app_rename`, `public_app_restart`, `public_app_preview_link`, `public_app_publish`, `public_app_status`,
`public_app_offline`, and `public_app_delete`. Each tool calls a route under `/joshu/api/public-apps`
on localhost with the key of the Hermes gateway. No tool sets a public app online:
`public_app_publish` opens an owner prompt and waits, and only the answer of the owner puts the app
online. The create tool sends the id of the chat, so the desktop app Apps shows the new app next to that chat. No tool makes a new app passcode. Joshu enables the plugin in `plugins.enabled`, in the global
`toolsets`, and in the toolsets of the interactive platforms on every gateway config sync
(`syncPublicAppsPlugin` in `src/hermesApi.ts`). Skill `public-apps` has the rules for the code of a
public app.

## joshu-office

Gives the companion two tools for the Word, Excel, or PowerPoint file that the owner has open in the
Office app: `office_read` reads the file with the edits that are not saved yet, and `office_suggest`
makes suggestions for the text, the cells, and their format. The owner approves or denies them in the
Office panel, or chose in the Safety app to get them without a question or not at all. Both tools post to
`POST /joshu/api/office/tool` on localhost, and the Joshu API asks the open window for the answer. The
tools name the window with the panel id from the GUI snapshot. No tool can approve or
undo a suggestion, or change the choice of the owner.

`ensureJoshuHermesConfig` puts the plugin into `plugins.enabled` when the box has an office editor. Hermes
then gives the tools to each jChat session, and the Office panel uses the chat of jChat. Without an open
Office window, the tools answer that the file is not open.
See [`docs/technical-reference/office-editor.md`](../../docs/technical-reference/office-editor.md#working-with-the-companion).
Tests: `npm run test:office-hermes` and `npm run test:office-suggestions`.

## joshu-skill-harness

Runs a skill with a harness flag (`metadata.joshu.harness: pi` in the front matter of the skill) in
the skill harness pi, which the image installs in `/opt/pi` (pin in `deploy/pi/package.json`).

- Hook `transform_tool_result` on `skill_view`: for a skill with a harness flag, the companion or the
  worker gets the instruction to call `run_skill` in place of the steps of the skill. A chat
  turn gets the instruction to start a task instead.
- Tool `run_skill`: starts a skill run, or continues it with `run_id` and the answer of the owner.
  Each skill run has one pi session (`$HERMES_HOME/plugin-data/joshu-skill-harness/pi-sessions/`) and a
  run folder (`/tmp/joshu-scratch/skill-runs/<run id>/`). The skill run is `done` when pi saved a file
  in `final/`. Before that, the step checks of `harness-checks.json` next to the `SKILL.md` run on the
  session log, with one extra turn on a miss. The finished document goes to the owner Desktop.
- pi gets only the keys of the providers of its models in its environment (`agents` in the flag can
  name a model for a subagent, such as the critic), no shell unless the flag lists one,
  and no standard input.

Joshu auto-enables this plugin and its toolset during gateway config sync. See
[`docs/technical-reference/skill-harness.md`](../../docs/technical-reference/skill-harness.md).
Tests: `npm run test:skill-harness-plugin`, `npm run test:skill-harness-hermes-config`.

## joshu-skill-activation

Hook `transform_tool_result` on `skill_view`: when the companion loads a skill itself, the plugin
puts the skill activation note in front of the skill, the same note that Hermes gives a skill that
the user invokes by name (`/technical-writing ...`). Without the note, the companion read a
detailed request as the approval that a skill asks for, and skipped the stop, for example the
outline approval of skill `technical-writing`. The note also tells the companion to do every step
of the skill in its order, and names the linked files of the skill (for example its `references/`)
to read before the step that names them. A linked file of a skill (`file_path`) gets no note, but
a short reminder at its end to go back to the next step of the skill and to keep its stops: after
a long reference file, the companion forgot the stop.

After the note, each other tool result of the same session ends with a one-line reminder to do
the next step of the skill, keep its stops, and check before the final reply that each step ran.
The companion forgot the stop after a long run of reading, and dropped the last steps.

Hook `pre_llm_call`: in each later user message of the conversation, the plugin adds a short
reminder for each skill that got the note, so that after the stop (for example the approval of the
outline) the companion goes on with the remaining steps of the skill in order. Without the
reminder, the companion merged or skipped later steps, for example the process log at the end of
the document. A cron job gets neither the note nor the reminder. A skill with a harness flag gets neither either, because `joshu-skill-harness` routes it to the skill harness, and Hermes keeps only the first string that a `transform_tool_result` hook returns. The plugin has no tools, and `ensureJoshuHermesConfig` turns it on. See
[`docs/hermes-integration.md`](../../docs/hermes-integration.md#portable-skills).
Test: `npm run test:skill-activation-plugin`.

## joshu-web-you

Web backend `you` for the Hermes tools `web_search` and `web_extract` (change you-web-provider).
The plugin holds no key. It posts each call to `POST /api/web/search` or `POST /api/web/extract`
of the Joshu API on localhost. The Joshu API runs the call with You.com, through the proxy of the
control plane or with the own key of a self-hosted box, and uses Exa when You.com fails. When the
Joshu API does not answer and the box has an Exa key, the plugin calls the Exa backend of Hermes.
The gateway sync sets `web.backend` to `you` and enables the plugin while the box can reach
You.com. See [`docs/hermes-integration.md`](../../docs/hermes-integration.md#the-web-provider-of-a-box).
Test: `npm run test:joshu-web-you`.

## joshu-media

Image provider and video provider `joshu` for the Hermes tools `image_generate` and
`video_generate` (change content-router). Each provider posts the prompt to
`POST /api/router/media` of the Joshu API, which calls the content router, saves the file on
the Desktop of the owner, and returns the path. The box holds no fal.ai key for this. The gateway
sync enables the plugin and sets `image_gen.provider` and `video_gen.provider` to `joshu` only
while the toolset `mcp-joshu-router` is on, and removes them when it is off.

The plugin also has the tool `media_make` (`tools.py`, toolset `joshu-media`): one picture, one
video, or one audio file through the same route. With `board`, the Joshu API saves the file in the
media folder of that whiteboard and adds its media card in the same call. `inputs` names media
cards of the whiteboard as reference pictures. The answer has paths, ids, and links, and never
file data. The gateway sync adds toolset `joshu-media` to `toolsets` and to
`platform_toolsets.api_server` with the plugin, and removes it with the plugin. See
[`docs/technical-reference/metered-providers.md`](../../docs/technical-reference/metered-providers.md).
Test: `npm run test:joshu-media`.

## joshu-owner-projects

The owner channels of owner projects (see
[`docs/technical-reference/owner-projects.md`](../../docs/technical-reference/owner-projects.md)).
Joshu enables this plugin on every box and takes `joshu-realtime-goals`, which an
older release wrote, out of `plugins.enabled`.

It registers:

- Platform `joshu_sms` (text messages). A listener on `127.0.0.1` takes
  `POST /in` (an owner text that the Twilio webhook of Joshu passed on). Each
  request needs the Bearer key of the gateway (`HERMES_API_KEY`). The port is
  `JOSHU_OWNER_SMS_PLATFORM_PORT`, default 8789.
- Platform `joshu_email` (owner email). The same listener takes `POST /in` with
  `platform: "joshu_email"`: an email of the owner to the companion alone that the
  mail sync of Joshu passed on. The chat id is the id of the email thread, and the
  text starts with the thread block of the email. Home channel: chat `owner-email`.
- Platform `joshu_inbox` (the owner inbox), with one chat, `owner`. Kanban wakes the
  companion there when a task is done or blocked.
- The `send` of the three platforms posts the reply to
  `POST /api/owner-projects/outbox/platform-send` of the Joshu API, which hands it to
  the owner outbox (for `joshu_email`: a reply to the owner in the email thread). The
  `send` drops the approval timeout notice of the gateway. Hermes approval prompts do
  not come through `send`: plugin `joshu-owner-prompts` asks the owner.
- Hook `pre_llm_call`: adds the project block (`GET /api/owner-projects/block`) to
  each turn that answers the owner, on `joshu_sms`, `joshu_email`, `joshu_inbox`, Slack, Telegram,
  the api_server, and in a Kanban worker of a task or of an owner email. It fails
  open after 3 seconds. On `joshu_sms`, `joshu_email`, Slack, and Telegram, the hook also
  asks for the setup mention of the day (`?setup_mention=<channel>`).
- Hook `pre_gateway_dispatch`: writes each owner message on Slack and Telegram to the
  owner message record (`POST /api/owner-projects/messages`), and adds the Slack
  channel window (the last 20 messages, none older than 24 hours) to a mention at the
  top level of a Slack channel.
- Hook `pre_tool_call` (`cron_guard.py`): blocks a Hermes `cronjob_manage` call whose
  delivery target cannot reach anyone. `joshu_sms` and `joshu_inbox` count as targets
  that reach the owner.
- Hook `pre_tool_call` (`block_guard.py`): removes block kind `dependency` from a
  `kanban_block` call on a task with no open parent task, so Hermes stores a block
  without a block kind and not an owner question (block kind `needs_input`). A goal-mode
  task keeps the Hermes behavior. See
  [`docs/kanban/hermes-kanban-engine.md`](../../docs/kanban/hermes-kanban-engine.md#dependency-blocks).

Test: `npm run test:owner-projects-plugin`, and `npm run test:block-guard-hermes` for the
block guard against the pinned Hermes.

## joshu-owner-prompts

Sends each Hermes approval prompt to the owner prompt store of the Joshu API (change
`owner-prompt-store`, see
[`docs/technical-reference/owner-prompts.md`](../../docs/technical-reference/owner-prompts.md)).
The Hermes config sync enables the plugin and selects its approval transport
(`security.approval.transport: joshu`, `transport_fallback: deny`, `approvals.timeout: 300`),
and it turns on the command reviewer (`approvals.mode: smart`, `approvals.smart_policy`). Hermes hands
over only what the command reviewer leaves to the owner, and the owner answers yes or no for one run,
so Hermes shows none of its own approval prompts: no buttons in Slack and Telegram.

It registers:

- Approval transport `joshu`. `present` waits for the end of the owner prompt with
  `GET /api/owner-prompts/<id>/wait`. When the owner prompt expires or is cancelled,
  `present` returns no choice, and Hermes reports a timeout. Each failure denies.
- Hook `pre_approval_request`: opens the owner prompt with `POST /api/owner-prompts`
  (session key, chat, command, reason, timeout) and waits up to 20 seconds, because the
  Joshu API asks a model to describe the step. In a turn of an email thread, and for a
  step that the owner cannot judge, the Joshu API answers `deny_now`, and Hermes denies
  the step at once. In a Slack or
  Telegram chat the hook posts the text of the owner prompt with `ctx.post_message`.
- Hook `post_approval_response`: cancels the owner prompt when Hermes stopped waiting
  first (for example, the owner stopped the turn).
- Hook `pre_gateway_dispatch`: a message in a Slack or Telegram chat with owner prompts
  goes to `POST /api/owner-prompts/reply` first. When the reply answered an owner
  prompt ("YES 2", or "yes" with one open owner prompt), the plugin sends the answer
  of the Joshu API in the chat and no companion turn runs.

The resolve token of each owner prompt stays in the memory of the gateway process.
The plugin needs the gateway process (`in_process`): an approval transport and
`ctx.post_message` need the live gateway.

Test: `npm run test:owner-prompts-plugin`.

## joshu-realtime-goals

Retired: no box loads it. Plugin `joshu-owner-projects` replaced it, and the next release
removes it.

Conservative Slack/Telegram admission hook plus `realtime_goal_defer` fallback
tool. The admission hook sends the downloaded files and the chat context of the
message with the text, so a realtime goal gets them.

`cron_guard.py` adds a `pre_tool_call` hook that blocks a Hermes `cronjob_manage`
call whose delivery target cannot reach anyone; the rules match
`src/cronDelivery.ts`. `step_limit.py` writes the last summary of a run of a
worker on board `realtime-goals` that reached the step limit as a
`## Step-limit note` comment on the Kanban task (`post_llm_call`). The durable broker and channel behavior are documented in
[`docs/realtime-goals.md`](../../docs/realtime-goals.md).
