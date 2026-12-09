# Voice agent tools

## Purpose

The voice agent is the speech-to-speech model that talks with the owner on a phone call or in browser voice. This document tells how the voice agent asks the rest of Joshu for work on the native async tool path (Gemini 3.8 Live), and how the voice service checks two kinds of claims that the voice agent makes about that work: claims that something was sent, and claims that work is running.

While the box switch `JOSHU_OWNER_PROJECTS` is on, the voice agent is a scribe. It starts a task for each request that is not a quick answer and keeps talking, and after the talk one pass over the transcript makes the tasks that the talk missed. Section "Voice as a scribe" tells how that works. With the switch off, the voice service keeps the paths of realtime goals that the rest of this document describes.

## Motivation

On the native async tool path the voice agent owns the conversation. It decides when to reply, when to call a tool, and how to speak a tool result, and it keeps talking while a tool call runs. The voice service cannot hear the call the way the voice agent does, so it does not decide for the voice agent.

The voice agent can still say things that are false, and the owner believes them. Two claims caused real problems on calls:

- The voice agent said that it had texted a link while nothing had been sent.
- The voice agent said "Let me check your", the owner said "um", and the model stopped the reply before the tool call went out. The voice agent then told the owner for several minutes that it was still looking, while no tool call ran.

The voice service knows the facts behind both claims, because each send and each tool call goes through it. The guards give those facts to the voice agent.

## Architecture

![Architecture diagram of the voice agent with switch JOSHU_OWNER_PROJECTS on: the owner speaks to the voice agent on a phone call or in a voice chat in jChat. The voice agent makes a tool call, and the voice session hands it to the tool runner. For start_task, the tool runner posts the task to the Joshu task API, which answers within 900 milliseconds and makes a goal-mode Kanban task on the project board. For think, the tool runner calls the Hermes api_server with the project block, within a budget of 10 seconds. When the talk ends, the voice session posts the transcript to the transcript route, which answers at once, writes each turn to the owner message record, and starts one background api_server run, the pass over the transcript. The pass starts a task for each request that the talk did not start, through the task API, and writes the notes of the talk to the project journal.](diagrams/voice-agent-tools.svg)

| Component | File | Owns |
|---|---|---|
| Gemini Live client | `packages/voice-realtime/src/geminiLiveClient.ts` | The WebSocket to Gemini Live, tool calls (`onFunctionCall`), the end of each interaction (`onInteractionIdle`), non-turn context (`appendContext`), and turns that Joshu writes (`requestOrganicResponse` and others), which wait until the model finishes its reply. |
| Tool runner | `packages/voice-realtime/src/nativeToolRunner.ts` | Runs `think` and `start_task`, and builds the tool result that the voice agent speaks, with the list of sends that Joshu made (`delivered`). |
| Delivery claim guard | `packages/voice-realtime/src/deliveryClaimGuard.ts` | Patterns for send claims ("I texted it"), and the correction that a tool result carries when nothing was sent. |
| Work claim guard | `packages/voice-realtime/src/workClaimGuard.ts` | Patterns for work claims ("let me check", "I'm still looking into it"), the state of the current interaction, and the note for a work claim that no tool call backs. |
| Sessions | `packages/voice-realtime/src/twilioRealtimeSession.ts`, `packages/voice-realtime/src/browserRealtimeSession.ts` | The running tool calls of a call, the transcript, and the wiring between the client, the tool runner, and the guards. |
| Voice prompt | `buildNativeVoiceSystemPrompt` in `packages/voice-realtime/src/joshuIdentity.ts` | The rules of the voice agent for tools: `think` for anything about the owner, `start_task` for long work, and no claims that a tool result does not back. With the switch on, `ownerProjectsVoiceRules` replaces the rules about long work. |
| Owner projects client | `packages/voice-realtime/src/ownerProjects.ts` | With the switch on: the switch state, `start_task` on the Joshu task API (with `send_by`), `task_channel`, the route after the call, the project block, the full transcript of a talk, and the list of tasks that the talk started. |
| Transcript route | `src/ownerTasks/voiceRoutes.ts` | `POST /api/owner-projects/voice/transcript`: writes the talk to the owner message record and runs the pass over the transcript. |

