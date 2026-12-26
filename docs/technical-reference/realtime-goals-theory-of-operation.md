# Realtime goals: theory of operation

[`owner-projects.md`](owner-projects.md) replaces this document. It tells how a message of the owner on each channel becomes one companion turn on the Hermes gateway, how work becomes a task on a project board, and how the result comes back through the owner inbox and the owner outbox.

No box runs realtime goals any more. The first start on a release after 0.1.70 moves each open realtime goal to a task and archives board `realtime-goals` ([Migration and rollback](owner-projects.md#migration-and-rollback)). The next release removes the code of the realtime-goal broker in `src/realtimeGoals/`, plugin `joshu-realtime-goals`, and then this file. The earlier text of this document is in the history of this file in git, and [`realtime-goals.md`](../realtime-goals.md) still has the details.

The sections below keep the links of other documents working.

## How realtime goals worked

![Architecture diagram of the retired realtime goals: the owner sent a message on SMS, a call, Slack, or Telegram to the realtime-goal broker. The broker asked the slim LLM router about an unbound message, passed a quick message to a Hermes sync turn, and queued long work for the Kanban worker on the realtime-goals board. The blocked question or the result of the worker went to the owner outbox, which picked one route and handed it to the senders: callback, SMS, email, or chat. Welcome, the Telephone app, and the companion tool owner_channel_set save the channel choice in the Telephone settings. The owner outbox and the voice service read the channel choice, and the owner text channel sends nudges, reminders, and reports by SMS or email.](diagrams/realtime-goals-theory-of-operation.svg)

Source of the diagram: [`diagrams/realtime-goals-theory-of-operation.json`](diagrams/realtime-goals-theory-of-operation.json).

The realtime-goal broker in the Joshu API saw each owner message on SMS, a phone call, Slack, and Telegram first. A small router model chose: pass the message to a Hermes turn, queue long work as one Kanban task, or answer a cancel, a status question, or an acknowledgment directly. The router answered many owner replies itself, and those answers did not reach the Kanban task of the question. This is the main reason why no router runs before the companion now. See [`owner-projects.md`](owner-projects.md#a-request-from-start-to-finish).

## Files and chat context of a Slack or Telegram message

A Slack or Telegram message is an ordinary turn of the gateway, which keeps its files and chat context. A mention at the top level of a Slack channel also gets the Slack channel window. See [`owner-projects.md`](owner-projects.md#slack-channels).

## Channel policy (summary)

Every channel can start a task, jChat included, and every result comes back through the owner outbox. See [`owner-projects.md`](owner-projects.md#theory-of-operation).

## How long an SMS turn runs

Joshu runs no SMS turn and no deadline for one. Platform `joshu_sms` of the Hermes gateway answers each text, and long work runs as a task. See [`owner-projects.md`](owner-projects.md#a-request-from-start-to-finish).

## Channel choice

The channel choice has its section in [`owner-projects.md`](owner-projects.md#channel-choice).

## Format of owner SMS text

The format of owner SMS text has its section in [`owner-projects.md`](owner-projects.md#format-of-owner-sms-text).
