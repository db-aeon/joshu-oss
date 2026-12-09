# Realtime goals: theory of operation

[`owner-projects.md`](owner-projects.md) replaces this document. It tells how a message of the owner on each channel becomes one companion turn on the Hermes gateway, how work becomes a task on a project board, and how the result comes back through the owner inbox and the owner outbox.

Realtime goals run only while switch `JOSHU_OWNER_PROJECTS` is off, which is the default until the switch is on for the fleet. A follow-up change removes the switch, the realtime-goal broker in `src/realtimeGoals/`, and plugin `joshu-realtime-goals`, and then this file. The details of realtime goals with the switch off are in [`realtime-goals.md`](../realtime-goals.md). The full earlier text of this document is in the history of this file in git.

The sections below keep the links of other documents working. Each one says in short what holds with the switch off, and where the same topic is with the switch on.

## The path while the switch is off

![Architecture diagram of realtime goals with switch JOSHU_OWNER_PROJECTS off: the owner sends a message on SMS, a call, Slack, or Telegram to the realtime-goal broker. The broker asks the slim LLM router about an unbound message, passes a quick message to a Hermes sync turn, and queues long work for the Kanban worker on the realtime-goals board. The blocked question or the result of the worker goes to the owner outbox, which picks one route and hands it to the senders: callback, SMS, email, or chat. Welcome, the Telephone app, and the companion tool owner_channel_set save the channel choice in the Telephone settings. The owner outbox and the voice service read the channel choice, and the owner text channel sends nudges, reminders, and reports by SMS or email.](diagrams/realtime-goals-theory-of-operation.svg)

Source of the diagram: [`diagrams/realtime-goals-theory-of-operation.json`](diagrams/realtime-goals-theory-of-operation.json).

With the switch off, the realtime-goal broker in the Joshu API sees each owner message on SMS, a phone call, Slack, and Telegram first. A follow-up to an open realtime goal goes to that realtime goal without a model call. Otherwise a small router model chooses: pass the message to a Hermes turn, queue long work as one Kanban task on board `realtime-goals`, or answer a cancel, a status question, or an acknowledgment directly. The result and the question of the worker go back through the owner outbox.

With the switch on, no router runs before the companion. See [`owner-projects.md`](owner-projects.md#a-request-from-start-to-finish).

## Files and chat context of a Slack or Telegram message

With the switch off, the Hermes gateway hook of plugin `joshu-realtime-goals` sends the text of a Slack or Telegram message to the realtime-goal broker with the files that the adapter downloaded and the chat context that it collected. When the broker stores the message on a realtime goal, it copies each file under `<state dir>/files/`, so that a worker that starts later still finds it.

With the switch on, a Slack or Telegram message is an ordinary turn of the gateway, which keeps its files and chat context. A mention at the top level of a Slack channel also gets the Slack channel window. See [`owner-projects.md`](owner-projects.md#slack-channels).

## Channel policy (summary)

With the switch off, SMS, a phone call, Slack, and Telegram can queue long work as a realtime goal. jChat and the chat panels of apps wait on the stream and never queue, and mail goes through mail ingress.

With the switch on, every channel can start a task, jChat included, and every result comes back through the owner outbox. See [`owner-projects.md`](owner-projects.md#theory-of-operation).

## How long an SMS turn runs

With the switch off, an owner SMS that the broker passes to Hermes runs as one SMS turn in `src/twilioSmsGateway.ts`. The SMS gateway runs one SMS turn at a time for each owner and texts an interim "Working on it" after 25 seconds. The deadline of an SMS turn (`src/smsTurnDeadline.ts`) follows progress:

1. Before the progress check time (`JOSHU_SMS_HERMES_TIMEOUT_MS`, default 5 minutes), the SMS gateway never stops the SMS turn.
2. After the progress check time, the SMS turn continues while Hermes reported progress within the stall time (`JOSHU_SMS_HERMES_STALL_MS`, default 3 minutes).
3. No SMS turn runs longer than the limit (`JOSHU_SMS_HERMES_MAX_MS`, default 20 minutes).

When the deadline stops an SMS turn, the SMS gateway hands the owner text to the broker as a new realtime goal, with a note that the stopped SMS turn can have done part of the work. An owner SMS that a restart lost gets one text that asks the owner to send it again.

With the switch on, Joshu runs no SMS turn and no deadline. Platform `joshu_sms` of the Hermes gateway answers each text, and long work runs as a task. See [`owner-projects.md`](owner-projects.md#a-request-from-start-to-finish).

## Channel choice

The channel choice now has its section in [`owner-projects.md`](owner-projects.md#channel-choice), which covers both values of the switch.

## Format of owner SMS text

The format of owner SMS text now has its section in [`owner-projects.md`](owner-projects.md#format-of-owner-sms-text).