The diagram source is [`diagrams/voice-agent-tools.json`](diagrams/voice-agent-tools.json). It shows the path of a request with the switch on, from the owner to a task on a project board, and the pass over the transcript after the talk.

## Theory of operation

A tool call on the native async tool path goes like this:

1. The owner asks for something about the owner, for example a calendar event. The voice agent may say one short line, such as "Let me check", and calls `think`. Each tool is declared `NON_BLOCKING`, so the voice agent keeps listening while the tool call runs.
2. The session starts the tool call with the tool runner. A phone `think` has a budget of 10 seconds. With the switch off, the tool result past the budget says that the work is still running, and the session sends the answer as a late answer when it arrives. With the switch on, a task starts instead (section "Voice as a scribe").
3. The voice agent speaks the tool result. The model marks the end of the interaction with `interactionStatus: IDLE`, and the client reports each tool call of the interaction, also a tool call that arrived after the speech.

The delivery claim guard watches what the voice agent says while a `think` call runs. When the voice agent claims a send and the tool result shows that nothing was sent, the tool result carries a correction, and the voice agent says the correction first.

The work claim guard watches each reply that the voice agent chose to say. It skips tool results and turns that Joshu wrote. When a reply has a work claim, the guard keeps it until the interaction ends. At the end of the interaction the guard does nothing when the interaction made a tool call or when a tool call of the session still runs. Otherwise the session logs `ANTIPATTERN work-claim-without-tool` and adds a note to the conversation. The note quotes the work claim, says that no tool call runs and that the words started nothing, and tells the voice agent to call `think` or `start_task` now if the owner asked for something. When the reply finished without an interruption, the session also asks the voice agent for a turn, at most one time for each utterance of the owner, so the voice agent acts while the owner waits. When the owner cut off the reply, the owner is still talking, and the voice agent reads the note on its next reply.

## Voice as a scribe

With the switch on, the voice agent starts work and keeps the conversation going, and it never waits on the work of a task. The owner can ask for a flight and then ask about tomorrow's calendar in the same breath, and the voice agent starts a task for the flight and answers the calendar question while the task runs.

The voice service reads the switch from `GET /api/owner-projects/status` of Joshu each minute, and it uses its own environment before the first read. A call or a voice chat keeps the state that the switch had when it started. That state decides the voice prompt, the tool declarations, and the paths below.

A request goes one of two ways during the talk:

1. A request that is not a quick answer goes to `start_task`. The tool runner posts the title, the objective, and the words of the owner to `POST /api/owner-projects/tasks`, with origin channel `voice` (phone) or `jchat_voice` (jChat) and the call SID or the jChat session as the chat. Joshu files a goal-mode Kanban task on the project board of the right project. The tool runner answers the voice agent within 900 milliseconds with the task id and the project, and the voice agent names the project when it tells the owner. When Joshu needs longer to file the task, the answer says that the task is still being filed, and the request keeps running in the background.
2. A quick answer goes to `think`. With the switch on, a `think` call goes straight to the api_server of Hermes, without the realtime-goal broker, and its system prompt carries the project block and the think rules of the scribe (no new task from the think call). The think call gets the voice time budget of 10 seconds (`VOICE_THINK_BUDGET_MS`), on the phone and in jChat. When the answer comes within the budget, the voice agent speaks it. Past the budget, the tool runner drops the think request and starts a task with the words of the owner, and the tool result tells the voice agent that a task started. The late answer and the inline jobs of realtime goals are not used.

The opener of a call and the voice chat in jChat get the project block (`GET /api/owner-projects/block`) at the start, so the voice agent can answer "where are we on the flight?" without a tool and does not start a second task for work that already runs. Each fetch of the block has a short timeout and fails open.

