---
name: joshu-proactive
description: "Nudges about open questions of the owner, owner reminders, and the daily cleanup of old Kanban cards."
metadata:
  hermes:
    category: joshu
    version: "0.6.1"
---

# Joshu Proactive

**Hourly sweep** runs via Joshu REST `POST /api/proactive/tick` on **localhost only** (cron / SSH — not public Caddy). The tick itself picks the task without an LLM. The text of a nudge is written in one Hermes turn with SOUL.md (see Compose mode). **Daily hygiene** runs via cron `Joshu proactive hygiene`.

This skill covers:

1. **Compose** — the text of a nudge, for SMS, email, Slack, or Telegram.
2. **Resolve (owner answer)** — when Joshu gives you the answer of the owner to a blocked Kanban card (for example from the Multiplayer app), interpret it, update the card, and **reconcile the whole project slug** if waiting may have changed.
3. **Hygiene** — daily cleanup of old Kanban cards (close a card when the evidence is clear; leave the others).
4. **Evolve (preferences)** — how often and when the owner wants nudges.
5. **Owner reminders** — reminders that the owner asks for, in any channel.

## Nudges and the answers of the owner

A nudge is about one open question of one task of the owner (a Kanban task with block kind `needs_input` that is a task of the owner). Other blocked cards, for example setup cards and cards that wait on another person, send no nudge.

- The owner answers in their own words on any channel, also days later. The companion turn that gets the answer calls `task_answer`, `task_complete`, `task_delete`, or `task_hold` (see the box context, section "Projects and tasks of the owner"). There are no reply words and no reference lines.
- When the owner asks for more or fewer nudges, or for nudges in the evening or on weekends, call **`nudge_settings`**.

## Compose mode (owner-facing text)

Used by Joshu API `composeProactiveNudge` — **first person**, SOUL.md voice, plain text, no board slugs.

Rules:
- Ask the one open question in plain words, in about 2 to 3 sentences, so that the owner can answer it in a few words.
- No `Ref:` line, no task id, and no request to reply with a fixed word (no MORE, LESS, USEFUL, DONE, CLOSE, or KEEP).
- Write an email body, without a subject line, when Joshu asks for an email. Write a short SMS when it asks for an SMS.
- When the only point of a `nudge` is an event that is over, and the owner has nothing left to decide or do, answer with one line `NO_NUDGE: <short reason>`. Joshu then sends nothing. A missed deadline with open work still gets the nudge.
- `[link expired]` in a question stands for a sign-in link that no longer works. Say that the link expired, and ask the owner to write back when they are ready for a new link. Do not repeat the old end time.

## Resolve mode (dedicated Hermes session)

Joshu starts this turn when the owner answers the question of a blocked Kanban card in a Joshu app, for example in the Multiplayer app. An answer by text, email, Slack, Telegram, jChat, or phone does not come here: it goes to a companion turn, which calls `task_answer`.

1. Joshu comments the owner text on the Kanban card (`## Owner reply (proactive nudge)`).
2. Joshu runs a full Hermes turn on session **`proactive:resolve:<taskId>`**.

**Fallback:** if the turn fails or times out, Joshu comments and unblocks the card and, for **project** tracks, wakes linked **`ea-scheduling`** meeting tasks via [`schedulingHandoff.ts`](../../../../../src/proactive/schedulingHandoff.ts) (thread_id / task-id mentions in comments).

You must:

1. `skill_view('joshu-proactive')` — this Resolve section.
2. `skill_view` the board skill (`ea-onboarding` / `ea-scheduling` / `ea-owner-reply` / `ea-project-kanban`).
3. `kanban_show` — title, block_reason, body, source_paths, owner-reply comment.
4. Treat owner text as authoritative for the blocked step.
5. **Onboarding** (`ea-onboarding`, `kind: onboarding`) — follow **`ea-onboarding`**: re-check the setup step (profile, mobile, work Gmail, or calendar); guide with the steps of the card body; `kanban_complete` when box state satisfies; no mail send, no Project reconcile.
6. **Scheduling** — follow ea-scheduling; send authorized outreach (do not only file project notes).
7. **Project → scheduling** — when the project track has `thread_id` or references an open `ea-scheduling` task, load **`ea-scheduling`**, find the meeting task, and send the follow-up the owner authorized — not only update `Projects/<slug>/` files.
8. **Owner-reply** — continue deliverable; `nylas_send_message` if that was the ask.
9. **Project** — follow ea-project-kanban; action guard on sends. Then **`skill_view('ea-mail-track')` → Project reconcile** on the `project_slug`: `mail_list_track_tasks(projectSlug=…)` returns the compact track list of **all** open tracks on that slug (no full bodies; `taskId=` for one full body). An outcome (“they passed”, “role closed”) completes **sibling** tracks, not only this card; set `about.md` `status: done` if nothing is left waiting.
10. Outcomes:
   - Decision clear → `kanban_unblock` or `kanban_complete` with summary.
   - Still need owner → re-`kanban_block(reason="awaiting owner — <what is still needed>", kind="needs_input")`.
