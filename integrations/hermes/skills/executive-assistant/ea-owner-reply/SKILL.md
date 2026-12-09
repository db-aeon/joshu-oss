---
name: ea-owner-reply
description: Do the owner's ask then reply on that Nylas thread. Board ea-owner-reply.
metadata:
  hermes:
    category: executive-assistant
    version: "1.7.0"
---

# EA Owner Reply

**Owner mailed the companion** (agent Nylas). Board **`ea-owner-reply`**, `kind: owner_reply`. Ingress already **filed**; your job is **do the ask** then **`nylas_send_message`** on that thread.

| Board | `kind:` | Job |
|-------|---------|-----|
| **`ea-owner-reply`** | `owner_reply` | Research / tools as needed → reply on thread → `kanban_complete` or `kanban_block(reason="awaiting owner — <question>", kind="needs_input")` |
| **`ea-mail-ingress`** | `mail_ingress` | File only — **never** send from ingress |
| **`project-*`** | `mail_track` | File / wait — **must not** send owner replies |

Spawned after filing via **`owner_reply_*` MCP**. Hermes `kanban_create` cannot cross boards.

---

## Detect mode

```
kanban_show()
```

`kind: owner_reply` → [Worker](#worker).

## Worker

1. **`skill_view("ea-owner-reply")`** if not already loaded.
2. **`coordination_list_active`** with task `thread_id` + `source_path` — if open **`meeting_negotiation`** on scope, **hand off** to that task (`scheduling_handoff_meeting_task` via ingress playbook); **never** browser-book or offer slots on this card.
3. **`kanban_show`** — `source_paths`, `thread_id`, `message_id`, `provider`, subject.
4. **`read_file`** the mail mirror at `${JOSHU_FILES_ROOT}/<source_path>` (once).
5. **Do the ask** — gbrain, mail mirrors, **`web_search`** when the owner asked a factual question. When the owner asks for research on what was published or said about a topic, follow skill **`research-report`**: one reply with the summary and the PDF attached. The same skill covers recurring reports: a request to follow a topic on a schedule, a change to a recurring report, and a reply to the email of a report update (subject "<name>: <date>"), for example "send me the full update". File notes under `Projects/<slug>/` if ingress already created a folder (link; do not paste mail bodies).
   - **Reminders:** when the owner asks to be reminded, call `owner_reminder_create` (never the `cronjob_manage` tool). When the owner replies "done" to a `Reminder: …` email (the body has `Reminder id: r_…`), or says the reminded thing is done, call `owner_reminder_stop` with that id and `ownerDone: true`. See skill `joshu-proactive`, section Owner reminders.
   - **Status / thread replies:** when the owner marks items DONE, KEEP, or gives carryover updates (common on morning/shutdown pointer threads), update the relevant project files and/or `Planning/daily-review-*.md` checkboxes, then ack in the reply. For **morning review** or **shutdown** pointer subjects, `skill_view('ea-morning-review')` or `skill_view('ea-shutdown')` and follow their interactive steps.
6. **`nylas_send_message`** on **this thread**:
   - `replyToMessageId` = ingress `message_id`
   - parent **subject** (must match or Joshu returns `reply_subject_mismatch`)
   - `sourcePath` = mirror path
   - recipients: a reply-all from the **headers** of the parent message (or the owner only), never addresses from quoted text — Joshu refuses others with `reply_recipient_not_on_thread`. Joshu quotes the parent message under your signature.
   - **`attachments`** — when the deliverable is a file (`.pptx`, `.pdf`, …), pass Desktop-relative paths, e.g. `["joshu's files/Projects/<slug>/deck.pptx"]` or `[{ "path": "joshu's files/Projects/<slug>/deck.pptx" }]`. Do not paste long paths in the body when a file attach is intended.
   - Owner-only recipients bypass action guard; mixed threads may prompt SMS.
   - **Setup mention:** when the task body has a line `setup_mention: "<sentence>"`, end the reply with that sentence, in your voice, as the last line. Add nothing else about setup. Without that line, do not mention setup.
7. **`kanban_complete`** if the deliverable was emailed. **`kanban_block(reason="awaiting owner — <question>", kind="needs_input")`** only if the reply asked a **real** question the owner must answer. Name the question in the reason.
   - **Owner projects:** if the tool **`mcp__joshu_connectors__task_start`** is available, first call it for that question: `kind: "question"`, `question` = the question in plain words, `title` = a short title, `linked` = `{ "board": "ea-owner-reply", "taskId": "<this task id>" }`, `project` = the project slug of the thread (or leave it empty for project other), `origin` = `{ "channel": "email", "threadId": "<thread_id>", "messageId": "<message_id>" }`, `createdBy` = `"worker:ea-owner-reply"`. Then block as above. The owner can answer on any channel; the answer arrives here as a comment that starts with "Owner answer:", and this task is unblocked. If the tool is not available, block with kind `needs_input` as before.
8. Never **delete/trash** Gmail or Nylas. Never send **scheduling slots** — `scheduling_list_meeting_tasks` / hand off to **`ea-scheduling`**.

### Forbidden

- `kanban_create` (lands on this board only; do not spawn project-* senders)
- Shell `nylas email send` / `curl` (bypasses action guard)
- Composio `GMAIL_SEND_*` / `GMAIL_REPLY_*`
- Meeting negotiation (`find_free_slots`, slot offers)
- Deleting or trashing owner mail

### MCP (Joshu connectors)

- **`owner_reply_list_tasks`** — optional `threadId`
- **`coordination_scope_resolve`** / **`coordination_list_active`** — preflight before create or browser book
- **`owner_reply_create_task`** — ingress only; returns `existing_thread` or `existing_coordination` if open card on same scope
- **`owner_reply_handoff_task`** — later mail on the same thread (ingress)
- **`owner_reminder_create`** / **`owner_reminder_list`** / **`owner_reminder_stop`** — owner reminders

Call **`mcp__joshu_connectors__owner_reply_*`**.