On a phone call, when the voice agent starts a task that will take long, it tells the owner that it will call back when the task is done or needs the owner, and that the owner can say "text me" instead. It does not ask for a yes. In the rest of the 900 millisecond budget of `start_task`, the voice service reads the route that the answer will take after the call (`GET /api/owner-projects/tasks/<task id>/route`), so the intake reply can say "I'll text you" or "I'll email you" when the task has a named channel; when that read is slow or fails, the reply says that the voice agent will call back, or text if the owner would rather. When the owner names a channel, at the start (`start_task` argument `send_by`: `sms`, `email`, `call`, or `dont_call`) or later in the call (tool `task_channel`), the voice service records it with `POST /api/owner-projects/tasks/<task id>/channel`. `dont_call` records the first of SMS and email in the channel order. The owner outbox then places one callback for a task from a call, and sends the answer on the next channel when the callback does not reach the owner. A voice chat in jChat promises no callback, because the result comes in jChat.

When the call or the voice chat ends, the session posts the whole talk to `POST /api/owner-projects/voice/transcript`, with the ids of the tasks that the talk started. The session keeps up to 200 turns or 40,000 characters for this post, apart from the 12 turns that it keeps for the summary of a think call. Joshu answers 202 at once and then does three things in the background:

1. It writes each turn to the owner message record, the owner turns as messages in and the turns of the voice agent as delivered messages out.
2. It starts one api_server run in session `voice-pass:<call id>`. The run gets the transcript, the project block, and the tasks that the talk started.
3. The run starts a task with `task_start` for each request of the owner that has no task, also a request said in passing, and it starts no task for a request that a listed task covers. It then appends the notes of the talk to `<files>/Projects/<project slug>/journal_<date>.md` of each project that the talk was about.

Joshu runs one pass for each talk, also when the voice service posts the same talk twice.

## Design decisions

### 2026-09-26: Sends are facts that Joshu records

Decision: the voice agent may say that something was sent only when the tool result lists the send in `delivered`. A send claim before the result gets a correction in the result.

Alternatives: trust the voice agent, or block the speech. Reason: the voice agent cannot know whether a send happened, and the voice service does know. A correction in the result keeps the conversation natural.

### 2026-10-14: The work claim guard decides at the end of the interaction

Decision: the guard keeps the latest work claim of an interaction and decides at `interactionStatus: IDLE`.

Alternative: decide at the end of each reply (`response.done`). Reason: a `NON_BLOCKING` tool call can arrive after the speech, so a check at the end of the reply would add a note to a correct reply.

### 2026-10-14: The work claim guard gives the voice agent a fact

Decision: the guard adds a note with the facts, and the voice agent decides whether to call a tool or to correct itself.

Alternatives:

- Joshu starts `think` from the transcript itself. Rejected, because Joshu would guess the request, and the voice agent owns the conversation.
- A prompt rule only. Rejected as the whole fix, because a prompt cannot tell the voice agent that its reply was cut off before the tool call. The prompt still has the rule that only a tool call starts work, because the rule lowers the number of work claims with no tool call.
- Mute a work claim. Rejected, because the owner then hears nothing and still waits, and because Gemini 3.8 Live reports a generation that Joshu cuts off to the owner as a system error.

### 2026-10-14: A turn only after a finished reply, one time for each utterance of the owner

Decision: after a finished reply the session asks for a turn after the note. After an interrupted reply it adds the note only. The guard asks for at most one turn before the owner speaks again.

Alternative: always ask for a turn. Reason: a turn while the owner talks makes the voice agent talk over the owner, and a voice agent that answers with another work claim could make a loop of turns.

### 2026-10-14: Regular expressions find work claims

Decision: a short list of patterns matches claims about work now or in the next moment, and not offers such as "I can check that for you".

Alternatives: classify each reply with a language model, or add a note after each interaction with no tool call. Reason: a classifier adds latency and cost to each reply, and a note after each small talk reply would make the voice agent call tools for small talk.

### 2026-11-29: Voice is a scribe that starts tasks

Decision: with switch `JOSHU_OWNER_PROJECTS` on, `start_task` makes a task through the task API and answers within a second, `think` is for a quick answer within the voice time budget, and a think call past the budget becomes a task. The voice prompt tells the voice agent to start the task, say so, and keep talking.

Alternatives: keep the late answer of a slow think call, or let the voice agent wait for the work. Reason: a late answer holds the owner on the call for work that has no end time, and a request that becomes a task has one record, one result through the owner outbox, and one place to ask about it. The work claim guard still holds, because each claim that work started now has a tool call behind it.

