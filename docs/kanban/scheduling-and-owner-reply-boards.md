# Scheduling and owner-reply boards

`ea-scheduling` holds one meeting task per meeting negotiation, and `ea-owner-reply` holds the owner-reply tasks from before owner projects. Both are worked by the dispatcher. The ingress worker makes meeting tasks through Joshu MCP tools. Nothing makes a new owner-reply task. Task bodies are in [`task-reference.md`](task-reference.md).

## How a matter gets here

The ingress task body already says what the ingress worker may do after filing:

- `scheduling_eligible: true` (`allowed_actions: file,schedule`): the email is about scheduling and the companion is authorized on it. The worker may find or create a meeting task.

An email of the owner to the companion alone does not reach the ingress worker. It is a companion turn on platform `joshu_email` (see [Owner projects](../technical-reference/owner-projects.md)). An owner-reply task that was open before keeps its handoff route, so a later email on its thread still reaches it.

The ingress worker cannot create a meeting task itself, because Hermes pins it to its own board. It calls `scheduling_create_meeting_task`, which checks eligibility again and calls the bridge.

**One task per matter.** The same matter often arrives on several threads (the Gmail and Nylas copies of one email have different thread ids). The coordination scope groups those threads under one id (`src/coordination/`). Before Joshu creates a meeting task, it checks the scope and returns the open task if one exists. New tasks are recorded in `connectors/_state/coordination-active.json`.

**No meeting task for a thread that a task holds.** Before the check of the coordination scope, `queueSchedulingMeetingTask` looks up the thread holder of the thread and of its other copies. When an open task of the owner holds the thread, that task has the meeting. Joshu makes no meeting task, and `scheduling_create_meeting_task` answers `action: held_by_task` with the Kanban task id and the project board of the task, and a note: make no meeting task, send no email, and hand the email to the task when you have not done so. A closed task holds nothing, so a new email on its thread can get a meeting task. See [An email on a thread that a task holds](mail-and-project-boards.md#an-email-on-a-thread-that-a-task-holds).

## Meeting tasks

The task id is the identity of the meeting. The `ea-scheduling` worker reads every email on the task, checks the owner's calendar, and then does one of four things:

- **Book:** create the calendar event, send a confirmation, and complete the task. The worker books only at a time that each guest accepts, and one meeting gets one event (see [The booking rule](#the-booking-rule)).
- **Wait:** block with `awaiting reply: …` and no kind.
- **Reach out:** send availability, then block with `awaiting reply: …`.
- **Ask the owner:** block with `owner review: …` and kind `needs_input`.

Every email the worker sends carries the task id and goes through the action guard, which may ask the owner by SMS to approve it. Afterwards Joshu rewrites the block reason (`src/ea/schedulingSendFollowup.ts`). A delivered email becomes a wait (no kind). A denied or timed-out approval becomes an owner question (`needs_input`).

### The booking rule

The worker creates or moves an event with guests only when one of these holds for each guest other than the owner:

- the guest, or a person who schedules for the guest, agreed to the time in a message that the box can read;
- the box read the calendar of the guest, and the time is free;
- the owner said to send the invite without the answer of that guest.

An invite is not a question. When one guest of three offers two times, the worker asks the other two guests which time works and waits. It does not book one of the times so that the invite asks them.

One meeting gets one event. Before the worker creates an event, it looks for an event of the same meeting. When a time that a guest offered is busy on the calendar of the owner, the worker reads the busy event first, because the busy event can be this meeting.

The rule is text in skill `ea-scheduling` and in the descriptions of `google_calendar_create_event` and `google_calendar_update_event`, so it also reaches the worker of a task and a chat turn. No code checks it ([Connectors](../connectors.md#guests-accept-the-time-before-a-booking)).

A blocked meeting task wakes up when:

- a reply arrives (the next ingress worker hands it off, which appends an `ingress_handoff:` block and unblocks);
- the owner answers the question task that its worker made;
- someone unblocks it by MCP or in the dashboard.

It closes when the worker books it, when the owner tells the companion that it is done, when the hygiene cron judges it stale, or when it is cancelled.

```mermaid
stateDiagram-v2
  state "blocked, no kind" as waiting
  state "blocked, needs_input" as owner_question
  [*] --> ready: create
  ready --> running: dispatcher
  running --> done: booked
  running --> waiting: awaiting reply
  running --> owner_question: needs the owner
  waiting --> ready: reply handed off
  owner_question --> ready: owner answers
  waiting --> owner_question: send denied or timed out
  owner_question --> waiting: send delivered
```

Older forms of scheduling are still in the code but unused: one Hermes cron per thread (removed by `scripts/migrate-remove-scheduling-crons.mjs`), Markdown case files under `Projects/<slug>/scheduling/`, and the board `ea-sched-ingress`.

## Owner-reply tasks

The `ea-owner-reply` worker does what the owner asked and replies on the same thread with `nylas_send_message`. It then completes the task, or blocks it with `awaiting owner — <question>` and `needs_input` when it needs the owner. Before it blocks, it makes a question task with `task_start`, which carries the question to the owner, and the answer comes back to the owner-reply task. A later email on the thread is handed off and unblocks the task, in the same way as for meeting tasks.
