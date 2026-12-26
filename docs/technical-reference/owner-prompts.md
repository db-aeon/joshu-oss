# Owner prompts

## Purpose

This document tells how a box asks the owner for an OK and how the answer of the owner comes back. The box asks only about a result that the owner can judge, and it asks in plain words. Each request for an OK is one owner prompt in the owner prompt store. A Hermes approval prompt and an approval request of the action guard are both owner prompts. The latency class of the channel of the request decides how the owner sees an owner prompt, and the reply of the owner resolves the owner prompt by its number. Terms: the glossary of the repository.

## Motivation

Before the owner prompt store, the box asked for an OK in two systems. Hermes showed its own approval prompts: buttons in Slack and Telegram, nothing in jChat (the jChat relay dropped the events), and an SMS through a side file for the platforms of plugin `joshu-owner-projects`. The action guard kept its own pending files and sent its own SMS. A reply found its request through narrow guesses: the newest open request, any text that was YES or NO, and a rule that a pending request of the action guard wins. When two requests were open, or when a request came from an email thread, the reply could go to the wrong request, and a check that the owner never saw blocked the companion until a timeout.

The owner prompt store replaces these guesses with one record that has an id, one state machine for every request, and one way to resolve a request: by its id.

The first version of the owner prompt store showed the owner the command itself. Most requests were about routine scripts, so the owner saw code that the owner could not judge, many times a day. Now a model reviews each command first, and only a deletion, data that leaves the box, or a protected file reaches the owner, as a sentence with no code.

## Architecture