### 2026-11-29: One pass over the transcript after the talk

Decision: after a call or a voice chat, one api_server run reads the whole transcript with the project block and the tasks that the talk started, makes the missing tasks, and writes the project journals.

Alternatives: make a task from each owner turn in code, or trust the voice agent to start every task. Reason: the voice agent misses requests said in passing, and code cannot tell a request from small talk. One run with the list of started tasks can do both, and the list keeps it from making a second task for a request.

### 2026-12-08: A task from a call comes back by callback

Decision: the voice agent promises a callback for long work on the phone and does not ask for a yes. A channel that the owner names on the call is recorded on the task with `send_by` or `task_channel`, and the owner outbox uses it first. Tool `callback_yes` is gone; the route `POST /api/owner-projects/tasks/<task id>/callback` stays one release for an older voice service and records the named channel `call`.

Alternatives: keep the yes (the decision of 2026-11-29). Send the result in writing after every call.

Reason: with the yes, a call that ended without an answer sent the result to the channel where the owner last wrote, which could be jChat, and on a test box the voice agent did not ask on a call where the owner waited for a question about an order. The owner who asked on a call is waiting for the answer, so a call back reaches the owner, and "text me" covers the owner who does not want a call. The cost is a call that the owner did not ask for; calls happen only inside the call window.

## Limits and failure modes

- A work claim that the patterns do not match gets no note, which is the same as before the guard. Search the voice log for `ANTIPATTERN work-claim-without-tool` and `owner-fact-before-result candidate` to find new phrases.
- A reply with no words and no tool call gets no note, because the voice service cannot tell it from a correct silence after a filler such as "um".
- A work claim about work that was queued on an earlier call gets a note, because no tool call runs on this call. The note tells the voice agent to say that the work is queued, so the cost is one extra sentence at most.
- When Gemini Live does not send `interactionStatus: IDLE`, the guard never decides.
- The legacy tool path (OpenAI Realtime, Gemini 3.1 Flash Live) has no work claim guard, because there the voice service speaks the wait lines itself.
- The scribe tools (`start_task` on the task API, the budget that starts a task, and `task_channel`) run on the native async tool path only. With the switch on, the legacy path gets the project block in its think calls and the pass over the transcript, but it has no `start_task`.
- A think call in an embedded app of jChat (with an app context) has no budget, because a Kanban worker cannot drive the app that the owner has open.
- A think call that passes the budget is dropped on the side of the voice service, but Hermes may finish its run. The think rules keep a think call to quick reads, so a dropped run reads but does not act.
- When Joshu is down at the end of a talk, the transcript is lost and the pass does not run. The tasks that the voice agent started during the talk stay.

## Code map

- Guards: `packages/voice-realtime/src/deliveryClaimGuard.ts`, `packages/voice-realtime/src/workClaimGuard.ts`.
- Tool runner: `packages/voice-realtime/src/nativeToolRunner.ts`. Tool declarations: `packages/voice-realtime/src/realtimeTools.ts`.
- Sessions: `checkDeliveryClaim` and `checkWorkClaim` in `packages/voice-realtime/src/twilioRealtimeSession.ts`, `noteWorkClaim` and `onInteractionIdle` in `packages/voice-realtime/src/browserRealtimeSession.ts`.
- Configuration: `GEMINI_LIVE_MODEL` chooses the path (`gemini-3.8-live*` is the native async tool path). The voice log line `tool mode=native_async` shows the path of a session.
- Scribe: `packages/voice-realtime/src/ownerProjects.ts`, `runThinkWithinBudget` in `packages/voice-realtime/src/nativeToolRunner.ts`, `passOverTranscript` in both sessions, and `src/ownerTasks/voiceRoutes.ts`.
- Tests: `packages/voice-realtime/test/workClaimGuard.test.mjs`, `packages/voice-realtime/test/lateAnswer.test.mjs`, `packages/voice-realtime/test/geminiLiveNative.test.mjs`, `packages/voice-realtime/test/ownerProjectsVoice.test.mjs`, `scripts/test-voice-scribe.mjs`.