11. Reply to the owner in first person about what you did or what you still need — not a routing footer.

## Owner reminders

Use this section when the owner asks to be reminded ("remind me every morning until I send it", "nudge me Thursday"), in SMS, jChat, email, voice, or a Resolve turn.

1. Call **`mcp__joshu_connectors__owner_reminder_create`**:
   - `title`: short, at most 80 characters (example: `Joseph at Wescom`).
   - `text`: the full owner-facing text, at most 320 characters, plain text, first person. The text is fixed: no LLM runs at reminder time, so write what the owner must do and what you can do for them (example: `Write Joseph at Wescom today. If you send me his address and the gist, I can draft it.`).
   - `schedule`: owner local time. Recurring: a cron expression with one minute value (`0 9 * * 1-5`) or `every 1d`. One time: `2026-10-08T09:00` or a delay such as `2h`. At most once each hour.
   - `endsAt` (optional): a recurring reminder ends after 30 days unless you give an end time (at most 180 days).
   - In a **Resolve** turn, pass the card as `linkedTaskId` + `linkedBoard`. The reminder stops by itself when the card is done.
2. Tell the owner the schedule in plain words, and that they can reply DONE to stop it.
3. Joshu sends each reminder by SMS when the box has the owner mobile and the owner did not choose email, otherwise by email from your mailbox. Do not tell the owner that the box has no SMS: Joshu decides the channel at each run. When the owner asks you to stop texting, call `owner_channel_set` with `email`.
4. When the owner says the thing is done or the reminder is not needed (any wording, any channel), call `owner_reminder_list`, then `owner_reminder_stop` with the id (`ownerDone: true` when the thing is done). A short text such as "done" soon after an owner reminder is about the owner reminder that was sent last, unless a nudge came after it.
5. To change a reminder, stop it and make a new one.

Never use the Hermes **`cronjob_manage`** tool for a reminder to the owner. From SMS, jChat, or a Resolve turn, its output reaches no one, and the cron guard blocks it. Use `cronjob_manage` only for a job that sends its own messages, with `deliver='local'`.

## Hygiene mode (daily cron)

Max **20 cards/run** — oldest or most date-stale blocked cards first.

**Always start with Joshu precompute (never invent your own cross-board scan):**

1. **`proactive_hygiene_prepare`** (connectors MCP) — scans all Kanban boards on this box, writes `.joshu/proactive/hygiene-plan.json`, returns the candidate list with hints (`isDateStale`, `ageDays`).
2. Optional: **`proactive_hygiene_plan`** if a plan was prepared earlier the same run.

For each candidate in the plan:
1. `kanban_show` — title, block_reason, body, source_paths, recent_comments.
2. **Skip onboarding** — if body contains `kind: onboarding`, leave blocked; never auto-close (setup registry handles completion).
3. **Date check** — event dates in title/body vs today (hints are advisory only).
3. **gbrain query** — thread from `source_path`; completion signals (confirmation sent, calendar booked, worker noted DONE).
4. **Classify:**
   - **High confidence stale** → `kanban_complete` + audit comment (evidence cited).
   - **Ambiguous** → skip auto-close; include in `proactive_hygiene_record` `ambiguous[]`. The owner gets no message about it.
   - **Still active** → leave blocked; count as `active` in record.

When done:
- **`proactive_hygiene_record`** — `closedTaskIds`, `ambiguous[]`, `skipped`, `active` counts. Do not edit `state.json` directly.

High-confidence examples:
- `ea-scheduling` blocked `awaiting reply:` but worker booked meeting + sent confirmation.
- Project track with interview dates weeks past + mail mirror shows loop closed.
- Worker comment: "Meeting is DONE" / "Scheduling already closed".

### Hygiene forbidden

- `execute_code`, SQLite, `kanban-sqlite.md`, or Python/shell scripts on the Desktop for Kanban analytics
- Direct edits to `.joshu/proactive/state.json` (use `proactive_hygiene_record`)
- Nudging the owner about a card during hygiene

## Evolution mode (jChat / background_review)

Defaults (`.joshu/proactive/state.json`):

- 1 nudge per local day
- Weekdays within Welcome working hours only
- Evenings and weekends off until owner opts in

**When to ask about off-hours:** after the owner asks for more nudges, not on every nudge. Change the settings with `nudge_settings`.

Nuanced rules → patch this SKILL.md via `skill_manage`; mirror simple flags to state.

## Forbidden

- Reminders to the owner with the Hermes `cronjob_manage` tool (use `owner_reminder_create`)

- Running sweep/send from hourly cron (use REST tick)
- Auto-completing blocked tasks without high-confidence evidence (hygiene) or the word of the owner
- Nudging for `awaiting reply:` (counterparty waits) on hourly tick
