# Owner projects

## Purpose

Owner projects put each piece of work that the owner asks for into a project that every channel shares. A message of the owner on text message, Slack, Telegram, jChat, email, or a phone call becomes one companion turn on the Hermes gateway. The turn answers a quick request at once, and it makes a task for any other request. A task is a goal-mode Kanban task on the project board of its project, and its result or its one question comes back to the owner through the owner inbox and the owner outbox.

Every box works this way, and no setting turns it off. Section [Migration and rollback](#migration-and-rollback) tells what happens to a box that comes from release 0.1.70 or older.

## Motivation

Before owner projects, the box kept the work of each channel in its own place. An owner text passed about seven handlers in `src/twilioSmsGateway.ts`, and a small router model of the realtime-goal broker answered many owner messages before the companion saw them. Slack and Telegram reached the same router through plugin `joshu-realtime-goals`. Fourteen code paths sent to the owner without the owner outbox. The owner explained the same project again on each channel, an answer to a question could reach the wrong place, and on a call the owner waited in silence while the companion looked something up. In one review of 31 nudges, only 5 got an owner reply on the right Kanban task.

These facts shaped the design:

- Since Hermes v0.22, one gateway owns every session, and each surface is a client: the api_server, and each messaging platform. A session is keyed by platform and chat, so the gateway does not link the sessions of one owner across platforms, and it has no platform for phone calls.
- A Hermes plugin can add a messaging platform with `ctx.register_platform`, and a `pre_llm_call` hook of a plugin can add text to each turn. Neither needs a change to Hermes.
- Kanban in Hermes v0.23.5 runs a goal-mode Kanban task in one worker session until a judge agrees that the work is done, or until the worker blocks it for a person. A subscription of a Kanban task to a platform chat in mode `wake` wakes the companion in that chat when the Kanban task is done or blocked. A Kanban task without an assignee is never dispatched.
- A Kanban worker runs in its own process outside the gateway, and its goal loop reads only the title and the body of its Kanban task. A running worker cannot be steered through the gateway.
- Hermes Kanban cannot move a Kanban task between boards. The Kanban transfer exports and imports only a whole board, and the slug of a board cannot change.
- Joshu wants each new Hermes release without a merge, so this design uses only public interfaces of Hermes: plugins, platform plugins, hooks, the Kanban CLI and tools, the api_server, and config. It adds no Hermes patch and no task database.

## Architecture

![Architecture diagram of owner projects. The owner sends a text message to the Twilio webhook of Joshu, which handles STOP, HELP, and approval replies and posts every other text to platform joshu_sms of the Hermes gateway. Slack, Telegram, and jChat messages reach the gateway directly. For each turn, the plugin hooks fetch the project block from the Joshu task API. The turn calls task_start on the connectors MCP, which posts the task to the Joshu task API. The task API writes the task file and makes a goal-mode Kanban task with tenant owner on the project board, where the Kanban worker runs it. When the Kanban task is done or blocked, Hermes wakes the companion in the owner inbox. The send of the owner inbox hands the message to the owner outbox, which picks the route, writes each item to the owner message record, and hands it to the senders, which send the result or the question to the owner.](diagrams/owner-projects.svg)

Source of the diagram: [`diagrams/owner-projects.json`](diagrams/owner-projects.json).

The components, and what each one owns:

| Component | What it does | Data that it owns |
|---|---|---|
| Twilio webhook (`src/twilioSmsGateway.ts`) | Checks the Twilio signature and the sender, answers STOP, START, and HELP, gives a reply to an owner prompt to the owner prompt store, and posts every other owner text to the listener of platform `joshu_sms`. | A small pending file of texts that the listener did not take yet. |
| Owner email hand-off (`src/ea/ownerEmailTurn.ts`, `src/ownerChannel/outbox/emailPlatform.ts`) | In the mail sync, hands each email of the owner to the companion alone to the listener of platform `joshu_email`, with the thread block in front of the body of the email. | A small pending file of owner emails that the listener did not take yet, and the thread file with the latest email of the owner and the subject of each owner email chat. |
| Plugin `joshu-owner-projects` (`.hermes/plugins/joshu-owner-projects/`) | Registers platforms `joshu_sms`, `joshu_email`, and `joshu_inbox`, the `pre_llm_call` hook that adds the project block, the `pre_gateway_dispatch` hook that adds the Slack channel window and writes Slack and Telegram messages to the owner message record, the cron delivery guard, and the block guard for dependency blocks ([Dependency blocks](../kanban/hermes-kanban-engine.md#dependency-blocks)). | Nothing durable. It remembers the task id of the current owner inbox turn. |
| Hermes gateway | Runs one companion turn for each owner message, queues a second message while a reply runs, and wakes the companion in the owner inbox. | Sessions, the Kanban boards, and the subscriptions of Kanban tasks. |
| Connectors MCP (`scripts/lib/owner-projects-mcp.mjs`) | Lists the task tools, the project tools, and `nudge_settings`, also when the Joshu API does not answer yet, and calls the Joshu task API for each. | Nothing. |
| Joshu task API (`src/ownerTasks/`) | Starts, reads, and changes tasks through the Kanban bridge, keeps the project names, and builds the project block. | The task files and the project names in the owner-projects state folder. |
| Project board | Holds the tasks of one project as goal-mode Kanban tasks with tenant `owner`, and the to-dos of the project as Kanban tasks with tenant `owner`, no assignee, and no goal mode. Tracks and ingress tasks stay Kanban tasks without that tenant. | The state of each task. |
| Owner outbox (`src/ownerChannel/outbox/`) | Takes each message that the box starts about a task, picks the route, sends it with a delivery receipt, and keeps an item that no route delivers open for jChat. | The outbox items of tasks. |
| Owner message record (`src/ownerChannel/messageRecord.ts`) | Keeps each message between the owner and the box, on every channel, with channel, chat or thread, time, direction, project, task, and delivery. | `messages.jsonl`, the latest 2,000 messages. |
| Voice service (`packages/voice-realtime/`) | Starts tasks with `start_task` during a phone call or a voice chat in jChat, and posts the transcript after the talk. See [`voice-agent-tools.md`](voice-agent-tools.md#voice-as-a-scribe). | The transcript of a talk until the talk ends. |

The owner-projects state folder is `owner-projects/` in the Joshu state folder, outside the files folder of the owner, or the folder that `JOSHU_OWNER_PROJECTS_STATE_DIR` names. It holds `tasks/<task id>.json`, `projects.json`, `messages.jsonl`, the pending owner texts, the pending owner emails (`email-inbound-pending.json`), and the thread file of the owner email chats (`email-threads.json`).

A second view of the paths of each channel:

```mermaid
flowchart LR
  sms["Text message"] --> hook["Twilio webhook<br/>safety replies"] --> smsp["Platform joshu_sms"]
  slack["Slack, Telegram"] --> plat["Hermes Slack and<br/>Telegram platforms"]
  jchat["jChat text"] --> api["api_server"]
  mail["Owner email to the<br/>companion alone"] --> emailp["Platform joshu_email"]
  mailcc["Owner email with<br/>anybody else on it"] --> ingress["Mail ingress worker"]
  voice["Phone call,<br/>jChat voice"] --> vs["Voice service"]
  smsp --> turn["Companion turn<br/>with project block"]
  emailp --> turn
  plat --> turn
  api --> turn
  turn -->|"task_start"| tasks["Joshu task API"]
  ingress -->|"reply of an outsider<br/>to a task"| tasks
  vs -->|"start_task"| tasks
  tasks --> board["Project board<br/>goal-mode Kanban task"]
  board -->|"done or blocked, mode wake"| inbox["Owner inbox turn"]
  inbox --> outbox["Owner outbox"]
  outbox --> owner["Owner"]
```

## Theory of operation

The model to keep in mind: **every owner message is one companion turn on the gateway, every piece of work is a Kanban task, and every message that the box starts about a task goes through the owner outbox.** The companion judges what a message is about. Code keeps the safety rules and the delivery rules.

### A request from start to finish

1. The owner sends a message. Each channel reaches the gateway in its own way:
   - **Text message.** Twilio posts the text to the Joshu API. The webhook answers Twilio at once, checks that the sender is the owner mobile, answers STOP, START, and HELP with fixed texts, and gives a reply to an owner prompt to the owner prompt store ([`owner-prompts.md`](owner-prompts.md)). It writes every other text to the owner message record and posts it to `POST /in` of the `joshu_sms` listener on `127.0.0.1`, with the Bearer key of the gateway. The chat id of the owner on `joshu_sms` is the owner mobile in E.164. When the listener is down, the text waits in the pending file, the owner gets one short text that the box will answer shortly, and the box posts the text again every 30 seconds.
   - **Slack and Telegram.** The Hermes platforms receive the message. The `pre_gateway_dispatch` hook writes it to the owner message record, and for a mention at the top level of a Slack channel it adds the Slack channel window (see "Slack channels" below).
   - **jChat text.** jChat keeps its client of the api_server, because the jChat app shows tool events that a platform plugin does not carry. The Joshu API writes each owner message and each reply to the owner message record.
   - **Email.** The mail sync checks each email of the owner after the stale check and the dedup check, before the classifier. An email to the companion alone has the owner as sender, an address of the companion in To or CC, and only addresses of the owner or the companion in To, CC, and BCC (`isOwnerEmailToCompanionAlone` in `src/ea/ownerAgentInboxMail.ts`). Such an email gets no triage stub and no ingress task. Joshu writes it to the owner message record with channel `email` and posts it to `POST /in` of the same listener as `joshu_sms`, with `platform: "joshu_email"`. The chat id is the id of the email thread, so each email thread is one owner email chat with its own session. The text of the turn is the thread block (the subject, the addresses, the thread id, the message id, the provider, the path of the mail mirror, the names of the attachments, and an open owner-OK question of the thread), then the latest message without the quoted earlier messages. A forward keeps the forwarded email. A pure acknowledgement such as "Thanks!" with no attachment gets no turn and is only written to the owner message record. The `send` of `joshu_email` posts the reply to `platform-send`, which emails the owner only, as a reply to the latest email of the owner in the thread with the subject of the thread. An email of the owner with anybody else on it, also only in CC or BCC, goes through mail ingress as before.
   - **Phone call and voice chat in jChat.** The voice service is the client. See "Voice" below.
2. Before the model runs, the `pre_llm_call` hook fetches the project block (`GET /api/owner-projects/block`) and adds it to the turn. The hook runs on `joshu_sms`, `joshu_email`, `joshu_inbox`, Slack, Telegram, and the api_server, and in a Kanban worker of a task (tenant `owner`) or of an owner email. On the four written channels of the gateway, the text also has the setup mention of the day when one is due. It does not run in a Hermes cron job, the team stand-up, or another Kanban worker. It fails open: when Joshu does not answer in 3 seconds, the turn runs without the block.
3. The companion reads the block and the message. It gives a quick answer when it can answer from the context or with one quick read. For any other request it calls `task_start` with the project: a project that exists, a new project that it names, or none for project `other`. It tells the owner that it is on it, names the project, and, except by email, says that the owner does not need to wait. When a message fits more than one project or open question, it asks which one.
4. `task_start` makes the task: `kanban create --goal` on the project board, with tenant `owner`, `created_by` set to the creator, the assignee of the default profile, and the project folder as the workspace. It writes the task file, subscribes the Kanban task to chat `owner` of `joshu_inbox` in mode `wake`, and writes the start to the owner message record. A request with a message id gets an idempotency key, so a retried message makes no second task.
5. The dispatcher of the gateway starts a worker for the Kanban task. The worker runs in one session until the judge agrees that the work is done, or until it blocks the Kanban task with block kind `needs_input` for the owner or another person.
6. When the Kanban task is done or blocked, Hermes wakes the companion in the owner inbox with the Kanban event. That turn has the project block and the origin of the task, and it writes the result in plain words. Mode `wake` keeps the raw Kanban notice away from the owner. For a question, the owner gets the block reason that the worker wrote, not the text of the turn (see the decision of 2026-12-04).
7. The `send` of `joshu_inbox` posts the text with the task id to `POST /api/owner-projects/outbox/platform-send`. The owner outbox makes an outbox item of kind result, question, or failed, and the next pass routes and sends it (see "The owner outbox" below). The text of an outbox item of kind question is the block reason of the Kanban task, and the text of the turn only when the Kanban task has no block reason (`inboxMessageText` in `src/ownerChannel/outbox/routes.ts`).
8. The owner answers on any channel. The companion turn on that channel sees the open question in the project block and calls `task_answer`, which adds the answer as a Kanban comment and unblocks the Kanban task, so the worker continues.

### The next step of a task

The next step comes from the Kanban status and the task file. A closed task is `done` or `archived`. Status `ready`, `todo`, or `running` means that the companion acts next. Status `blocked` with block kind `needs_input` (or a block by the worker) means that the owner acts next, or another person when the task file names one in `waitsOn`. Any other block, for example a capability or a transient block, means that the companion acts next or says why it cannot. A to-do that is not closed has no next step: nobody works on it until the owner starts it.

A task that is blocked again and again stays blocked with its latest reason. The box never splits a task into other Kanban tasks and never rewrites its title or its body, so a task keeps one worker and the words of the owner. The Kanban bridge and a Hermes patch hold the rule (see [The bridge names the board of each action](../kanban/hermes-kanban-engine.md#the-bridge-names-the-board-of-each-action)).

The task file adds only what Kanban has no field for: the kind of the task (work, question, or to-do), the creator, the origin of the request, the person that the task waits on, whether the owner held the task with skip, the named channel ("text me when it's done"), and a linked Kanban task on another board. A task whose file is missing still works with the defaults: next step the owner when blocked, not held, origin unknown. The morning cleanup of the proactive tick removes each task file whose Kanban task is gone or archived.

### Changes to a task

Each tool that changes a task needs the task id, and it returns the state of the task after the change. The companion says a change to the owner only after the tool returned it. A failed Kanban call returns an error and no change.

- `task_answer` adds the answer as a comment, completes a question task, or unblocks a work task. For a task with a linked Kanban task, it also adds the answer to the linked Kanban task and unblocks it.
- `task_add_detail` adds the detail as a comment. When the worker of the task runs, it also reclaims the Kanban task (`kanban reclaim`): Hermes stops the worker and puts the Kanban task back to `ready`, and the next run reads every comment. When the task waits on another person, it unblocks the task and clears that person, so the work runs again and can act on a correction, for example a corrected email address. A task that waits on the owner stays blocked.
- `task_wait_on` blocks the task for another person, or clears the wait.
- `task_complete` is the owner input complete. It closes the Kanban task with a comment.
- `task_delete` is the owner input delete. It cancels the Kanban task, which stops the worker and archives the Kanban task. When a team asked for the task, the companion tells the team. The owner outbox drops the open items of the task.
- `task_hold` is the owner input skip. It sets `held` on the task file, so the task stays open and gets no nudge until the owner brings it up.
- `task_start` with kind `todo` saves something for later. The companion makes one to-do for each item that the owner asks it to save. Hermes never dispatches a Kanban task without an assignee, so no work runs, and the nudges and the owner outbox have nothing to send about a to-do. The project block and `task_list` list the to-dos apart from the counts by next step.
- `task_begin` starts a to-do when the owner says to. It makes a work task in the same project with the title and the body of the to-do and the words of the owner, then completes the to-do with the comment "started as task `<id>`". When the new task fails, the to-do stays open and the tool returns the error.

### The thread holder of a mail thread

The open task that works on a mail thread is the thread holder of the thread. A thread with a thread holder has one worker: the box makes no meeting task for it, and each later email on the thread goes to the task. A task becomes the thread holder in two ways.

- **A send.** When the work on a task emails a person other than the owner, the worker passes its Kanban task id as `kanbanTaskId` to `nylas_send_message`, and the send route writes it as `owner_task_id` to the outsider send record (`connectors/_state/outsider-sends.jsonl`), but only when the Kanban task has a task file.
- **A handoff.** When a mail worker hands an email to a task with `mail_handoff_track_task`, `handoffMailToTrackTask` in `src/ea/mailCron.ts` writes a line `kind: "task_thread"` to the outsider send record, with the Kanban task id and the thread id of each copy of the thread. It does this only for a Kanban task with the owner-task mark (tenant `owner`). The answer of the tool then has `thread_holder: true` and a note that the mail worker files the email only. A handoff to a track writes no line and answers as before.

`threadHolder` in `src/ea/outsiderSendRecord.ts` reads both kinds of lines, and the latest line that matches gives the task. A send matches by its thread id, its message id, or the message that it replied to. A handed thread matches by one of its thread ids. The caller then asks the task service whether the task is open, because a closed task holds nothing.

Each email reaches a box twice: as a copy in the Gmail of the owner and as a copy in the inbox of the companion. The two copies have different thread ids. `resolveMailCoordinationScope` joins them through the RFC Message-ID, and each caller passes the thread ids of all copies to the lookup. Three places call it:

1. `queueMailIngressTask` resolves the coordination scope once and looks up the thread holder. For an open task, `outsiderReply` adds the comment "## Reply from <sender>" with the text of the email, unblocks the task when the task waits on that person, or reclaims a running worker so that the next run reads the comment. The ingress task is still made, so the email is filed. `buildMailIngressTaskBody` gets the Kanban task id of the thread holder and writes a body that allows filing only: `handed_to_task`, `scheduling_eligible: false`, `allowed_actions: file`, and no line for a new meeting task, for an owner-OK question, or for a file-only notice. The handoff line for an open meeting task of the thread stays.
2. `queueSchedulingMeetingTask` looks up the thread holder before the check of the coordination scope and before any Kanban call. For an open task it makes nothing, and route `POST /api/ea/scheduling/meetings` answers status 200 with `action: "held_by_task"`, the Kanban task id, the board, and a note for the worker. When the worker passes no thread id, the mail mirror gives it.
3. The handoff route writes the `task_thread` line, as described above.

A new email of a person in a new thread does not reach the task through a send line. It reaches the task when the mail worker finds the task in the track list and hands the email to it, and from then on the task holds that thread too.

The companion context (`ownerProjectsContextLines` in `src/hermesContextFile.ts`) tells the companion to pass a correction of an open task to the task with `task_add_detail`, and not to send the email or book the event in the chat turn. No code checks this sentence.

### Projects

A project is a folder `<files>/Projects/<project slug>/` and its project board `project-<project slug>`. The project names that the owner sees are in `projects.json`. Project `other` holds the tasks that fit no project. The project of a team is board `team-<team slug>`.

- `project_create` makes the project folder, the project board, and the name that the owner sees.
- `project_merge` makes each open Kanban task of the first board again on the second board, with its title, body, comments, tenant, creator, assignee, and block, and archives it on the first board. It reclaims a running Kanban task first. Then it moves the files and archives the first project and its board. Mail ingress files a thread of a merged project into the project that it was merged into.
- `project_rename` makes a project with the new name and merges the old project into it, because the slug of a board cannot change and the folder and the board must keep the same project slug for mail ingress.

### The morning cleanup

Once each owner-local day, at the first proactive tick at or after 6:00, `runMorningTaskFileCleanup` in `src/proactive/tick.ts` runs four steps:

1. `cleanupTaskFiles` removes each task file whose Kanban task is gone.
2. `writeFinishedTaskEntries` writes a finished task entry for each task that finished since the last run. One call of the Kanban bridge action `board_activity` reads the project boards of all projects except the team projects, in one Python process. For each project board it returns the number of open Kanban tasks, the time of the last change, and each done Kanban task that finished after the older of the times `finishedTaskEntriesThrough` and `finishedTaskRetainThrough` of the proactive state and has tenant `owner`, or has no tenant and no idempotency key. A task with no tenant and no idempotency key was made with the Kanban tool of Hermes by a worker or the companion, or is an owner task from before the tenant existed. Mail ingress, mail tracks, and the other Joshu jobs always set an idempotency key, so they get no entry; their workers write the journal themselves. For each of these tasks, the step appends a section to `Projects/<project slug>/journal_<owner-local date it finished>.md`: the heading `## Finished task: <title> (<task id>)`, the time it finished, the summary of its last run (or of its `completed` task event), the task lesson on its own line `Lesson:` when the metadata of the run has key `lesson`, the other metadata of the run, and the last comment of the worker, each part cut at 2,000 characters. The opening post of each work task (`taskBody`) asks the worker for the task lesson: one to three plain sentences on what worked, what did not, and what to do the next time. A heading with the task id that is already in the file means the entry is there, so a run that stopped halfway can run again. When every entry is written, the step stores the newest finish time in `finishedTaskEntriesThrough`; when a write fails, it keeps the old time.
3. `saveFinishedTaskEntries` saves the finished task entry of each task that finished after `finishedTaskRetainThrough` to Hindsight memory, from the same report, oldest first and at most 50 in a run. It sends one memory item for each finished task with `POST /v1/default/banks/<bank>/memories` (`saveHindsightMemories` in `src/hindsightClient.ts`): the text of the entry as the content, the task id as the document id, the time it finished, and the project slug. Hindsight replaces the memories of a document id that it already has, so a task that is sent again leaves one memory. When Hindsight takes the items, the step stores the newest finish time in `finishedTaskRetainThrough`; when the save fails, it keeps the old time, and the next run sends the same tasks. A run does not end inside a group of tasks with the same finish time.
4. `archiveQuietProjectBoards` archives each quiet project board in the same report with the bridge action `archive_board`: no open Kanban task, no change for `JOSHU_PROJECT_BOARD_ARCHIVE_DAYS` days (default 30; 0 turns it off), and no finished task after the older of `finishedTaskEntriesThrough` and `finishedTaskRetainThrough`, so a project board keeps its finished tasks readable until each has an entry and a save. The project board of project `other` and the project boards of teams stay. Steps 3 and 4 do not run when step 2 failed; step 4 runs when step 3 failed.

Hermes moves an archived board to `kanban/boards/_archived/` and leaves a `board.json` with `archived: true` at the old slug, and its Kanban notifier and dispatcher no longer open the board. `listKanbanBoardSlugs` in `src/proactive/boards.ts` leaves out both, so `ensureBoard` sees no board for the project, and the next task of the project calls `ensure_board`, which makes a new, empty project board. The project folder stays, so the project stays in the list of projects.

### The project block

The project block is at most 4,000 characters. It has a short rule text, the project that the owner talked about last with its channel, up to six open questions to the owner, the owner reminders of the last 24 hours (at most three), and the active projects. Joshu sends an owner reminder without a companion turn, so the block is where a turn sees that a short "done" can answer one, and it says when a message about a task went out after it. An active project has an open task or an owner message or a task in the last 30 days. Each project line has the counts of open tasks by next step and up to four tasks with their ids. The projects are ordered by their latest owner message or task, and when the block must shorten, the oldest projects leave first, with a line that says how many are not listed.

### The owner outbox

The owner outbox takes each message that the box starts about a task: the result and the question from the owner inbox, the nudge, the team message, and the updates of a recurring report by text, Slack, or Telegram. An update by email stays a direct send, because it carries the PDF. A reply in a chat turn is not an outbox item. On `joshu_sms`, the `send` of the platform hands the reply to the owner outbox, which sends it at once by SMS with the delivery receipt.

A pass runs every 10 seconds and after each new item. It routes each open item to a direct channel, a channel that alerts the owner, in this order, with the first route that can deliver (`taskRouteCandidates` in `src/ownerChannel/outbox/taskPolicy.ts`):

1. The named channel: the channel named for the item, then the named channel of the task ("text me when it's done").
2. The live phone call of the owner.
3. The origin channel of the task, when it is a direct channel or jChat: a callback for a task from a phone call, SMS for a task from a text, a reply in the thread for a task from an email of the owner, the direct message for a task from a Slack or Telegram direct message, and jChat for a task from jChat. A task from a Slack channel, a group message, a reminder, or a team has no origin route.
4. Each channel of the channel order of the owner (`ownerChannelOrder` in the Telephone settings, default `sms`, `email`, `slack`, `telegram`).

When the route is `email` and the owner asked for the task by email, the email is a reply to the latest email of the owner in the thread of the request, with the subject of that thread (`emailAddressFor` in `taskPolicy.ts`, the email branch of `taskSenders.ts`). Any other outbox item on route `email` is a new email.

A route is skipped when its channel is not set up on the box, when it already failed for the item (an undelivered SMS, a callback that did not reach the owner, a bounced email, two failed sends), or, for a callback, when the time is outside the call window of `src/realtimeGoals/callbackWindow.ts`. A Slack or Telegram channel of the order needs a direct message of the owner in the owner message record of the last 30 days; without one it is skipped. Slack and Telegram items go out with `hermes send --to <platform>:<chat>[:<thread>]`, which uses the credentials of the gateway, so a bot token that only sits in the Hermes settings works. A text keeps the SMS receipt and the 10-minute settle of the owner outbox. An item that no route delivers stays open, and jChat shows it as a surface event the next time the owner opens jChat. It counts as heard when jChat showed it. A question or a nudge leaves jChat when its Kanban task does not wait on the owner anymore ([`jchat.md`](jchat.md)). Each pass plans the item again, so it goes out as soon as a direct channel becomes usable.

A callback of a task is one call. The owner outbox of tasks hands the item to the realtime-goal outbox with flag `singleTry`, which places one call after its settle of 60 seconds. When the call does not reach the owner (no answer, busy, voicemail, a failed unlock, or a call that cannot be placed now), the realtime-goal outbox cancels the item without a text and without a backoff count, `settleHandoffs` records a failed voice attempt, and the next pass sends the item on the next channel, so a missed callback becomes a text within about 10 seconds after the call ends.

A delivery status notice in the companion mailbox that names an address of the owner marks the email of an outbox item undelivered and opens the item again (`src/ownerChannel/outbox/emailBounce.ts`, called from the triage step in `src/ea/triageStub.ts`). The notice matches the item whose email provider id it quotes, else the newest item with a delivered email in the 24 hours before the notice. Each send goes to the owner message record.

The realtime-goal broker does not start its goal ticks. Only a pass of its outbox runs every 10 seconds, because it keeps the presence of a live call and places callbacks for the owner outbox of tasks.

### Voice

On a phone call and in a voice chat in jChat, the voice agent starts a task with `start_task`, which answers within 900 milliseconds also while Joshu still files the task, and it keeps talking. A `think` call that passes the voice time budget becomes a task with the words of the owner. The opener and each `think` call get the project block. When the work takes long on a phone call, the voice agent tells the owner that it will call back when the task is done or needs the owner, and names the route that the owner outbox will use after the call (`GET /api/owner-projects/tasks/:id/route`). A channel that the owner names ("text me") goes to the task file as the named channel, at the start with `start_task` or later with `task_channel`. When the talk ends, the voice service posts the transcript to `POST /api/owner-projects/voice/transcript`. The route writes each turn to the owner message record, answers at once, and starts one api_server run that makes a task for each request of the talk that has no task yet and adds the notes of the talk to the journals of the projects. [`voice-agent-tools.md`](voice-agent-tools.md) has the details.

### Nudges and Multiplayer

The proactive tick reads the Kanban tasks with tenant `owner` that are blocked with `needs_input`, and it leaves out each task that is held or waits on another person. It keeps its daily limit, its quiet hours, and its morning cleanup. [`cross-board-readers.md`](../kanban/cross-board-readers.md#nudge-wait) describes the nudge wait, the expired sign-in links, and the declined nudges, and gives the reasons. The nudge goes through the owner outbox, with no reference line, and the owner answers in plain words on any channel. The nudge reply words (DONE, CLOSE, KEEP, MORE, LESS, USEFUL, and the others) are not parsed. The owner changes the nudge settings in plain words, and the companion calls `nudge_settings`.

A team board `team-<team slug>` is the project board of the team project. A team question and a team commitment are tasks with creator `team:<team slug>`. `team_tell_owner` sends through the owner outbox with no reference line, and the limit of 3 messages for each team each day stays.

The boards `ea-scheduling` and `ea-owner-reply` keep their Kanban tasks. When a worker of those boards needs the owner, it calls `task_start` with kind question in the project of the thread, or in project `other`, with a link to its own Kanban task. `task_answer` on that question adds the answer to the linked Kanban task and unblocks it.

### Gateway settings

`ensureJoshuHermesConfig` in `src/hermesApi.ts` puts plugin `joshu-owner-projects` into `plugins.enabled`, takes plugin `joshu-realtime-goals` out, and writes these settings into the Hermes config:

- `display.busy_input_mode: queue`, for the whole profile, so that a second message waits for the running reply and gets its own answer, also across a gateway restart.
- `streaming.enabled: true`, with `display.platforms.<platform>.streaming: false` for `joshu_sms`, `joshu_email`, `joshu_inbox`, `slack`, and `telegram`, so that only jChat streams.
- `platforms.joshu_sms`, `platforms.joshu_email`, and `platforms.joshu_inbox`, with the one allowed sender `owner`.
- `gateway_restart_notification: false` and a home channel for `joshu_sms`, `joshu_email`, `joshu_inbox`, `slack`, and `telegram`, so that the owner gets no restart notice and no notice that a home channel is not set. The home channel of `joshu_sms` is the owner mobile, of `joshu_email` chat `owner-email`, of `joshu_inbox` chat `owner`, and of Slack and Telegram the first allowed user, unless the box sets one. The `send` of `joshu_email` refuses chat `owner-email` with 403, because that chat has no email of the owner, so a notice of the gateway never reaches the owner by email.
- `strict_mention: true` for Slack, so that the companion answers a channel message only on a mention.

### Approval prompts of Hermes

Each Hermes approval prompt is an owner prompt: the approval transport of plugin `joshu-owner-prompts` hands it to the owner prompt store, and no prompt text of Hermes goes through the `send` of `joshu_sms`, `joshu_email`, or `joshu_inbox`. An owner prompt of an SMS turn or of a task goes to the owner by SMS, and in an email thread Hermes denies the step at once. The owner answers YES or NO with the number of the request. The `send` of the three platforms drops the approval timeout notice of the gateway. See [`owner-prompts.md`](owner-prompts.md).

### Slack channels

In a Slack channel, the companion answers only a message that mentions it. For a mention at the top level of a channel, the `pre_gateway_dispatch` hook reads the channel history with the bot token in the Hermes process and adds the Slack channel window to the message: the last 20 messages of the channel, none older than 24 hours, each line cut to 500 characters. A mention inside a thread already gets the thread from the Slack adapter of Hermes. The window is a read of the moment, so a message that the owner wants the companion to see from earlier must be pasted or linked. [`slack-chat.md`](slack-chat.md) describes the rest of Slack chat.

### Migration and rollback

Every box runs owner projects from its first start on a release after 0.1.70. No setting turns it off: the code does not read `JOSHU_OWNER_PROJECTS`, which turned owner projects on in releases 0.1.69 and 0.1.70, and a value that an environment file still has does nothing. `JOSHU_OWNER_PROJECTS_STATE_DIR` stays, because it is the path of the state folder.

The first start on such a release does three things:

1. It removes the Hermes Admin shortcut from the desktop of a box that Joshu runs (a box with a control plane URL and an instance id). A self-hosted box keeps the shortcut.
2. It writes the gateway settings above.
3. It moves each open realtime goal to a task in its project or in project `other`, and archives board `realtime-goals`, without a message to the owner. The migration runs once, and the marker file `realtime-goals-migrated.json` in the owner-projects state folder records the run. A run with a failed goal writes no marker, and the idempotency key of each Kanban create keeps a second run from making a second task.

The route `GET /api/owner-projects/status` always answers `enabled: true`. On a Compose host, the voice service is its own container and can run the older version for some minutes during an update. An older voice service reads a 404 answer as "off", and it would then make realtime goals that nothing works on. The next release removes the route, the folder `src/realtimeGoals/`, and plugin `joshu-realtime-goals`, which no box loads. The call presence, the callbacks, and the voice routes still live in that folder, so they move to `src/ownerChannel/` first.

Blocked Kanban tasks that are not tasks of the owner stay on their boards. The proactive tick does not read them, so the owner gets no nudge about them.

Rollback: put the box back on release 0.1.70, which still reads `JOSHU_OWNER_PROJECTS`. Choose the value in the environment file of the box before the rollback:

- **The problem is not in owner projects.** Set `JOSHU_OWNER_PROJECTS=1`. The box keeps its tasks, its questions, and their delivery. This is the default choice.
- **The problem is in owner projects.** Leave the variable out. The box runs the old paths of release 0.1.70. The tasks stay on their project boards as Kanban tasks, but their results and questions do not reach the owner until the box gets a fixed release.

## Channel choice

The channel order of the owner is the list of direct channels (`sms`, `email`, `call`, `slack`, `telegram`) that the owner outbox of tasks tries in step 4 of its route order. The box keeps it as `ownerChannelOrder` in `.joshu/telephone/settings.json`. `resolveOwnerChannelOrder` in `src/telephoneSettings/resolve.ts` returns the saved order, or `sms`, `email`, `slack`, `telegram` with `email` first when the saved channel choice is `email`. `call` is not in the default order, so an owner who never called gets no calls. The owner changes the order in the Telephone app, or by asking the companion, which calls the connectors MCP tool `owner_channel_order_set` and the localhost route `PUT /api/owner-channel/order`.

The channel choice says how the box reaches the owner when the box starts a text: `sms` or `email`. It is now the first of `sms` and `email` in the channel order, and `resolveOwnerChannelChoice` derives it, so each older rule that reads the channel choice follows the order. A save of the channel choice moves that channel to the front of a saved order. The owner sets the channel choice in Welcome (step "Schedule & email", shown next to the owner mobile), in the Telephone app, or by asking the companion, which calls the connectors MCP tool `owner_channel_set`. That tool calls the localhost route `PUT /api/owner-channel`. All three paths use `validateOwnerChannelChoice` in `src/ownerTextChannel.ts`, which refuses `sms` without an owner mobile and `email` without the companion mailbox and a work email of the owner.

The owner outbox of tasks reads the channel order as step 4 of its route order. These texts follow the channel choice:

- The owner text channel (`sendOwnerText`): nudges, owner reminders, recurring research reports, Multiplayer texts, and app events. With channel choice `email` it sends email only and never falls back to SMS.
- The realtime-goal outbox, wherever the box picks a text on its own: a phone request without a callback, a missed callback, phone unreachable, callback backoff, outside call hours, and a Slack or Telegram send that failed twice. `boxTextRoute` in `src/ownerChannel/outbox/outboxPolicy.ts` returns email for channel choice `email`, and otherwise SMS when SMS is usable for the item, else email.
- Texts during a phone call: the links of an answer and an answer that finished after a hang-up, and the lines that the voice agent speaks about them. The voice service reads the same settings file, so "I'll text you" becomes "I'll email you", and the voicemail notice of a missed callback plays clip `voicemail_notice_email`.
- The intake reply on a phone call names the delivery route that the owner outbox will use: a callback, a text, an email, or the next call.

What stays on SMS: approval requests of the action guard, the replies to an SMS of the owner, an outbox item from an SMS request, and a result for which the owner said "text me". These are answers on a channel that the owner chose for that message, or a safety check that must reach the phone.

Delivery route `email` sends from the companion mailbox to the primary work email of the owner through `sendOwnerEmail`, with a subject that names the title of the item. The outbox item counts as heard when the companion mailbox accepts the email. A reply of the owner to the companion alone is a turn on `joshu_email`, and a reply with anybody else on it goes through mail ingress.

Design decisions of the channel choice:

- **2026-11-23: the channel choice lives in the Telephone settings.** The voice service already reads that file on each call, and Welcome already writes the owner mobile there, so no new file and no new API call were needed. The agent profile of the companion mailbox was rejected, because the voice service does not read it. The owner-wide route of the owner outbox (`defaultRoute`) was rejected, because it expires after 24 hours and covers only the owner outbox.
- **2026-11-23: one check for "the box starts an SMS".** `ownerSmsAllowed` is true only with the Twilio SMS gateway, an owner mobile, and channel choice `sms`. The gateway check `twilioSmsGatewayEnabled` keeps its meaning, so approval requests and SMS replies do not change. Making the gateway check follow the channel choice was rejected, because approval requests would stop and the Telephone app would show the owner mobile as not linked.
- **2026-11-23: approval requests stay on SMS.** An approval request holds a write until the owner answers, and the reply YES or NO binds to the request by SMS. An email approval path would need a new way to bind the reply, so it is left for later.
- **2026-11-23: one text fallback in the owner outbox.** Before, five branches of `planOwnerDeliveries` each picked SMS, and a phone item on a box without an owner mobile waited with reason `sms_unavailable` without a time limit, although the box could email the owner. `boxTextRoute` now picks the route in one place, `planOwnerDeliveries` stays pure, and table tests cover each branch.
- **2026-11-23: Welcome asks only next to an owner mobile.** Without an owner mobile, the owner text channel already sends email, and saving `email` would keep the owner on email after a mobile is added later.

## Format of owner SMS text

Each SMS to the owner goes through `sendSms` (`src/twilioSmsSend.ts`), which folds the text to GSM characters (`smsGsmFold`) and splits a long text into SMS parts (`smsGsmParts`). Two kinds of text are prepared before that:

- The reply of a chat turn, and each text that the owner outbox sends by SMS (`src/ownerChannel/outbox/taskSenders.ts`), goes through `smsModelReplyPlaintext` (`src/smsModelReplyPlaintext.ts`). It removes markdown marks (bold, italics, inline code, code fences, headings, and quotes), changes a markdown link to `label: url`, changes each bullet to `- `, and keeps each line break.
- The completion summary of a realtime goal goes through `formatOwnerCompletion`, which puts one fact on each line, keeps each line that starts with a URL as it is, and adds a missing handoff link under "Open the live browser here:". It ends a line at the end of a sentence only when the next word starts with a capital letter or a digit and the word before the period is not a short abbreviation such as "Est." or "a.m.". It keeps one blank line where the summary has a blank line, and it keeps the space before a file extension such as ".png".

`smsGsmFold` drops the characters that are not GSM before it folds spaces, so a dropped emoji leaves one space. `smsGsmParts` ends each SMS part at a blank line, then at a line break, then at the end of a sentence, then at a space, so a list item stays in one SMS part.

Design decisions of the SMS text:

- **2026-10-21: SMS text has its own markdown cleaner.** Before, `smsModelReplyPlaintext` used the cleaner for text to speech, which folds each line break into a space and changes each blank line to ". ". A list of nine direct messages arrived as one line of 1,596 characters in 3 SMS, with one list item cut across two SMS. The cleaner for text to speech also dropped the URL of each markdown link. Changing that cleaner was rejected, because text to speech must fold lines.
- **2026-10-21: the completion SMS keeps links unchanged.** A handoff link on its own line became `Https://`, and the owner got the link twice. Now a line that starts with a URL keeps its case, the check for a missing link ignores case, and the label is neutral, because most browser handoffs are a sign-in or a code.
- **2026-11-02: the completion text keeps words and paragraphs whole.** A worker summary reached the owner as "saved as.png", with "Est." and "1636" on two lines and no blank lines between paragraphs. Now the layout removes a space only before a mark that ends a word, ends a sentence only before a capital letter or a digit and not after a short abbreviation, and keeps one blank line between paragraphs. A sentence splitter library was rejected, because one regular expression with a short list of abbreviations keeps the code small.

Limits: `sendSms` sends the SMS parts one after the other with no wait, and carriers do not promise the order of separate SMS. An emoji is dropped, not changed to a word.

## Design decisions

### 2026-11-29: A task is a goal-mode Kanban task with tenant `owner` on its project board

Decision: the task tools make each task with `kanban create --goal` on the project board of its project, with tenant `owner` as the owner-task mark, `created_by` set to the creator, and the assignee of the default profile. The next step comes from the Kanban status. A small task file in the owner-projects state folder adds the three fields that Kanban lacks: the person that a task waits on, whether the owner held the task with skip, and the origin of the request. Kanban stays the record of the state.

Alternatives: a Joshu task database, which an earlier design planned. Block kind `dependency` for "waits on another person".

Reason: a task database would be a second record of the same work, and every change would need to reach both. Hermes Kanban already runs the work, keeps the status, and survives a restart. A Kanban task without an assignee never runs, so the assignee is required. Block kind `dependency` was rejected, because Kanban turns a dependency block without a parent into `needs_input`, and a second block of the same kind goes to triage. A task whose file is missing still works with the defaults, so a lost file never loses a task.

### 2026-11-29: The companion changes tasks and projects with tools

Decision: the connectors MCP server has the task tools `task_start`, `task_list`, `task_answer`, `task_add_detail`, `task_wait_on`, `task_complete`, `task_delete`, and `task_hold`, and the project tools `project_list`, `project_create`, `project_rename`, and `project_merge`. Each tool that changes a task needs the task id and returns the state after the change, and the companion reports only that state. The companion judges which project and which task a message is about.

Alternative: a router model before the companion, as the realtime-goal broker had.

Reason: in one review, the router answered 12 of 18 owner replies after a nudge itself, and none of the 12 reached the Kanban task of the nudge. The companion sees the project block, the message, and the session, so it can tell what a short reply answers, and a tool result is the only proof that a change happened.

Two details of the tools follow from Hermes v0.23.5:

- **A detail restarts a running worker.** A Kanban worker runs in its own process, and its goal loop reads only the title and the body of the Kanban task, so a comment does not reach a running worker. `task_add_detail` adds the comment and reclaims the Kanban task, and the next run reads every comment. The new run starts from the task, its comments, and its workspace, so work in progress that is not in a comment or a file is done again. The worker is told to note progress in comments. When the reclaim fails, the comment stays, and the worker reads it on its next run.
- **A merge makes the open Kanban tasks again.** Hermes Kanban cannot move a Kanban task between boards, so `project_merge` makes each open Kanban task again on the second board and archives the old one. The new Kanban task has a new id, and a running worker of the old Kanban task is stopped and starts again on the new board. The owner sees the same task names in the same project. `project_rename` is a merge into a new project, because the slug of a board cannot change and mail ingress needs the folder and the board to share the project slug.

### 2026-11-29: Each turn gets the project block from one hook

Decision: one route of the Joshu API builds the project block from the project folders, the open tasks, the owner message record, and the owner reminders that were sent. Plugin `joshu-owner-projects` registers a `pre_llm_call` hook that fetches the block for each turn that answers the owner. The voice service fetches the same block for its opener and for each `think` call.

Alternatives: one shared session for all channels. A block that each channel builds in its own code.

Reason: the gateway keys sessions by platform and chat, and Hermes has no way to join them, so a shared session would need a Hermes patch. The hook fires on every surface of the gateway, so text message, jChat, Slack, Telegram, the worker of an owner email, and the owner inbox get the same block from one place. The block stays short (at most 4,000 characters), and turns on a test box read most of the prompt from the cache.

### 2026-11-29: Code keeps the safety and delivery rules, and the companion judges the rest

Decision:

| Fixed in code | Judged by the companion |
|---|---|
| Tasks change only through the task tools | Which project and which task a message is about |
| STOP, START, HELP, and replies to owner prompts | Whether a request is a quick answer |
| Results and questions go through the owner outbox | When to ask and what to ask |
| The nudge limits and the team message limit | The words of each message |
| A callback needs the yes of the owner | Whether a mail thread holds an action |

Alternative: keep the keyword handlers, the reference line of a nudge, and the router model of the realtime-goal broker.

Reason: the fixed rules protect the owner or keep a promise about delivery, so a model must not be able to skip them. The rest is language, and fixed rules for language misread owner replies: the nudge reply words and the router sent many answers to the wrong place. Each rule that stays in code is one that a test can check.

### 2026-12-04: The owner gets the question of a task as the worker wrote it

Decision: for a message of the owner inbox whose task waits on the owner, the owner outbox sends the block reason of the Kanban task and drops the text of the owner inbox turn. The text of the turn goes to the owner only when the Kanban task has no block reason. A result keeps the text of the turn.

Alternatives: a rule in the platform hint of the owner inbox that the companion copies the question word for word. A `pre_gateway_dispatch` hook that skips the owner inbox turn for a block and posts the block reason itself.

Reason: on a test box, the owner inbox turn rewrote the question "Approve them and I'll make the scene 1 clip" into an offer to make all three clips in one pass, and for an earlier question of the same task it added a note about an older task from the same long session. The platform hint already asked for the one question in plain words, so a rule for the model does not keep the words. The owner says yes to the exact words of a question, and the worker already writes the block reason for the owner, so the box sends those words. The hook was rejected because whether a Kanban wake passes `pre_gateway_dispatch` depends on the delivery path of the Hermes version, while the route of the owner outbox is one place in Joshu that every question passes. The cost is one owner inbox turn for each question whose text is dropped. The worker can write markdown in a block reason, so the SMS route of the owner outbox passes each text through `smsModelReplyPlaintext`, which removes the marks and keeps the words, the line breaks, and the links.

### 2026-12-05: An email of the owner to the companion alone is a companion turn on platform `joshu_email`

Decision: the mail sync hands each email of the owner to the companion alone to a third platform of plugin `joshu-owner-projects`, `joshu_email`, through the same listener, pending file logic, and `platform-send` route as `joshu_sms`. The chat id is the email thread, and the `send` of the platform replies to the latest email of the owner in that thread, to the owner only. An email with anybody else on it, also only in CC or BCC, stays on the mail path, where it allows only filing, a meeting through the meeting steps, and the file-only notice. Mail ingress makes no new owner-reply task.

Alternatives: keep the ingress worker for owner email and give it more context. Put an owner email into the chat session of `joshu_sms`.

Reason: before, the classifier, the ingress worker, and the owner-reply worker each decided part of the answer to one owner email, and on a test box an owner email got a wrong answer about who was on the thread and no answer to a request to save items for later. One handler for each email removes that split: a companion turn has the project block, the task tools, and the session of the thread, the same as a text. A separate chat for each email thread keeps each reply in the right thread, the same as a Slack thread. Hermes runs a turn for each message that it gets, so a pure acknowledgement is skipped before the gateway. When the listener does not take an email within 60 minutes, Joshu files it through mail ingress with `allowed_actions: file,tell_owner`, so the owner gets the file-only notice instead of silence.

The thread block is part of the text of the turn, not a second block of the `pre_llm_call` hook. The mail sync already has the mirror, the addresses, and the attachments at hand, and the text of the turn stays in the session, so a later turn of the same thread still has the message id that `scheduling_create_meeting_task` needs.

### 2026-12-05: A to-do is a task without an assignee

Decision: `task_start` with kind `todo` makes a Kanban task with tenant `owner` on the project board, with no assignee and no goal mode, and a task file with kind `todo`. `task_begin` makes a new work task from the to-do and completes the to-do.

Alternative: give the to-do an assignee and goal mode when the owner starts it.

Reason: a Kanban task without an assignee never runs, so a saved item needs no new state in Joshu. The Kanban actions of the bridge cannot set the assignee or the goal mode of a task that exists, and a new work task reuses the tested path of `task_start`.

### 2026-12-08: The box reaches the owner on a direct channel in the order of the owner

Decision: the owner outbox of tasks sends a result or a question on the named channel of the task, then a live call, then the origin channel when it is a direct channel or jChat, then the channel order of the owner. jChat is a route only for a task from jChat, or when no direct channel works. A task from a phone call gets a callback without a yes, and a callback that does not reach the owner hands the item to the next channel at once.

Alternatives: keep the five steps and add the channel order as one more step. Keep the callback yes and make the voice agent ask for it on every call. Let the realtime-goal outbox text after a missed callback, as it does for realtime goals.

Reason: the old order sent an item to the channel where the owner last wrote, and a phone call did not count. On a test box, an order on Amazon stopped at its question, the owner had asked on the call for a text, and the question went to jChat, which does not alert the owner. With the channel order as one more step, the latest written channel would still win for most owners. A callback yes depends on the voice agent asking at the right time, and it did not ask on that call. The realtime-goal outbox picks its text route from the channel choice and the outbox of tasks would not see its attempt, so a missed callback is cancelled there and the outbox of tasks picks the next channel from its own order. The cost is a call that the owner did not ask for; the voice agent says on each call that it will call back and that "text me" gets a text instead, and calls happen only inside the call window.

### 2026-12-12: Every box runs owner projects, with no switch

Decision: the function that read `JOSHU_OWNER_PROJECTS`, the variable, and each old branch left the code in one change. A box goes back with release 0.1.70, not with a setting.

Alternative: keep the switch and make it on by default.

Reason: with a switch, one setting could still put a box back on the old paths, and each later change to a message of the owner would need tests for both paths. The switch was also a source of faults: the connectors MCP server asked the Joshu API for it, so the companion had no task tools for up to a minute when the API did not answer.

Three smaller choices belong to this decision:

- **The old code leaves in two steps.** The old branches outside `src/realtimeGoals/` left with the switch. The folder and plugin `joshu-realtime-goals` leave in the next release. The alternative, both at once, would move the phone code (call presence, callbacks, and voice routes) in the same step, and that code needs live calls to test. The folder is not a way to go back, because nothing starts the old path. The later step must keep the migration and the reader of the old `state.json`, or first check that each box has the marker file, because a box can skip a release.
- **Older blocked Kanban tasks do not become tasks of the owner.** Most of them are mail follow-ups on project boards. As tasks they would fill the answer to "What's open?" and cause nudges, and in the review of 31 nudges only 5 got an owner reply on the right Kanban task.
- **The companion handles "done" after an owner reminder.** The old path stopped the last owner reminder in code when the owner texted DONE. Now the text goes to a companion turn, and the rules in `HERMES.md` say that such a text is about the owner reminder that was sent last, unless a nudge came after it. The alternative, code for this one word, was rejected: fixed replies in code are for safety only, and the companion can ask when there are several owner reminders.

### 2026-12-17: The box writes the outcome of each finished task to the journal, then archives quiet project boards

Decision: each morning, the box copies the outcome of each finished task from its project board into the journal of its project, and only then archives each project board that has no open Kanban task and no change for 30 days.

Context: the Hermes gateway reads every live Kanban board on timers (the Kanban notifier every 5 seconds, the dispatcher every 60 seconds), and one project board per project adds up. On one busy box the gateway had 86 live boards, 23 of them empty, and ran at 80 to 140 percent of one processor together with a large session history. The session prune now deletes worker sessions after 7 days (see [Session history](../hermes-integration.md#session-history)). The outcome of most tasks lived only on the project board: on that box the result field was empty for 147 of 150 done tasks of project `other`, and the outcome was in the summary of the last run and the last comment of the worker.

Alternatives:

- Ask a model to summarize each worker session. This costs one model call for each task, it needs the worker session that the prune deletes after 7 days, and a summary can leave out or change a fact.
- Send the outcome to Hindsight. Each retain runs a fact extraction, which is a model call, and Hindsight can be down for days. A project file is a record that the owner can read and that the companion already searches. A later change can add Hindsight on top.
- Write the entry when the task finishes, from the gateway. This needs a hook in Hermes or in the completion notice, and a failure there loses the entry. The daily run with a stored time tries again by itself.
- Archive the project as well. The owner still talks about an old project, so only the project board goes.
- Archive at the box start, like the session prune. The start has a time budget, and the morning cleanup already has the owner-local day and a place to retry.
- Let a skill decide which board to archive. The rule is mechanical, and a model turn costs more than the check.
- Check the archive mark only in `ensureBoard`. The other readers of the board list (the cross-board Kanban reads, the Gmail reply check, the instance failure check) would still read archived boards.

Reason: the worker already wrote a short account of its work, so copying it costs nothing and says only what the worker said. The journal is a project file, so the outcome stays searchable after the session prune and after the archive of the project board. Project `other` gets entries too, because most tasks of the owner land there. Tracks and ingress tasks get none, because their workers write the journal themselves.

### 2026-12-17: Each finished task entry carries a task lesson and goes to Hindsight memory once

Decision: the worker of an owner task writes a task lesson in the metadata of its completion, and the finished task entry shows it on a line `Lesson:`. Each morning, after the journal step, the box saves each new finished task entry to Hindsight memory, one save for each finished task, with the task id as the document id.

Context: after the session prune, the outcome of a task stays in the journal, but how the worker got there does not, and the Hindsight plugin does not save the turns of Kanban workers (`retain_kanban: false`), because those saves made nearly all calls of the Hindsight model.

Alternatives:

- Turn the saves of Kanban worker turns back on. This brings back the cost that `retain_kanban: false` removed: one fact extraction for each worker turn.
- Ask a model to summarize the worker session before the prune. One more model call for each task, days after the work.
- Put the lesson in the short result. The owner gets the short result as the answer, and a lesson there is noise for the owner.
- Let the worker save with the tool `hindsight_retain`. A worker can forget it, and the save would come before the box knows that the task is done.
- Archive quiet project boards without waiting for the saves. The bridge does not read the finished tasks of an archived board, so a finished task that was not saved before the archive would never be saved.

Reason: the worker knows the lesson at the end of its own turn, so the lesson costs no model call. One save for each finished task costs one fact extraction for each task instead of one for each worker turn. The document id makes a repeated save replace the first one, so a run that fails and runs again leaves one memory. A separate stored time lets Hindsight be down without holding back the journal.

### 2026-12-20: The task that works on a mail thread holds the thread, and the thread gets no second worker

Decision: the outsider send record names the task for each thread that a mail worker handed to a task, next to the sends of a task. One lookup, `threadHolder`, serves mail ingress, the route that makes a meeting task, and the handoff route. A thread with an open task gets no meeting task, each later email on it goes to the task, and the ingress task of such an email allows filing only. A thread is all its copies: the lookup compares the thread ids of the copy in the Gmail of the owner and of the copy in the inbox of the companion.

Context: on one box the owner asked for a meeting with two other people, and a task did the work. The first email of the task went to wrong addresses. The owner gave the right ones in the chat, and the companion sent the corrected email from the chat turn, so the send had no task. When a guest replied, the mail worker found the task in the track list and handed the reply to it. The ingress task still allowed scheduling, so the mail worker also made a meeting task. The task and the meeting task each sent a calendar invite for the same meeting, two minutes apart, at two times. Three gaps let this happen: a send from a chat turn names no task, nothing recorded the handoff as a fact about the thread, and the check for a second worker knew only meeting tasks and owner-reply tasks.

Alternatives:

- Find the task by the thread id in its body. The handoff writes the mail mirror of one copy into the body, the box should not change the body of a task, and a planned change turns the handoff to a task into a comment.
- Keep the threads in the task file. The lookup would read every task file at each ingress task.
- Put the task into the registry of coordination scopes. The id of a coordination scope includes the participants, so it changes when a person is added to the thread, and no code removes an entry.
- Tell the mail worker only in its skill. The mail worker made the right handoff and still followed the scheduling line of its ingress task. A second worker costs emails and calendar invites to people outside the box, which the owner cannot take back.
- Answer the meeting task route with status 409. The route answers status 200 with the Kanban task that has the matter when a meeting task exists, and a worker reads an error as a fault to try again or to report.
- Refuse an email to an outsider from a chat turn while a task is open. Code cannot tell whether an email from a chat turn belongs to an open task, and the companion may send a short email that no task covers. The companion context has a sentence in its place, and the handoff of the first reply gives the thread to the task also when the companion ignores the sentence.

Reason: the outsider send record is the file that the lookup already reads at each ingress task, and it already holds a line that is not a send (the owner-OK question). An older Joshu API skips a line of a kind that it does not know, so a rollback needs no cleanup. The check runs in code because it extends a rule that the code already keeps, one open meeting task for each coordination scope, and because the harm reaches people outside the box. The body of the ingress task is built with the result of the lookup, so it never tells its worker to file only and to schedule in the same text. The worker of the task reads the email as a comment and judges it, and asks the owner when the email asks for more than the task covers.

A detail of the owner now also restarts a task that waits on another person. Before, such a task stayed blocked and read the detail only after the other person answered. A task that waits on a person at a wrong address would wait without end, so a correction that the companion passes to the task would change nothing.

### Shorter decisions

- **2026-12-12: the project block route also carries the setup mention.** A turn on `joshu_sms`, `joshu_email`, Slack, or Telegram and the first `think` call of a phone call name their channel in the request, and the route adds the setup mention of the day once for each channel. The broker context carried it before. jChat adds its own.

- **2026-12-08: the named channel lives on the task file.** A channel that the owner names must hold for each later result and question of the task, and the voice agent names it before an outbox item exists, so it is one field of the task file (`namedChannel`) and not a field of an outbox item. An old `callbackYes: true` reads as `call`.
- **2026-12-08: a bounce is matched by the owner address and the time.** Nylas returns its own message id for a send, and a bounce notice quotes the header Message-ID, so the provider id rarely appears in the notice. All emails of the owner outbox go to the owner, so the newest delivered email in the 24 hours before the notice is the one that bounced. A wrong match sends one item again on the next channel and loses none.

- **2026-11-29: text messages become a Hermes platform of a Joshu plugin (`joshu_sms`).** The Twilio webhook stays in Joshu for the signature check and the safety replies. The gateway then gives text messages the same session, queue, and hooks as Slack and Telegram, and Joshu drops its own turn deadline for SMS. The alternative, SMS as an api_server client with `POST /v1/runs`, works too, but Joshu would keep its own session ids, turn deadline, and second-message handling for one channel.
- **2026-11-29: results come back through the owner inbox (`joshu_inbox`).** `task_start` subscribes the Kanban task to chat `owner` in mode `wake`, not to the chat where the owner asked. A subscription to the origin chat was rejected, because a Slack or Telegram reply would then skip the owner outbox, and a request by voice or by email has no chat to subscribe. Mode `notify+wake` was rejected, because it sends the raw Kanban notice to the owner.
- **2026-11-29: the owner outbox chooses the route and sends Slack and Telegram through Hermes.** The owner outbox left `src/realtimeGoals/` for `src/ownerChannel/outbox/`. `hermes send` uses the credentials of the gateway, so a bot token that only sits in the Hermes settings works. A Telegram token that lived only there once left results stuck on a box.
- **2026-11-29: voice is a scribe.** The voice agent starts a task with `start_task` and keeps talking, a `think` call past the voice time budget becomes a task, and one pass over the transcript makes the tasks that the talk missed. A callback needed the yes of the owner until 2026-12-08 (see the decision of that day). See [`voice-agent-tools.md`](voice-agent-tools.md).
- **2026-11-29: gateway settings for owner channels.** Joshu writes the settings of section "Gateway settings" because the gateway sends notices of its own to a platform chat (a missing home channel, a restart, a raw Kanban notice, and approval prompts), and all four were seen on a test box. `busy_input_mode: queue` holds for the whole profile, which is the setting the design wants on every owner channel. Approval prompts on `joshu_sms` and `joshu_inbox` go to the approval path of the box, which asks the owner in plain words.
- **2026-12-06: approval prompts are owner prompts.** The approval path of `joshu_sms` and `joshu_inbox` (the prompt file, the `/decision` route of the listener, and the `/approve` or `/deny` that the plugin wrote into the chat) is gone. Each Hermes approval prompt and each approval request of the action guard is an owner prompt with a number, and the reply resolves it by that number (change owner-prompt-store, [`owner-prompts.md`](owner-prompts.md)).
- **2026-11-29: linked Kanban work keeps its boards.** `ea-scheduling`, `ea-owner-reply`, and `team-<team slug>` keep their Kanban tasks. A worker of the first two asks the owner with a question task that links to its Kanban task, and a team board is the project board of the team project. Tracks stay Kanban tasks without tenant `owner`, so they are not tasks.
- **2026-12-05: a send of a task records the task, and the reply of the outsider goes to the task.** The thread and the task are facts that the box recorded when the email left, so code looks up the task, and the ingress worker does not have to guess it with a tool. The ingress task is still made, so the email is filed as before.
- **2026-12-05: a result of an email request is a reply in the thread of the request.** The owner reads the answer under the question. An outbox item of a task that the owner asked for on another channel stays a new email, because no thread of the owner belongs to it.
- **2026-11-29: nudges read the open questions of tasks.** The proactive tick reads the Kanban tasks with tenant `owner` that are blocked with `needs_input`, leaves out held tasks and tasks that wait on another person, and sends through the owner outbox without a reference line and without reply words.

## Limits and failure modes

- **Each owner message costs one companion turn**, also a one-word reply. The project block is short and most of the prompt comes from the cache, but the time to the first reply is longer than a fixed keyword handler.
- **The companion can misjudge a request.** It can start a task for a request that it could answer, or answer at length a request that needed a task. The prompt and the acceptance tests cover both, and a long chat turn still ends, because Kanban work never runs in the chat turn.
- **A message waits behind a long reply.** `busy_input_mode: queue` holds for the whole profile, so a second message waits until the running reply is done.
- **A detail restarts a running worker**, and work that is not in a comment or a file is done again. A detail also restarts a task that waits on another person, and the work must set the wait again when it still waits.
- **A merge gives the open Kanban tasks new ids.** An old Kanban task id in a message or a note points to an archived Kanban task.
- **The owner inbox session grows with every result.** Hermes compacts idle gateway chats in the background, and each wake turn needs only the event and the project block. A result can still pick up a fact of an earlier task from the session. A question cannot, because the owner gets the block reason.
- **A task file can be missing or stale.** The defaults keep the task usable, and the morning cleanup removes each file whose Kanban task is gone.
- **The Slack channel window is short.** The companion reads at most the last 20 messages of the channel, none older than 24 hours. The owner pastes or links an older message.
- **An owner email waits for the mail sync.** The mail sync runs every 10 minutes, so an email to the companion reaches the companion up to 10 minutes after it was sent. When the listener of `joshu_email` does not take the email within 60 minutes, the email goes to mail ingress and the owner gets a file-only notice.
- **The acknowledgement check can misjudge an email.** An email that `isPureAckOrEmptyBody` takes for "Thanks!" gets no reply, and a short thank-you with a question in it gets a reply.
- **The worker of a task can forget `kanbanTaskId` on a send, and the companion can send an email of a task from a chat turn.** The send then has no task. The reply reaches the task only when the mail worker finds the task in the track list and hands the email to it; from that handoff on, the task holds the thread. When the mail worker finds no task, the email is filed and the task does not hear it.
- **A thread can have a meeting task before a task writes on it.** The later emails then go to the task, and the ingress task keeps the handoff line for the meeting task, so two workers have the thread. No box has shown this case, and joining the two needs a rule for which worker gives up the meeting.
- **A mail worker can hand an email to the wrong task.** That task then holds the thread. The worker of the task reads the email and judges it, a later handoff to another task moves the thread, and a closed task holds nothing.
- **The `joshu_sms` listener can be down.** The webhook keeps the text in the pending file for up to 24 hours and posts it again every 30 seconds. The owner gets one short text that the box will answer shortly.
- **Hooks fail open.** When Joshu does not answer within 3 seconds, a turn runs without the project block, and a Slack or Telegram message is not in the owner message record.
- **A call that the owner did not ask for.** A task from a phone call gets a callback without a yes. The owner avoids it with a named channel or the channel order.
- **A Slack or Telegram channel of the order needs a known direct message.** Without a direct message of the owner in the last 30 days, the channel is skipped.
- **A bounce notice can match the wrong item.** When two emails to the owner bounce within a day and the notice quotes no provider id, the newest one goes out again on the next channel.
- **Telegram was not run on a test box** before the first release with this design.
- **A finished task entry holds only what the worker wrote at the end.** A worker that finished with a thin summary and no comment leaves a thin entry. Each part is cut at 2,000 characters.
- **The first morning cleanup on a box writes many finished task entries**, one for each task that ever finished, in the journal files of the days they finished. It is file work with no model call.
- **An archived project board is not read by the companion.** Its done Kanban tasks stay in the archive folder of Hermes, and their outcome is in the finished task entries.

## Code map

| Part | Files |
|---|---|
| Task service, next step, projects, merge | `src/ownerTasks/service.ts`, `src/ownerTasks/projectsStore.ts` |
| Task files | `src/ownerTasks/taskFile.ts`, `src/ownerTasks/paths.ts` |
| Project block | `src/ownerTasks/block.ts`, `GET /api/owner-projects/block` in `src/ownerTasks/routes.ts` |
| Routes of the task API | `src/ownerTasks/routes.ts` (`/api/owner-projects/*`, localhost only) |
| Task and project tools | `scripts/lib/owner-projects-mcp.mjs`, `scripts/joshu-connectors-mcp-http-server.mjs` |
| Kanban bridge | `src/hermesKanbanBridge.ts`, `scripts/hermes-kanban-bridge.py` (`create` with `goal_mode`, `tenant`, `created_by`; `notify_subscribe`, `reclaim`, `archive_board`, `board_activity`) |
| Morning cleanup: finished task entries, their Hindsight saves, and the archive of quiet project boards | `runMorningTaskFileCleanup` in `src/proactive/tick.ts`, `writeFinishedTaskEntries`, `saveFinishedTaskEntries`, and `archiveQuietProjectBoards` in `src/ownerTasks/service.ts`, `src/ownerTasks/finishedTasks.ts`, `saveHindsightMemories` in `src/hindsightClient.ts`, `listKanbanBoardSlugs` in `src/proactive/boards.ts` |
| Plugin | `.hermes/plugins/joshu-owner-projects/` (`platforms.py`, `hooks.py`, `cron_guard.py`, `block_guard.py`) |
| Gateway settings and plugin list | `syncOwnerProjectsPlugins` and `syncOwnerProjectsGatewaySettings` in `src/hermesApi.ts` |
| SMS intake | `handleOwnerProjectsSms` in `src/twilioSmsGateway.ts`, `src/ownerChannel/outbox/smsPlatform.ts` |
| Email intake | `isOwnerEmailToCompanionAlone` in `src/ea/ownerAgentInboxMail.ts`, the check in `createTriageStubAfterMirror` (`src/ea/triageStub.ts`), `src/ea/ownerEmailTurn.ts`, `src/ownerChannel/outbox/emailPlatform.ts` |
| Thread holder: an email on a thread of a task | `ownerTaskOfSend` in `src/nylas/routes.ts`, `threadHolder` and `appendTaskThread` in `src/ea/outsiderSendRecord.ts`, `handOutsiderReplyToOwnerTask`, `openThreadHolder`, and `handoffMailToTrackTask` in `src/ea/mailCron.ts`, `queueSchedulingMeetingTask` in `src/ea/schedulingCron.ts`, `outsiderReply` in `src/ownerTasks/service.ts` |
| Owner message record | `src/ownerChannel/messageRecord.ts`, `src/ownerChannel/outbox/recordWriters.ts` |
| Owner outbox | `src/ownerChannel/outbox/` (`index.ts`, `taskPolicy.ts`, `taskDispatcher.ts`, `taskSenders.ts`, `hermesSend.ts`, `routes.ts`) |
| Owner prompts (approval prompts) | `src/ownerPrompts/`; see [`owner-prompts.md`](owner-prompts.md) |
| Voice scribe | `packages/voice-realtime/src/ownerProjects.ts`, `src/ownerTasks/voiceRoutes.ts` |
| Nudges | `src/proactive/tick.ts`, `src/proactive/sweep.ts`, `src/proactive/ownerOutbox.ts`, `src/proactive/settings.ts` |
| Multiplayer | `src/teams/service.ts` |
| Migration of realtime goals | `src/ownerTasks/migration.ts` |
| Hermes Admin shortcut | `hermes_admin_shortcut_hidden` in `scripts/lib/arozos-desktop-shortcuts.sh` |
| Configuration | `JOSHU_OWNER_PROJECTS_STATE_DIR`, `JOSHU_OWNER_SMS_PLATFORM_PORT` (see [`.hermes/plugins/README.md`](../../.hermes/plugins/README.md)) |
| Tests | `npm run test:owner-email-turn`, `test:owner-tasks`, `test:owner-nudges`, `test:owner-projects-migration`, `test:owner-projects-plugin`, `test:owner-prompts-sms`, `test:owner-projects-hermes-config`, `test:owner-channel-outbox`, `test:voice-scribe` |