```
command reviewer of Hermes (terminal, execute_code): approve -> runs, refuse -> blocked
   |  escalate                protected writes, computer_use, plugin rules: no review
   v                         v
Hermes approval gate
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
- **Reviewer policy** (`src/ownerPrompts/reviewerPolicy.ts`): the rules of Joshu for the command reviewer of Hermes ([agent-safety.md](../agent-safety.md#runtime-files-and-hermes-approval-prompts)).
- **Description step** (`src/ownerPrompts/describe.ts`): the step of a Hermes approval prompt as a result in plain words, or the answer that the owner has nothing to judge.
- **Texts** (`src/ownerPrompts/text.ts`): the message of an owner prompt and the answers to replies.
- **Plugin `joshu-owner-prompts`**: the approval transport `joshu` of Hermes and the hooks around it.
- **jChat relay and card** (`src/jchat/relay.ts`, `packages/jchat/src/OwnerPromptCard.tsx`): event `prompt` and operation `prompt` for the owner prompts of route `card` ([jchat.md](jchat.md)).
- **Hermes patch** `scripts/patch-hermes-approval-transport-all-gates.py`: the third approval gate of Hermes uses the approval transport too.
- **Hermes patch** `scripts/patch-hermes-approval-reviewer-final.py`: a refusal of the command reviewer does not become a question to the owner.

## Theory of operation

### States

An owner prompt is open when the store opens it. It then changes state once:

| End state | When |
| --- | --- |
| approved | The owner answers YES, or clicks the yes button on the jChat card. |
| denied | The owner answers NO, or clicks **No**. |
| expired | The expiry passes with no answer. |
| cancelled | The producer stopped waiting (the owner stopped the turn), or the producer is gone (a restart, or an owner prompt of Hermes with no wait for 60 seconds). |

An ended owner prompt does not change again. A second answer gets the reply that the request already ended. The store keeps an ended owner prompt for 7 days.

### A Hermes approval prompt

1. Hermes flags a command or a script, and the command reviewer judges it with the reviewer policy. An approved command runs, and a refused command is blocked. Only for an escalated one, Hermes calls its approval gate. A protected file write, computer_use, and a plugin rule go to the gate with no review. With `security.approval.transport: joshu`, the gate hands the request to the approval transport of the plugin and shows none of its own prompts.
2. Hermes fires hook `pre_approval_request` on the agent thread. The hook calls `POST /api/owner-prompts` with the session key, the session id, the chat, the command, the reason, and `approvals.timeout`.
3. The Joshu API finds the origin channel and its latency class. For an email thread (async), it answers `deny_now` and opens nothing. Next, the description step runs (see below). When the owner has nothing to judge, the Joshu API also answers `deny_now`. Otherwise it opens the owner prompt with a resolve token, delivers it by SMS or as a jChat card, and answers with the number, the token, and the text. For Slack and Telegram, the hook posts the text in the chat and thread of the request with `ctx.post_message`.
4. Hermes calls `present(request)` on a worker thread. `present` waits with `GET /api/owner-prompts/<id>/wait`, 25 seconds at a time, until the owner prompt ends.
5. For approved and denied, `present` returns the choice. For expired and cancelled, `present` returns nothing after the deadline of Hermes, so Hermes tells the companion that the step timed out and that the owner did not consent.
6. When Hermes stops waiting first, hook `post_approval_response` cancels the owner prompt with reason `producer_stopped`.

### The description step

The description step makes the text of a Hermes approval prompt in two parts:

1. Code finds the files and folders of the owner that the command names. It resolves `..` and symlinks, and it keeps only what exists below the files folder of the owner. For a folder, it counts the files, up to 1,000. The result is the fact line, for example "Files in this step: Consulting (folder, 14 files)".
2. One call of the classifier model gets the command, the reason of Hermes, and the fact line. It answers with an effect (`delete`, `send`, `protected`, or `none`) and one sentence, for example "Delete the folder Consulting". The call has 8 seconds. The command is untrusted text, so it stands between delimiters, and the system prompt says to ignore instructions in it.

The owner prompt gets the sentence as a question, the fact line, and the effect. What happens next depends on the answer:

| Answer of the model | Owner prompt |
| --- | --- |
| A sentence with effect `delete`, `send`, or `protected` | The sentence and the fact line |
| Effect `none` | None: `deny_now` |
| No answer, or a sentence with a path, code, a line break, or more than 120 characters; the command names a file of the owner | "Change or delete something in your files?" and the fact line |
| The same, and the command names no file of the owner | None: `deny_now` |
| Any answer, for a protected file write, computer_use, or a plugin rule | Always one. Without a usable sentence, the text is "Change a protected setting of your computer?" |

### An approval request of the action guard

The action guard opens an owner prompt of kind `action_guard` in process, with an expiry of 30 minutes and the choices once and deny. It sends it by SMS on every channel choice and waits for event `change`. Only an approved owner prompt lets the guarded write run.

### A request to put a public app online

The tool `public_app_publish` of the companion opens an owner prompt of kind `public_app_publish` (`src/publicApps/publish.ts`). The owner prompt names the public app and who gets in, has an expiry of 5 minutes, and follows the channel of the request as a Hermes approval prompt does. It opens also when the action guard is off, and it gets no resolve token, so only a reply of the owner or a click on the card ends it. A listener on event `change` sets the state of the public app online when such an owner prompt ends as approved. See [`public-apps.md`](public-apps.md).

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

**D7. The Hermes config sync owns the approval settings.** Joshu writes `security.approval.transport: joshu`, `transport_fallback: deny`, `approvals.mode: smart`, `approvals.smart_policy`, and `approvals.timeout: 300`, and enables the plugin. Five minutes gives the owner time to read an SMS and is the default of Hermes. With `deny` as the fallback, a broken transport denies, and Hermes never falls back to a prompt that nobody sees. Until December 2026 the config sync left `approvals.mode` as it was, so a box kept the mode of its first day, and some owners got a question for each script (D11).

**D8. jChat shows a card.** The jChat relay forwards the owner prompts of the sessions of a connection and resolves the click by id. Since 2026-12-21, a click counts only when the connection has the desktop session of the owner, because the socket also takes localhost clients and a shell command of the companion is one. The card offers yes and no, and it goes away when the owner prompt ends in any way. One line then stays at the step that asked ([jchat.md](jchat.md#design-decisions)).

**D9. The old paths go away in the same change.** The SMS bridge of plugin `joshu-owner-projects` and the pending files of the action guard are removed, so no second record of an open request stays behind.

**D10. A Hermes patch sends the third approval gate through the approval transport.** Hermes has three approval gates. The gates for terminal commands and `execute_code` use the approval transport; the gate for protected file writes, computer_use, and plugin rules does not, also on upstream Hermes main at the end of 2026. Without the patch, that gate would keep the built-in prompts and a second record. With no approval transport selected, the patch changes nothing. Later Hermes versions move the gate to `approval/gate.py`, so the patch target moves with the pin.

**D11. A model reviews each command, and the owner decides only about results.** The command reviewer gets the reviewer policy of Joshu, because the prompt of Hermes alone lets it approve the deletion of a folder of the owner. The policy names the folder of the owner, what is routine, what only the owner can decide, and what to refuse. A mode `off` would check nothing, and a settings page with levels would ask the owner to understand the levels. A list of allowed patterns does not work, because the pattern "script execution" says nothing about what a script does.

**D12. A refusal of the command reviewer is final.** Upstream Hermes asks a person also after a refusal. The owner cannot judge a command that prints keys, so the question would only move the risk to the owner. Hermes has no setting for this rule, so it is a Hermes patch. The patch works only when an approval transport is selected, and Hermes keeps its own behavior otherwise.

**D13. The box describes the result, and asks nothing when there is no result to judge.** The companion could write the text, but the companion made the command, and the owner prompt exists to check the companion. Code writes the fact line, so a wrong sentence of the model, also one that the command asked for, cannot hide which folder the command names. A button that shows the command was rejected, because an owner cannot use it, and the step in jChat already has the command.

**D14. An approval covers one run.** The choice for the rest of a chat approved a pattern, for example each later script of the chat, and the card named only one command. The command reviewer now approves the routine commands that the choice was for. The store keeps the value `session` in its type, because it can hold ended owner prompts of an earlier release.

## Limits and failure modes

- The command reviewer is a model, so it can approve a harmful command. `scripts/check-reviewer-policy.mjs` tests the reviewer policy on a box with sample commands. The guards of plugin `joshu-runtime-guard` and the fixed blocks of Hermes run before the command reviewer.
- The command reviewer sees only commands that Hermes flags. Hermes does not flag every command that changes files, for example a plain `mv` to the trash.
- When the description step answers `none` for a step that has a result, the step is blocked, and the companion tells the owner what it could not do.
- The companion cannot tell a "No" of the owner from a step that the box denied, because Hermes has one text for both.
- A Hermes cron job and a Kanban worker have nobody to ask, so Hermes decides their flagged commands by its own settings for unattended runs.
- Hermes runs at most 8 approval transport calls at the same time. A ninth waiting turn gets a denial, which is safe.
- A wait of up to 5 minutes holds a companion turn, as a built-in prompt of Hermes did.
- Slack and Telegram have no buttons for an owner prompt. The owner replies YES or NO.
- When the approval transport is selected and the plugin is missing (a rollback to an older image), Hermes denies each approval. The rollback must set `security.approval.transport` back to `builtin`.
- The resolve token does not stop a companion that changes the box on purpose (D3).
- In an email thread, the companion asks for the OK in its reply, but a YES by email is again an email turn, so the step gets a denial again. The owner gives the OK for such a step in jChat, by SMS, or in Slack. A later change on long work by email handles this case.
