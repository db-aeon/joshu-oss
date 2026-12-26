# Code that reads many boards

A few parts of Joshu read every board because they look after the owner, not one kind of work. They find the boards by listing the folders under `~/.hermes/kanban/boards/`.

## The hourly nudge

The Hermes cron job "Joshu proactive tick" runs every hour and calls `POST /api/proactive/tick`. `runProactiveTick` (`src/proactive/tick.ts`) applies fixed rules and stops at the first one that says no. In rule 6 the model writes the text, and it can decline a nudge about an event that is over. The rules:

1. **Time:** inside the owner's working hours (weekdays 08:00 to 17:00 by default).
2. **Cap:** fewer nudges today than the daily cap (1 by default; the owner changes it in plain words, and the companion calls `nudge_settings`).
3. **Sweep:** read the tasks of the owner on the project boards and the team boards (Kanban tasks with tenant `owner`) whose next step is the owner: blocked with block kind `needs_input`, not held with skip, and not waiting on another person. Skip tasks in their [nudge wait](#nudge-wait), tasks that got a message to the owner in the last 12 hours, and tasks on projects whose `about.md` status is not `active`. A team question that the companion sent with `team_tell_owner` starts the nudge wait too ([Multiplayer teams](../teams.md#owner-replies)).
4. **Rank:** due dates first, then project urgency and the age of the task.
5. **Meeting check:** wait if the owner is in a meeting, by the owner availability of the free-slots endpoint ([Mail and calendar](../connectors.md#get-apiconnectorscalendargooglefree-slots)). Only the calendars of the owner count, so a meeting of a colleague whose calendar the owner shows does not stop a nudge.
6. **Send:** Joshu removes [expired sign-in links](#expired-sign-in-links) from the question. Hermes composes a short text for the channel that the owner outbox would use now, or [declines the nudge](#declined-nudges). The owner outbox sends the text. The text has no reference line and names no reply word. An item that no route delivers waits in jChat.

Other blocked Kanban tasks (tracks, meeting tasks, setup cards, and older owner-reply tasks) send no nudge, also when they have block kind `needs_input`. A worker of those boards that needs the owner makes a question task, and the nudge is about that task ([`owner-projects.md`](../technical-reference/owner-projects.md#nudges-and-multiplayer)).

### Nudge wait

After a nudge, the tick does not nudge about the same Kanban task for 4 owner-local calendar days, and the day of the nudge is the first of the 4 days. A nudge on Thursday allows the next one on Monday, and a nudge on Friday allows the next one on Tuesday. Another task can get the nudge of the next day. A declined nudge and a team text with a question start the nudge wait too. An answer of the owner does not end the wait.

The proactive state keeps the date of each task in field `nudgedOn` (`recordNudgedTask` and `isInNudgeWait` in `src/proactive/state.ts`) and removes a date after 30 days.

### Expired sign-in links

A question can contain the link of a browser handoff, for example for a sign-in. Before the compose, `withoutExpiredHandoffLinks` (`src/proactive/handoffLinks.ts`) replaces each link whose browser handoff is not pending with `[link expired]` in the question, the title, and the task text. The nudge then says that the link expired and asks the owner to write back when they are ready for a new link.

### Declined nudges

When the event of the question is over and the owner has nothing left to decide or do, the model answers `NO_NUDGE: <reason>` and Joshu sends nothing. The tick then takes the next task of the ranked list, with at most 3 composes in one run. A declined nudge does not count against the daily cap and does not change the Kanban task. The result of the tick lists each declined task with its reason in field `declined`. When no task is left, the result is `skipped` with reason `nothing_to_ask`. `POST /api/proactive/nudge` answers a declined nudge with status 409 and error `nudge_declined`.

Each morning the tick also runs the cleanup of task files: it removes each task file whose Kanban task is gone or archived.

Before rule 1, the tick checks the size of `about.md` and `todo.md` of each project and queues a split task for each project whose file is larger than the project size limit ([Mail ingress and project boards](mail-and-project-boards.md#project-size-and-split-tasks)). The size check does not depend on the working hours or the daily cap, because a split task is not a nudge, and a failure of the size check only logs a line.

Apart from the split tasks, the tick only reads boards. It records the nudge in `/var/lib/arozos/joshu-state/proactive/state.json`, in the Joshu state folder. A send that fails starts no nudge wait for its task and does not count against the daily cap, so the next tick tries again.

### Design decisions

- Nudge only about tasks of the owner. Before this decision, the sweep read the blocked tasks of every board. In a review of 31 nudges, only 5 got an owner reply on the right Kanban task, because many of them were about mail follow-ups that the owner had never asked for.
- The compose names the channel. The compose prompt asks for an SMS, an email body, or a chat message. The tick does not check the route first: an item without a route is not lost, because it waits in jChat.
- One Hermes session for each compose. The session key is `proactive:compose:<kind>:<task id>:<time>`. The old key had only the kind and the date, so each compose of a day got the earlier composes as history, and the model wrote as if the owner had read nudges that were never sent. A session for each task and day was rejected, because a retry after a failed send would still see the unsent nudge.
- The nudge wait is 4 days. Before this decision, the box remembered the nudged tasks only until the end of the day, so the task with the best rank got the nudge every day. On several boxes the owner read the same question on consecutive days while other questions waited. A wait of 1 or 2 days was rejected, because a question from Friday would come back on Monday, which is the next working day. A wait of 7 days was rejected, because a question with a date this week would get one nudge only. A shorter wait for a task that is due soon was rejected, because the due date of the rank can come from any date in the task text and is often wrong.
- The nudge wait belongs to the task id. Workers write the question again in other words, so a comparison of the question text would not find a repeat.
- The proactive state keeps a date for each task and not a list for each day. The date keeps the wait over the change of day, and a box that updates fills the dates from the old list and from the last nudge, so the owner gets no repeat on the day of the update.
- Code checks the link, and the model writes the words. The record of the browser handoff tells whether a link still works, and the end time in the link does not, because an open handoff page extends it. The model never sees an expired link, so its output needs no check. To skip the task was rejected, because the owner still has to sign in. To make a new link for the nudge was rejected, because a link works for 45 minutes by default and the owner often reads the nudge later.
- The model decides whether an event is over. A date check in code cannot tell an event from a source date: a title often has the date of an old email while the work is still open, so it would hide open work. A missed deadline with open work still gets a nudge. Code closing the task of a past event was rejected, because the hygiene cron already does that with evidence.
- At most 3 composes in one run. Each compose is one Hermes call, and the next hourly run continues with the next task, because a declined nudge starts the nudge wait.

## Owner replies

The owner answers in plain words on any channel. No reply word is parsed. The companion turn on that channel sees the open question in the project block, and it calls `task_answer`, `task_complete`, `task_delete`, or `task_hold`.

An answer in the Multiplayer app is the one exception: the app knows the Kanban task, so Joshu writes the answer as a comment and runs one Hermes turn in session `proactive:resolve:<task id>` (`src/proactive/resolveOwnerReply.ts`). If that turn fails, Joshu unblocks the task so that a worker picks up the comment of the owner.

```mermaid
sequenceDiagram
  participant Cron as Hourly cron
  participant Tick as Proactive tick
  participant Boards
  participant Outbox as Owner outbox
  participant Owner
  participant Companion
  Cron->>Tick: POST /api/proactive/tick
  Tick->>Boards: list tasks of the owner
  Tick->>Outbox: one nudge
  Outbox->>Owner: text, email, Slack, or Telegram
  Owner->>Companion: answer in plain words, on any channel
  Companion->>Boards: task_answer, task_complete, task_delete, or task_hold
```

## The hygiene cron

On weekdays one hour after work starts, the Hermes cron job "Joshu proactive hygiene" asks an LLM to review up to 20 blocked tasks across all boards (onboarding excluded). It completes the ones that are clearly stale and lists the ones it cannot judge in the proactive state. The owner gets no message about those.

## Other readers

- `GET /api/instance/health` lists worker runs from the last 24 hours that crashed, timed out, or gave up, for information only.
- The morning email lists blocked meeting tasks.
- The companion's chat sessions (jChat, SMS, voice) have the Kanban tools, so the owner can ask "what is open on scheduling?" or "mark that one done". They also have the task tools, and "what's open?" lists the tasks grouped by project with the next step of each task.
- The project block of each companion turn reads the tasks of the project boards and the team boards (`GET /api/owner-projects/block`).
