# Owner prompts

## Purpose

This document tells how a box asks the owner for an OK and how the answer of the owner comes back. Each request for an OK is one owner prompt in the owner prompt store. A Hermes approval prompt and an approval request of the action guard are both owner prompts. The latency class of the channel of the request decides how the owner sees an owner prompt, and the reply of the owner resolves the owner prompt by its number. Terms: the glossary of the repository.

## Motivation

Before the owner prompt store, the box asked for an OK in two systems. Hermes showed its own approval prompts: buttons in Slack and Telegram, nothing in jChat (the jChat relay dropped the events), and an SMS through a side file for the platforms of plugin `joshu-owner-projects`. The action guard kept its own pending files and sent its own SMS. A reply found its request through narrow guesses: the newest open request, any text that was YES or NO, and a rule that a pending request of the action guard wins. When two requests were open, or when a request came from an email thread, the reply could go to the wrong request, and a check that the owner never saw blocked the companion until a timeout.

The owner prompt store replaces these guesses with one record that has an id, one state machine for every request, and one way to resolve a request: by its id.

## Architecture

```
Hermes approval gate (terminal, execute_code, protected writes, computer_use, plugin rules)
   |  hook pre_approval_request (agent thread)          present() (transport worker)
   v                                                     |
plugin joshu-owner-prompts --POST /api/owner-prompts-->  |--GET /api/owner-prompts/<id>/wait (long poll)
   |  ctx.post_message (Slack, Telegram)                 |
   v                                                     v
                     Joshu API: owner prompt store (src/ownerPrompts/)
                        ^            ^              ^             ^
   action guard (gate.ts)   SMS ingress   jChat relay (card)   reply route (Slack, Telegram)
```

The parts:

- **Owner prompt store** (`src/ownerPrompts/store.ts`): every owner prompt of the box in `<joshu state>/owner-prompts/prompts.json`, behind one async lock. It is the only code that changes the state of an owner prompt. It emits event `change` after each change.
- **Routes** (`src/ownerPrompts/routes.ts`): loopback only, with the internal service key. Plugin `joshu-owner-prompts` opens owner prompts of Hermes, waits for them, cancels them when Hermes stops waiting, and sends replies from Slack and Telegram.
- **Reply parser and matcher** (`src/ownerPrompts/reply.ts`): one function for the SMS ingress and the reply route.
- **Origin and latency class** (`src/ownerPrompts/origin.ts`, `src/ownerPrompts/latency.ts`): the session key of Hermes gives the channel of the request, and the table gives the delivery.
- **Texts** (`src/ownerPrompts/text.ts`): the message of an owner prompt and the answers to replies.
- **Plugin `joshu-owner-prompts`**: the approval transport `joshu` of Hermes and the hooks around it.
- **jChat relay and card** (`src/jchat/relay.ts`, `apps/hermes-chat/src/OwnerPromptCard.tsx`): event `prompt` and operation `prompt` for the owner prompts of route `card` ([jchat.md](jchat.md)).
- **Hermes patch** `scripts/patch-hermes-approval-transport-all-gates.py`: the third approval gate of Hermes uses the approval transport too.

## Theory of operation

### States

An owner prompt is open when the store opens it. It then changes state once:

| End state | When |
| --- | --- |
| approved | The owner answers YES, or clicks once or session on the jChat card. |
| denied | The owner answers NO, or clicks deny. |
| expired | The expiry passes with no answer. |
| cancelled | The producer stopped waiting (the owner stopped the turn), or the producer is gone (a restart, or an owner prompt of Hermes with no wait for 60 seconds). |

An ended owner prompt does not change again. A second answer gets the reply that the request already ended. The store keeps an ended owner prompt for 7 days.

### A Hermes approval prompt

1. Hermes detects a step that needs an OK and calls its approval gate. With `security.approval.transport: joshu`, the gate hands the request to the approval transport of the plugin and shows none of its own prompts.
2. Hermes fires hook `pre_approval_request` on the agent thread. The hook calls `POST /api/owner-prompts` with the session key, the session id, the chat, the command, the reason, and `approvals.timeout`.
3. The Joshu API finds the origin channel and its latency class. For an email thread (async), it answers `deny_now` and opens nothing. Otherwise it opens the owner prompt with a resolve token, delivers it by SMS or as a jChat card, and answers with the number, the token, and the text. For Slack and Telegram, the hook posts the text in the chat and thread of the request with `ctx.post_message`.
4. Hermes calls `present(request)` on a worker thread. `present` waits with `GET /api/owner-prompts/<id>/wait`, 25 seconds at a time, until the owner prompt ends.
5. For approved and denied, `present` returns the choice. For expired and cancelled, `present` returns nothing after the deadline of Hermes, so Hermes tells the companion that the step timed out and that the owner did not consent.
6. When Hermes stops waiting first, hook `post_approval_response` cancels the owner prompt with reason `producer_stopped`.

### An approval request of the action guard

The action guard opens an owner prompt of kind `action_guard` in process, with an expiry of 30 minutes and the choices once and deny. It sends it by SMS on every channel choice and waits for event `change`. Only an approved owner prompt lets the guarded write run.

### A reply

On SMS, the SMS ingress checks the reply before a companion turn, after the carrier keywords STOP, START, and HELP. On Slack and Telegram, hook `pre_gateway_dispatch` of the plugin sends a reply in a chat with open owner prompts to `POST /api/owner-prompts/reply`, with the resolve tokens of the owner prompts of that chat. Both use the same parser and matcher:

| Reply | Result |
| --- | --- |
| "YES 2", "NO 2" | Owner prompt 2 is resolved, if it went to this chat. When owner prompt 2 has ended, also in another chat, the owner gets the reply that it ended. Otherwise the owner gets the reply that no open request 2 was sent here. |
| "yes", "no" with one open owner prompt in this chat | That owner prompt is resolved. YES approves once. |
| "yes", "no" with more than one | Nothing changes. The owner gets the list of open owner prompts with their numbers. |
| "yes", "no" with none open, and one that expired or was cancelled in the last 30 minutes | Nothing changes. The owner gets the reply that the request ended. After an answered request, a bare YES or NO goes to the companion, because it can be the answer to the next question of the companion. |
| anything else | The text goes to a companion turn. |

## Design decisions

**D1. One store in the Joshu API, in a locked JSON file.** The action guard, the SMS ingress, and the jChat relay are in the Joshu API, so the store is there too. A store in the plugin would put the state in the Hermes process, where the action guard cannot reach it. SQLite would give transactions, but the Joshu API has no SQLite, and a locked JSON file is enough for a few owner prompts each day, as the owner outbox shows. The file is in the Joshu state folder, not in the files of the owner.

**D2. The hook opens and posts, and `present` only waits.** Hermes gives `present` no session key and runs it on a new thread without the session context, so `ctx.post_message` does not work there. Hook `pre_approval_request` runs on the agent thread with the session key and the same request id, so it opens the owner prompt and posts to Slack and Telegram, and `present` finds the owner prompt by the request id. A post from `present` on the gateway loop would copy what `ctx.post_message` already does.

**D3. Only paths that the companion cannot reach resolve an owner prompt.** The SMS ingress resolves after the Twilio signature check, the jChat relay after the desktop sign-in check, and the reply route only with the resolve tokens of the owner prompts. The plugin keeps the tokens in the memory of the gateway process, and the store file has only their hashes. A terminal command of the companion can read the environment of the gateway process, so it can have the gateway key, but it cannot read the memory of the gateway process: Yama `ptrace_scope` is 1 on a box, and the container has no `CAP_SYS_PTRACE`. The limit: the companion runs as root in the same container, so it could still change a plugin or `config.yaml` on purpose. The resolve token stops a companion that calls a route with a key it finds. A check of the Slack message with the Slack API was the alternative, but Telegram has no API to fetch a message.

**D4. The session key gives the origin, and one table gives the latency class.** A session key has the shape `agent:<profile>:<platform>:<chat type>:...`. A jChat session has platform `local`, as Kanban, cron, and desktop sessions do, so a `local` session is jChat only when its session id is in the jChat session index. Email is async: a live question in an email thread waits for a reply that comes hours later, so the companion asks in its reply instead. Every origin that is not interactive and not email gets an SMS, so no owner prompt waits where nobody can see it. An api_server turn without an approval notifier never reaches the approval transport: Hermes denies the step by `approvals.unattended_mode`, as before.

**D5. A reply resolves by its number, and one function parses it.** The parser is the parser of the action guard with an optional number, so the words and the rule for short confirmations do not change. A bare YES resolves only when it can mean one owner prompt; with two, a guess could approve the wrong step, so the box asks for the number.

**D6. A restart cancels what nobody waits for.** The waiter of the action guard is in the memory of the Joshu API, so its open owner prompts are cancelled at start. The plugin waits again after a restart of the Joshu API, so an owner prompt of Hermes is cancelled only when no wait came for 60 seconds. A late reply then gets the answer that the request already ended, and the step does not run.

**D7. The Hermes config sync owns the approval settings.** Joshu writes `security.approval.transport: joshu`, `transport_fallback: deny`, and `approvals.timeout: 300`, and enables the plugin. Five minutes gives the owner time to read an SMS and is the default of Hermes. With `deny` as the fallback, a broken transport denies, and Hermes never falls back to a prompt that nobody sees. The config sync leaves `approvals.mode` as it is.

**D8. jChat shows a card.** The jChat relay forwards the owner prompts of the sessions of a connection and resolves the click by id. The card offers once, session, and deny, and shows the end state when the owner prompt ends in another way.

**D9. The old paths go away in the same change.** The SMS bridge of plugin `joshu-owner-projects` and the pending files of the action guard are removed, so no second record of an open request stays behind.

**D10. A Hermes patch sends the third approval gate through the approval transport.** Hermes has three approval gates. The gates for terminal commands and `execute_code` use the approval transport; the gate for protected file writes, computer_use, and plugin rules does not, also on upstream Hermes main at the end of 2026. Without the patch, that gate would keep the built-in prompts and a second record. With no approval transport selected, the patch changes nothing. Later Hermes versions move the gate to `approval/gate.py`, so the patch target moves with the pin.

## Limits and failure modes

- Hermes runs at most 8 approval transport calls at the same time. A ninth waiting turn gets a denial, which is safe.
- A wait of up to 5 minutes holds a companion turn, as a built-in prompt of Hermes did.
- Slack and Telegram have no buttons for an owner prompt. The owner replies YES or NO.
- When the approval transport is selected and the plugin is missing (a rollback to an older image), Hermes denies each approval. The rollback must set `security.approval.transport` back to `builtin`.
- The resolve token does not stop a companion that changes the box on purpose (D3).
- In an email thread, the companion asks for the OK in its reply, but a YES by email is again an email turn, so the step gets a denial again. The owner gives the OK for such a step in jChat, by SMS, or in Slack. A later change on long work by email handles this case.
