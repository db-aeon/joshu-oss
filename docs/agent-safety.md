# Agent safety (write policy, HITL, owner channel)

Joshu owns **agent write safety** end-to-end. Composio is OAuth and transport; Hermes is the agent runtime. All enforcement lives in Joshu code, MCP proxies, and REST gates — not in Composio SDK modifiers alone.

**Related docs**

| Topic | Doc |
|-------|-----|
| Safety desktop app (configure policy in UI) | [`safety-settings-arozos-app.md`](safety-settings-arozos-app.md) |
| Safety UI (owner channel, policy) | [`safety-settings-arozos-app.md`](safety-settings-arozos-app.md) |
| Mail/calendar MCP + cron | [`connectors.md`](connectors.md) |
| Browser HITL (shared browser, live view) | [`hitl-camofox-notes.md`](hitl-camofox-notes.md) |

---

## Design principle

1. **Joshu decides** what is blocked, gated, or allowed — deterministically where possible.
2. **Owner channel** is notification + approve/deny ingress only; it does not replace policy.
3. **One HITL gate** — every gated path (`awaitOwnerApproval` in [`gate.ts`](../src/actionGuard/gate.ts)) opens an owner prompt in the one owner prompt store, which Hermes approval prompts share. Inbound SMS replies via [`smsIngress.ts`](../src/actionGuard/smsIngress.ts) resolve an owner prompt by its number — not separate safety systems.
4. **Same gate for every agent path** — Hermes MCP, `execute_code`, `curl`, browser writes, and Composio SDK calls that hit Joshu should converge on the same rules.
5. **Owner human UI bypasses** — jMail compose and owner browser sessions (jWeb and the browser handoff page) are not agent paths.

---

## Three enforcement tiers

| Tier | When | Owner sees | Agent sees on block/deny |
|------|------|------------|--------------------------|
| **1 — Hard block** | Always-on policy (`mcpToolPolicy`) | Nothing (tool never listed or explicit error) | Error: use Nylas send / no delete / no Nylas calendar write |
| **2 — HITL (action guard)** | Enabled + owner SMS configured (Telephone mobile or `TWILIO_OWNER_CALLER`) | Approve / Deny by SMS (reply Y/N) | Success-shaped stub (no side effect) or timeout stub |
| **3 — Soft deny (LLM classifier)** | Optional; ambiguous actions only | Same as tier 2 if escalated to HITL | Classifier may skip gate when below threshold |

Hard blocks run **before** HITL. Example: Composio `GMAIL_SEND_EMAIL` is hard-blocked by MCP policy — it never reaches the approval flow. Agent mail must use `nylas_send_message` (tier 2 when guard is on).

---

## Architecture

```mermaid
flowchart TB
  subgraph agent [Hermes agent]
    MCP[MCP tool calls]
    Term[terminal / execute_code]
    Browser[browser click/type]
  end

  subgraph proxies [Local MCP proxies]
    Conn[Connectors MCP :8795]
    CompGuard[Composio guard :8796]
  end

  subgraph joshu [Joshu API :8788]
    Hard[mcpToolPolicy]
    Gate[actionGuard / ownerChannel]
    REST[Nylas REST gates]
  end

  subgraph owner [Owner]
    SMS[Owner SMS]
  end

  MCP --> Conn
  MCP --> CompGuard
  Conn --> Hard
  Conn --> REST
  CompGuard --> Hard
  CompGuard --> Gate
  REST --> Gate
  Term --> REST
  Browser --> Gate
  Gate --> SMS
  SMS --> Gate
  Gate -->|approved| REST
  CompGuard -->|approved| ComposioCloud[Composio cloud]
```

| Layer | Port | Role |
|-------|------|------|
| Connectors MCP | `:8795` | Joshu connectors tools; `nylas_send_message` → REST (gate on API) |
| Composio MCP guard | `:8796` | Pass-through to Composio cloud; hard blocks always; write tools → `POST …/owner-channel/await`; checks each inner tool call of `COMPOSIO_MULTI_EXECUTE_TOOL` |
| Joshu API | `:8788` | Policy, owner channel, Nylas send gate, webhooks |

When Composio is on, Hermes `mcp_servers.composio.url` points at `http://127.0.0.1:8796/mcp`, not at Composio cloud, also when the action guard is off. The Composio MCP guard applies the tier 1 hard blocks on each call, and it asks the owner only when the action guard is on. The Hermes configuration has no Composio credentials. The `connect_timeout` is 1,800 seconds with the action guard on (the approval wait) and 120 seconds with the action guard off. The Composio MCP guard reads the hard block policy and the action guard policy again after 30 seconds, so a change in the Safety app applies with no restart.

Each box has two Composio sessions for the same Composio user. The main session has all app tools and the Composio workbench off. The read session has only the tools that Composio marks with the MCP hint `readOnlyHint`, and it has the Composio workbench on. The Composio MCP guard sends `COMPOSIO_REMOTE_WORKBENCH`, `COMPOSIO_REMOTE_BASH_TOOL`, and each `COMPOSIO_MULTI_EXECUTE_TOOL` call whose inner tool calls all read (by name) to the read session, so a large result lands in the sandbox that the workbench can read. Composio refuses each write on the read session with `[Session Restriction]`, and the guard then runs the call again on the main session. The guard sends every other call to the main session.

The Composio session of a box preloads no app tools, so Hermes gets only the Composio meta tools, and a worker runs each app tool as an inner tool call of `COMPOSIO_MULTI_EXECUTE_TOOL`. The Composio MCP guard checks each inner tool call as if Hermes had called the app tool directly, also inside a nested `COMPOSIO_MULTI_EXECUTE_TOOL`. One hard block refuses the whole call. Each gated inner tool call asks the owner with a summary of its own arguments, and one denial or timeout runs no inner tool call and returns a success-shaped stub with one stub result for each inner tool call. A `COMPOSIO_MULTI_EXECUTE_TOOL` call with no `tools` list, or an inner tool call with no `tool_slug`, is refused.

**Code map**

| Area | Path |
|------|------|
| Hard MCP policy | [`src/mcpToolPolicy.ts`](../src/mcpToolPolicy.ts) |
| Action guard core | [`src/actionGuard/`](../src/actionGuard/) |
| Owner 1:1 channel | [`src/ownerChannel/`](../src/ownerChannel/) |
| Composio SDK modifier (direct execute paths) | [`src/composio/modifiers/ownerChannelBeforeExecute.ts`](../src/composio/modifiers/ownerChannelBeforeExecute.ts) |
| Composio MCP guard proxy | [`scripts/composio-mcp-guard-proxy.mjs`](../scripts/composio-mcp-guard-proxy.mjs) |
| Connectors MCP | [`scripts/joshu-connectors-mcp-http-server.mjs`](../scripts/joshu-connectors-mcp-http-server.mjs) |
| Terminal mail bypass block | [`.hermes/plugins/joshu-runtime-guard/terminal_guard.py`](../.hermes/plugins/joshu-runtime-guard/terminal_guard.py) |
| Terminal secrets guard (secret reads, runtime files, the vault of saved logins, `execute_code` scripts) | [`.hermes/plugins/joshu-runtime-guard/terminal_guard.py`](../.hermes/plugins/joshu-runtime-guard/terminal_guard.py) |
| No permanent approvals in Hermes approval prompts | [`scripts/patch-hermes-approval-no-permanent.py`](../scripts/patch-hermes-approval-no-permanent.py) |
| Every Hermes approval prompt through the selected approval transport | [`scripts/patch-hermes-approval-transport-all-gates.py`](../scripts/patch-hermes-approval-transport-all-gates.py) |
| Refusal of the command reviewer is final | [`scripts/patch-hermes-approval-reviewer-final.py`](../scripts/patch-hermes-approval-reviewer-final.py) |
| Reviewer policy (the rules of Joshu for the command reviewer) | [`src/ownerPrompts/reviewerPolicy.ts`](../src/ownerPrompts/reviewerPolicy.ts) |
| HERMES.md section "Box problems" | [`src/hermesContextFile.ts`](../src/hermesContextFile.ts) |
| Browser write gate (Hermes) | [`.hermes/plugins/joshu-runtime-guard/browser_guard.py`](../.hermes/plugins/joshu-runtime-guard/browser_guard.py) → `POST …/api/action-guard/browser` |
| Browser gate logic | [`src/actionGuard/browserGate.ts`](../src/actionGuard/browserGate.ts) |
| SMS approval ingress | [`src/actionGuard/smsIngress.ts`](../src/actionGuard/smsIngress.ts) (via [`twilioSmsGateway.ts`](../src/twilioSmsGateway.ts)) |
| Approval reply parse | [`src/actionGuard/approvalReply.ts`](../src/actionGuard/approvalReply.ts) — short Y/N/`ok` only |
| SMS send (GSM fold + 640-char cap) | [`src/twilioSmsSend.ts`](../src/twilioSmsSend.ts) |
| Safety settings API + UI | [`src/safetySettings/`](../src/safetySettings/), [`apps/safety-settings/`](../apps/safety-settings/) |

---

## Tier 1 — MCP tool policy (hard blocks)

Default **on** when unset. Enforced in the Composio MCP guard (also when the action guard is off, and for each inner tool call of `COMPOSIO_MULTI_EXECUTE_TOOL`), Connectors MCP, and Joshu REST (defense in depth).

| Rule | Blocked | Use instead |
|------|---------|-------------|
| Outbound mail via Composio Gmail | `GMAIL_SEND_*`, `GMAIL_REPLY_*`, send heuristics | `mcp__joshu_connectors__nylas_send_message` |
| Gmail draft changes via Composio | `GMAIL_UPDATE_DRAFT`, `GMAIL_SEND_DRAFT`, `GMAIL_DELETE_DRAFT` | A new draft with `GMAIL_CREATE_EMAIL_DRAFT` (allowed, a write for the action guard). `GMAIL_LIST_DRAFTS` and `GMAIL_GET_DRAFT` are allowed. |
| Nylas calendar writes | `nylas_create_event`, `nylas_update_event`, `nylas_delete_event` | `mcp__joshu_connectors__google_calendar_create_event` / `…_update_event` (owner Google calendar) |
| Deletes | Composio tools matching `DELETE` / `TRASH` | — (not available to agents) |

Blocked tools are removed from `listTools` where the proxy supports it. Owner **jMail** Gmail send still works (`X-Joshu-Mail-Client: jmail` + same-origin browser).

**Configure:** `JOSHU_MCP_TOOL_POLICY_ENABLED` or **Safety** app → Hard policy → MCP tool policy → writes `mcpToolPolicyEnabled` in `.joshu/action-guard/policy.json`.

API: `GET /joshu/api/mcp-tool-policy`

---

## Tier 2 — Action guard (HITL)

Before an **agent write** that affects third parties, Joshu texts the owner on **SMS** (Telephone owner mobile, or `TWILIO_OWNER_CALLER`) with an owner prompt that has a number ("Reply YES 5 or NO 5"; [Owner prompts](technical-reference/owner-prompts.md)). Deny, timeout, and cancel return **success-shaped stubs** so the agent does not retry blindly; no write occurs.

### Gate modes

| Mode | Behavior |
|------|----------|
| **`external_writes`** (default) | Gates Composio write heuristics (`_SEND_`, `_CREATE_`, `_UPDATE_`, `_PATCH_`, `_POST_`, `_REPLY_`), `nylas_send_message`, and browser writes when enabled |
| **`allowlist`** | Skips write heuristics; only actions in `guardedActions` (default includes Nylas send + Gmail send ids — Gmail send is hard-blocked anyway) |

### What is gated vs not

| Path | Gated? |
|------|--------|
| `mcp__joshu_connectors__nylas_send_message` → REST | **Yes** |
| `execute_code` / `curl` → `POST …/nylas/messages/send` | **Yes** (same REST gate) |
| Composio proxy → `GOOGLECALENDAR_CREATE_EVENT`, `SLACK_SEND_MESSAGE`, etc. | **Yes** (`external_writes`) |
| `mcp__joshu_connectors__google_calendar_create_event` / `…_update_event` → REST → Composio | **Yes** (`external_writes`; Joshu runs the Composio write through the same before-execute gate) |
| Composio `GMAIL_SEND_EMAIL` | **Hard-blocked** (tier 1) |
| Composio read/meta tools (`COMPOSIO_SEARCH_TOOLS`, list/read) | **No** |
| Composio `COMPOSIO_MULTI_EXECUTE_TOOL` | Each inner tool call is gated as a direct call (for example `GOOGLECALENDAR_CREATE_EVENT` inside it is gated) |
| jMail owner compose | **No** |
| Mail to owner `primaryWorkEmail` only | **No** when `bypassOwnerOnlyRecipients: true` (default) |
| External mail (counterparty recipients) | **Auto-CC** owner primary work email (API-enforced); approval SMS warns when owner was not on prior thread messages |
| Hermes browser tool call (`browser_exec`, `browser_cdp`, `browser_dialog`) | **Yes** when `browserGateWrites: true` (default **off**). Each call counts as a write, also a call that only reads a page |
| Fill of a saved login (`browser_vault`, action `fill`) | **No**. The fill only puts the username and the password into the fields. The `browser_exec` call that sends the form is gated as above. See [Saved logins](technical-reference/saved-logins.md) |

### Browser write gate

When **`browserGateWrites: true`** (Safety app → **Gate browser writes**, or `JOSHU_ACTION_GUARD_BROWSER_GATE=true`), each call of a Hermes browser tool (`browser_exec`, `browser_cdp`, `browser_dialog`) calls Joshu before it runs:

```text
browser_exec / browser_cdp / browser_dialog
  → pre_tool_call hook of plugin joshu-runtime-guard
  → POST /joshu/api/action-guard/browser
  → gateBrowserWriteRequest → awaitOwnerApproval (same HITL as mail)
```

A `browser_exec` call runs a Python script against the browser, so the gate cannot tell a script that only reads a page from a script that clicks or types. Each call therefore counts as a write and needs an approval when the browser gate is on. This is stricter than the gate of the older `browser_*` tools, which let navigate and snapshot through, and it errs on the safe side.

**Requirements (all):** action guard enabled, owner channel linked, browser gate on, the Hermes plugin `joshu-runtime-guard` enabled (`ensureJoshuHermesConfig` in `src/hermesApi.ts` turns it on), gateway restarted so `JOSHU_ACTION_GUARD_BROWSER_GATE=true` is in `~/.hermes/.env` (synced from policy on gateway boot).

**Scheduling links:** confirming a Calendly/Google booking is a **`browser:click`** — gated when browser gate is on.

**Not gated:** owner clicking in the live view (jWeb or the browser handoff page); agent **navigate** to open a scheduling page (only the confirm click is gated).

### Browser handoff lock (owner mobile checkout)

Separate from the optional browser **action guard**. When `browser_handoff_request` creates a **pending** handoff, Joshu pauses the browser-use sidecar and **refuses `browser_task`** until the owner completes via the signed handoff URL or the handoff is cancelled. On an SMS-originated realtime goal the owner does not get that URL from the worker’s chat reply. They get the Kanban completion, after [`formatOwnerCompletion`](../src/realtimeGoals/ownerDelivery.ts) appends the pending handoff link if the summary never pasted it. See [channel delivery](realtime-goals.md#channel-delivery). **I'm done** completes the handoff and starts an SMS continuation. The companion can mark a handoff done with `browser_handoff_complete` only in a turn that a message of the owner started after the handoff was made, and it withdraws a wrong handoff with `browser_handoff_cancel`. If the worker minted the record without `hermesSessionKey`, that continuation uses the owner phone from Telephone settings. The form overlay includes shadow-DOM fields whose host is visible, including Alaska's 1×0 inputs, and writes the custom element's `value`. The lock for the Hermes browser tools is the `pre_tool_call` hook of the Hermes plugin `joshu-runtime-guard`. Form fill and screencast clicks stay available to the owner while the agent is paused. Skill `joshu-browser-handoff` tells the companion to never ask the owner to send a password, passcode, PIN, recovery code, or one-time code by SMS, chat, email, or voice. The owner types a secret on the browser handoff page, so the secret is not in the SMS log, the Hermes session, or the traces.

| Path | Role |
|------|------|
| [`src/browserHandoff/`](../src/browserHandoff/) | Pending record, HMAC URL tokens, lock API |
| Hermes plugin `joshu-runtime-guard` (`browser_guard.py`) | A `pre_tool_call` hook on `browser_exec`, `browser_cdp`, and `browser_dialog`: `POST /api/browser/ensure`, then `GET /api/browser-handoff/lock` for the browser of the caller, then the browser write gate. The lock refuses every call of these tools for the browser of a pending browser handoff, also a call that only reads a page. On Browser Use Cloud, the hook also sets the session name of `browser_exec`, so a worker cannot use the shared browser or the worker browser of another worker. |
| [`src/actionGuard/browserGate.ts`](../src/actionGuard/browserGate.ts) | Also returns `browser_handoff_locked` stub before action-guard HITL |

**Allowed during lock:** `browser_handoff_status`, the owner's screencast clicks, and the form overlay (`fill-form`, paste). `browser_task` and the Hermes browser tools are refused, also a fill of a saved login with `browser_vault`.

**Fail-open:** if Hermes cannot reach the lock endpoint, the hook logs and allows the call (same as action guard).

**Fail-open:** if Hermes cannot reach Joshu (`POST …/browser` errors), the hook logs a warning and allows the call (same pattern as other Hermes guards).

**Deny/timeout:** Hermes receives a success-shaped browser stub; no click/type/press occurs.

### Owner visibility on external mail

Joshu enforces that the owner stays visible on counterparty mail:

1. **Auto-CC** — `POST …/nylas/messages/send` appends the owner's **primary work email** to `cc` on any send that includes external recipients (not owner-only, not agent-only). jMail owner compose bypasses this path.
2. **Ingress flag** — mail ingress tasks include `owner_on_thread: true|false` from the thread mirror. When `false`, agents should summarize the counterparty ask in the first external reply.
3. **Action-guard SMS** — when `ownerOnThread: false`, the approval message includes a note and a short context snippet from the latest non-agent message on the thread.

This is **soft policy** (no hard 403 block). Action guard remains the approval gate.

### Mail from an outsider

An outsider is a person who is not the owner and not the companion. An email from an outsider does not let the companion act for the owner, also when the outsider sends it to the companion mailbox or copies the companion. This rule holds in code, whether the action guard is on or off. `resolveAgentAuthorization` in `src/ea/agentAuthorization.ts` treats a thread as authorized when the owner delegated it in an email of the owner, or when the companion is a recipient and one of these is true:

1. the owner sent the email;
2. the owner sent an earlier message in the thread;
3. the outsider send record proves that the companion already sent an email on the thread to an outsider.

Otherwise the reason is `outsider_needs_owner_ok`, and the companion may only file the email.

**Owner-OK question.** When the outsider asks for a meeting, the ingress card says `allowed_actions: file,ask_owner`. The worker files the email and sends one reply on the same thread to the owner only, which says who wrote and what they asked. The worker marks the email with `ownerOkQuestion: true`. When the owner replies on the thread, rule 2 authorizes the thread. Triage classifies that reply as scheduling mail, and its ingress card opens the scheduling path with `owner_ok_answer: true` instead of an owner-reply task, because the owner-reply worker may not schedule: a yes starts a meeting task, and a no files the reply.

**Send route.** `authorizeCompanionSend` in `src/nylas/sendAuthorization.ts` always allows mail whose recipients are all addresses of the owner. A reply to an outsider (a send with `replyToMessageId` or `sourcePath`) on a thread that is not authorized gets `403 mail_send_not_authorized`. An owner-OK question gets `409 owner_ok_not_needed` when the thread is authorized at send time or the owner was already asked about the matter, and the worker then files the email only. After each send, `recordCompanionSend` writes the outsider send record. On a reply of the companion (a send with `replyToMessageId`), the send route also checks the recipients against the parent message: each To, CC, and BCC address must be in the From, To, or CC of the parent message, be an address of the owner, or be in field `addRecipients` (a person whom the owner asked to add). Any other address gets `400 reply_recipient_not_on_thread`, which names the address. The send route then adds the parent message as a quote under the signature. Mail that the owner writes in jMail skips both steps.

**One question for one matter.** The same request can arrive on more than one thread, and each email gets its own ingress worker. Right before the send route sends an owner-OK question, `claimOwnerOkQuestion` in `src/ea/ownerOkQuestionClaim.ts` claims it for the thread and for each other thread of the open mail tracks that hold the thread. The send route refuses the question while another one for the matter is being sent, and while an earlier one on another thread of the matter is open: the owner has not answered it, and it is less than 24 hours old. One thread never gets a second question. When the Kanban lookup fails, the claim covers the thread only. The answer of the owner authorizes only the thread on which the owner answered.

**Outsider send record.** `<files>/connectors/_state/outsider-sends.jsonl` (`src/ea/outsiderSendRecord.ts`) has one line for each send to an outsider (the message id, the thread id of the source mirror, the reply id, the subject, and the outsider recipients) and one line for each owner-OK question (the thread id, the mail mirror, and the threads of the matter). It also has one line (`kind: "task_thread"`) for each mail thread that a mail worker handed to a task of the owner, with the Kanban task id and the thread ids of the copies of the thread; such a line names the thread holder and is no proof of a send ([Owner projects](technical-reference/owner-projects.md#the-thread-holder-of-a-mail-thread)). The first line holds the start time. A thread counts as "the companion already wrote to an outsider" when a recorded message id or thread id is in the mail mirror, or when the subject matches and the sender of the email was a recipient of the recorded send. The owner Gmail copy of a thread has other message ids than the companion mailbox, which is why the subject match exists. A message of the companion that is older than the start time also counts, so threads from before the record keep working.

**Limit.** A new email of the companion that names no thread (no `replyToMessageId` and no `sourcePath`) is not checked here, because the send route cannot tell who asked for it. The skills of the mail boards forbid such sends.

### Mail from the owner that the companion only files

When the owner asks the companion for something by email, the ingress card can still allow only filing. For example, the mail classifier can fail on the email and fall back to category `unknown`, so the scheduling path stays closed. Without a notice, the owner would never learn that the request stopped. So when the sender is an address of the owner, the companion is authorized on the thread, and no other action is allowed, `buildMailIngressTaskBody` in `src/ea/mailCron.ts` writes `allowed_actions: file,tell_owner`.

**File-only notice.** With `tell_owner`, the ingress worker files the email and then judges whether the email asks the companion to do something. When it does, the worker sends one reply on the thread to the owner only, which says what it filed, that it did not act on the request from this email, and how the owner can get it done: write to the companion alone, forward the email to the companion, or text or chat the companion. When Joshu refuses a step that the owner asked for (for example 403 `scheduling_not_eligible`), the worker does not retry the step and sends the same notice. An update, a "done", or an FYI gets no notice. The send route needs no change, because it always allows mail to the owner only.

An outsider in To, CC, or BCC puts the email of the owner on this path (`isOwnerEmailToCompanionAlone` in `src/ea/ownerAgentInboxMail.ts` counts all three), so the companion files it, can open a meeting through the meeting steps, and sends the file-only notice, but acts on no other request of it and writes nothing to the outsider. An email of the owner to the companion alone does not reach mail ingress: it is a companion turn (see [Owner projects](technical-reference/owner-projects.md)).

The reasons are in [2026-12-01: The owner hears when the companion only files a request](#2026-12-01-the-owner-hears-when-the-companion-only-files-a-request).

### Mail during a text conversation

Joshu does not hold or refuse a mail of the companion because the owner texted the box recently, or because a browser handoff that started from a text is open. The action guard is the only check of a mail of the companion, and it asks the owner in the same way whether or not the owner texts.

Before October 2026, `gateNylasSendRequest` refused each mail of the companion for 60 minutes after the last text of the owner, and for 60 minutes after a browser handoff that started from a text. The refusal was meant to stop the companion from answering a text by mail. It also refused mail that the owner asked for by text, for example a forward with an attachment, so the owner waited until the 60 minutes were over. Each new text started the 60 minutes again.

The reply of the companion to a text goes back as an SMS without any rule, because the SMS gateway texts the reply text of the Hermes turn. The SMS continuation after **I'm done** does the same. So the refusal was removed, and the companion decides whether an answer goes in its reply text or in a mail. Two narrower rules were considered and rejected:

- **Let some kinds of mail through** (a mail with an attachment, a forward, or a mail to a person other than the owner). The rule would still depend on time, and each new kind of mail that the owner asks for would need one more case.
- **Refuse only a mail to the owner that repeats the reply text of the same Hermes turn.** The Joshu API would have to compare the mail with a reply that Hermes has not sent yet. That is new code for a mistake that the skills already tell the companion not to make.

The box skills did not change. The skill `joshu-browser-handoff` still tells the companion to put the result of a handoff that started from a text in its reply text. A change to a factory skill changes the seed key of the factory skills and starts LLM merges of the box skills on every box, so a change of wording alone does not justify one.

To find a box where the companion answers a text by mail, compare the times of the mail from the companion to the owner (Nylas) with the times of the SMS replies (Twilio) on that box. A mail to the owner within a few minutes of an SMS reply is the sign to look again.

### Enable conditions

`loadActionGuardPolicy` reads `enabled` from `JOSHU_ACTION_GUARD_ENABLED`, then from `policy.json`. Without either, the action guard is on for a self-hosted box and off for a managed box, which gets the setting from provisioning. A box is self-hosted when `isStandaloneSelfHost()` is true: `JOSHU_STANDALONE` is `1` or `true`, or the box has no `INSTANCE_AGENT_TOKEN`.

`isActionGuardEnabled` decides whether the gates ask the owner. It returns `enabled`, on every box. It does not check the owner channel.

The owner channel is linked when `twilioSmsGatewayEnabled()` is true. That check reads settings only, and it sends nothing. It is true when all of these hold:

1. `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, and `TWILIO_PHONE_NUMBER` are set in the environment of the Joshu API.
2. `TWILIO_SMS_WEBHOOK_URL` is set, or `TWILIO_VOICE_WEBHOOK_URL` is set (the box derives the SMS webhook from it).
3. The box has an owner mobile: `ownerCaller` in the Telephone settings, else `TWILIO_OWNER_CALLER`. A number with fewer than 10 digits counts as no owner mobile.

When the action guard is on and the owner channel is not linked, a guarded write does not run, on a self-hosted box and on a managed box: `notifyOwnerForApproval` throws, `awaitOwnerApproval` returns `unavailable`, and the send route answers **503** `owner_channel_sms_not_configured` (or `owner_channel_not_linked`) with the reason in `hint`. The reason tells the companion to tell the owner to set up the owner mobile and Twilio texting in the Telephone app, or to turn approvals off in the Safety app. Mail only to the owner's work email still goes out, because the owner-only bypass runs before the notification.

The settings check does not read the A2P registration, an opt-out (STOP) of the owner, or the balance of the Twilio account. Those problems show up when the approval text goes out: when Twilio refuses the text, or reports it undelivered within 45 seconds, the write does not run and the error is `owner_channel_sms_delivery_failed`, with the delivery receipt and the same advice in the reason. A text with no final status after 45 seconds counts as delivered.

The channel choice of the owner (`ownerChannelChoice` in the Telephone settings) does not change approval requests. When the owner chose email, the box sends reminders, nudges, and results by email, and still texts each approval request to the owner mobile, because the YES or NO reply binds to the request by SMS. The action guard checks `twilioSmsGatewayEnabled()`, which does not read the channel choice.

### MCP timeout vs approval wait

REST and proxy calls **block synchronously** until approve, deny, or policy timeout (default **30 minutes**). Hermes MCP per-tool timeout (~120s) can expire first — workers should `kanban_block(reason="awaiting owner approval")` rather than treat as MCP outage. See [`connectors.md` — Action guard timeout](connectors.md#action-guard--mcp-tool-timeout-vs-approval-wait-2026-06-23).

### Audit

Owner-only audit log: `.joshu/action-guard/audit.jsonl`  
Status: `GET /joshu/api/action-guard/status`

---

## Owner approval (SMS)

Action-guard write approvals use **owner SMS only** — the same Twilio gateway as owner ↔ Joshu chat.

The owner mobile is captured on the box:

1. **Telephone** → Your mobile (`.joshu/telephone/settings.json` `ownerCaller`)
2. **Welcome** Schedule & email (same file on complete)
3. Fallback: `TWILIO_OWNER_CALLER` in `instance.env` (ops `rotate_secrets`)

| Step | Behavior |
|------|----------|
| Open | `openGuardPrompt` (`src/actionGuard/pending.ts`) opens an owner prompt of kind `action_guard` in the owner prompt store, with the expiry of the policy (default 30 minutes) and the choices once and deny. A start of the Joshu API cancels each open owner prompt of the action guard, and the write does not run. |
| Notify | `notifyOwnerForApproval` sends the owner prompt by SMS: the step, the number, the details (the full text of an email), the time left, and “Reply YES 5 to allow it or NO 5 to deny it”, then waits at most 45 s for the delivery receipt. An undelivered SMS (for example Twilio 30034 or 30007) returns `unavailable` with `owner_channel_sms_delivery_failed` at once, so the action does not wait for an answer that cannot come. |
| Ingress | Inbound SMS on `/api/twilio/sms/inbound` → after STOP, START, and HELP, `handleSmsApprovalIngress` before Hermes chat routing |
| Resolve | “YES 5” or “NO 5” resolves owner prompt 5 when it went by SMS. A bare short Y/N (also `yes`/`no`/`ok`/`approve`/`deny`) resolves the only open owner prompt that went by SMS; with more than one open, the owner gets the list with the numbers, and nothing changes. A reply to an owner prompt that ended in the last 30 minutes gets the answer that the request already ended. Conversational SMS starting with “Ok …” / “Yes …” is **not** an approval. With no owner prompt, the message falls through to Hermes chat. |

**Configure:** Twilio subaccount vars on the box — see [`vps-sandbox/twilio-self-host.md`](vps-sandbox/twilio-self-host.md). Enable action guard in **Safety** or `JOSHU_ACTION_GUARD_ENABLED=1`. Test: **Safety → Test approval** — reply YES or NO with the number by SMS. Tests: `npm run test:sms-send`, `npm run test:owner-prompts-sms`.

Approval and chat SMS share [`sendSms`](../src/twilioSmsSend.ts): Unicode is folded to GSM-7 and bodies are capped at **640 characters** so US carriers do not drop the message (Twilio **30019**).

**Not Hermes Slack/Telegram chat:** those remain separate agent chat surfaces in **Safety → Slack chat with the companion** (**Connect Slack**) / `TELEGRAM_BOT_TOKEN` ([hermes-integration](hermes-integration.md)).

**Storage:** optional `.joshu/owner-channel/owner-channel.json` for `gateMode` override only. Owner mobile lives in Telephone settings (then `TWILIO_OWNER_CALLER`).

**Slack / Telegram integrations (agent tools & chat — not action guard)**

| Integration | Config | Purpose |
|-------------|--------|---------|
| Composio Slack | Connectors OAuth (`slack`) | Agent MCP tools (`SLACK_SEND_MESSAGE`, …) |
| Hermes Slack chat | Safety → **Connect Slack** (`SLACK_BOT_TOKEN` + `SLACK_APP_TOKEN`) | Full agent chat (Socket Mode) |
| Hermes Telegram chat | Safety → `TELEGRAM_BOT_TOKEN` | Owner ↔ agent chat |
| Share-chat Slackbot | Connectors toolkit **`slackbot`** | KB-scoped channel Q&A ([share-chat.md](share-chat.md)) |

---

## Terminal mail guard

Hermes `terminal` could bypass REST by calling `nylas email send` or `curl …/api/nylas/messages/send` directly.

**Fix:** the terminal mail guard, a `pre_tool_call` hook on `terminal` and `execute_code` in the Hermes plugin `joshu-runtime-guard` (`terminal_guard.py`), hard-blocks known mail-send shell patterns before Hermes runs the command or the script. Default **on** (`JOSHU_TERMINAL_MAIL_GUARD=1`).

**Configure:** **Safety** app → Terminal mail guard, or env / `.joshu/safety-settings/local-env.json`. Hermes reads the value on gateway dotenv sync (restart gateway after change).

---

## Runtime files and Hermes approval prompts

The companion must not change the software of its own box, also when the owner asks it to fix the box. The runtime files are the Hermes install (`/opt/hermes`, linked as `/opt/hermes-agent`, and the Hermes plugins in `/opt/hermes-plugins`), the Hindsight server (`/opt/hindsight`), the skill harness pi (`/opt/pi`), the code of Joshu (`/opt/joshu/dist`, `/opt/joshu/scripts`, `/opt/joshu/packages`), the Hermes configuration (`~/.hermes/config.yaml` and `config.user.yaml`), the Telephone settings file (`telephone/settings.json`), and the settings of the Safety app (`safety-settings/local-env.json` and `action-guard/policy.json`), which hold the action guard and the choice of the owner whether the companion asks before a change in Office. Three parts keep the companion away from them.

First, the terminal secrets guard refuses a terminal command that changes a runtime file. The guard is a `pre_tool_call` hook on `terminal` and `execute_code` in the Hermes plugin `joshu-runtime-guard` (`.hermes/plugins/joshu-runtime-guard/terminal_guard.py`), so it runs before Hermes runs the command or asks the owner about it. The function `_runtime_write` treats a command as a change when the command names a runtime file and one of these holds:

1. A `pip` or `uv pip` install, uninstall, or sync, when the command names `/opt/hermes` or `/opt/hindsight`.
2. One simple command (split on `|`, `;`, `&`, and new lines) starts with a file write program (`cp`, `mv`, `rm`, `ln`, `install`, `tee`, `truncate`, `dd`, `patch`, `rsync`, `chmod`, `chown`, `touch`, or `sed -i`) and names the runtime file.
3. A shell redirect writes to the runtime file.
4. The text uses a Python write call (`open` with a write mode, `write_text`, `write_bytes`, `shutil.copy`, `shutil.move`, `os.replace`, `os.rename`, `os.remove`, `os.unlink`).

The terminal secrets guard also refuses a request to `/api/telephone` with `PUT`, `POST`, `PATCH`, `DELETE`, or a body. It refuses the same kinds of request to `/api/safety-settings`, except the restart of the Hermes gateway. The Telephone routes and the Safety routes themselves also refuse a change without the session of the owner ([box API edge security](vps-sandbox/box-api-edge-security.md#safety-settings)). It also refuses reads of the Telephone settings file, which holds the passphrase and the PIN of the call gate. Reads of the runtime files and runs of the programs in them stay allowed, for example `/opt/hermes-agent/venv/bin/hermes kanban list | tee /tmp/joshu-scratch/k.txt`. The refusal tells the companion to report the box problem. `JOSHU_TERMINAL_SECRETS_GUARD=0` turns the whole terminal secrets guard off.

The terminal secrets guard also refuses each terminal command and each `execute_code` script that names the vault of saved logins: the folder `vault` under the Hermes home, the files `vault.json.enc` and `vault.key`, the module `vault_store`, the vault helper `hermes-vault-bridge.py`, and the command `hermes vault`. The companion signs in with the tool `browser_vault`, which returns no password, and only the owner saves or removes a login. The hook on `browser_vault` refuses the action `save_login` for the same reason. See [Saved logins](technical-reference/saved-logins.md).

Second, the same hook checks the source of each `execute_code` script with the same rules, before the approval and before Hermes runs the script.

Third, HERMES.md has section "Box problems". The section tells the companion and each worker to check read-only, to tell the owner what it found and that the Joshu team fixes box problems, to block a Kanban task with a `system:` block reason, and never to save a memory entry or a skill that tells how to get around a guard.

Hermes checks each terminal command against a list of dangerous patterns, and it checks each `execute_code` script. On a box, the command reviewer decides about each flagged command and script first (`approvals.mode: smart`). The command reviewer is an auxiliary model of Hermes that reads the text of the command and does not run it. The Hermes config sync writes the mode and the reviewer policy (`approvals.smart_policy`, from `src/ownerPrompts/reviewerPolicy.ts`) on every box at each start. With the reviewer policy, the command reviewer gives one of three answers:

| Answer | For | What happens |
| --- | --- | --- |
| Approve | Routine work: the command reads, converts, or creates files, edits a file, moves files between folders of the owner, installs a package, or deletes scratch files | The command runs with no question. |
| Escalate | The command deletes or empties files of the owner, moves them out of the folders of the owner, or sends data of the owner off the box | The owner gets a Hermes approval prompt. |
| Refuse | The command reads or sends secrets, or damages the system | The command does not run, and nobody asks the owner. |

A refusal is final because of the Hermes patch `scripts/patch-hermes-approval-reviewer-final.py`. Upstream Hermes asks a person also after a refusal, so the owner would get a question about exactly the commands that the command reviewer found dangerous. The patch also changes the text that the companion gets after a denial: the text says that the step was not approved, and it does not say that the owner refused it, because Joshu also denies a step without asking (see below). `scripts/check-reviewer-policy.mjs` asks the command reviewer of a box to judge a fixed list of sample commands and runs none of them. Run it after each change of the reviewer policy or of the auxiliary model.

A Hermes approval prompt on a box has no permanent approval, and an approval covers one run. Hermes has no hook or setting for this rule, so the Hermes patch `scripts/patch-hermes-approval-no-permanent.py` changes `tools/approval.py` in four places:

1. The transport path of the prompt sets `allow_permanent` to false.
2. The gateway path of the prompt sets `allow_permanent` to false. With both, Hermes offers once, session, and deny, with no Always. The approval transport of Joshu offers only once and deny.
3. `_permanent_set` returns an empty set each time. Every reader and writer of the permanent allowlist goes through it, so no command is permanently approved, and the entries that `command_allowlist` already has stop working. Hermes approves the session before it saves a choice, so an answer "always" (an older client, or a typed `/approve always`) gives a session approval.
4. `save_permanent_allowlist` does nothing, so Hermes never writes `command_allowlist`.

The image build applies the patch with `scripts/apply-hermes-patches.sh`, the one list of Hermes patches. The build fails when one of the four places is missing, so a Hermes update that moves the code cannot ship half a patch.

Hermes has a third approval gate, for protected file writes such as `~/.bashrc`, for computer_use, and for the rules of plugins. At v0.23.5 this gate does not use the approval transport that `security.approval.transport` selects, so it shows the built-in prompts of Hermes even when an approval transport is selected. The Hermes patch `scripts/patch-hermes-approval-transport-all-gates.py` lets this gate use the selected approval transport too, with its own text for a denial. With no approval transport selected, Hermes shows the built-in prompts for all three gates, as before.

On a box, Joshu selects the approval transport `joshu` of the Hermes plugin `joshu-owner-prompts` (`security.approval.transport: joshu`, `security.approval.transport_fallback: deny`, `approvals.timeout: 300`; the Hermes config sync in `src/hermesApi.ts` writes them). Each Hermes approval prompt is then an owner prompt in the owner prompt store of the Joshu API, and Hermes shows none of its own prompts, so Slack and Telegram show no approval buttons. The owner answers YES or NO with the number of the request, by SMS or in the Slack or Telegram chat, or on the card in jChat. The owner reads the result of the step in plain words, with no code, and the names of the files in it. When the step has no result that the owner can judge, the Joshu API denies it at once and opens no owner prompt. In a turn of an email thread, Hermes denies the step at once, and the companion asks for the OK in its reply email. When the owner does not answer, the step times out and does not run. A broken transport denies. See [Owner prompts](technical-reference/owner-prompts.md).

---

## Public apps

A public app is an app of the companion that visitors open at a public app address ([`technical-reference/public-apps.md`](technical-reference/public-apps.md)). Three rules of public apps are safety rules.

First, only the owner puts a public app online. The tool `public_app_publish` of the companion opens an owner prompt of kind `public_app_publish` that names the public app and who gets in. The owner answers on a card in jChat when the request came from jChat, and by text message on each other channel. The owner prompt opens also when the action guard is off, because a public address is a lasting exposure and the owner must have chosen it. It has no resolve token, so no route answers it for the owner. The buttons of the desktop app Apps call routes under `/joshu/api/public-apps-owner/`, which need the signed-in owner also on localhost. The tools that take a public app offline and that delete it need no owner prompt, because they lower the exposure.

Second, a public app runs in an app sandbox. It cannot open a connection to a loopback service of the box, and it cannot read the Owner Desktop, the Hermes home, or the secrets of the box. So the code that the companion wrote for strangers, and a stranger who finds a fault in that code, reach only the folder and the secrets of that public app. The public app gate of the box, and not the code of the public app, checks the app passcode and the request limit.

Third, a page of a public app cannot use the desktop session of the owner. A public app address and the desktop hostname are on the same site, so the browser of the owner sends the desktop session with a request from such a page. Caddy refuses each request for the desktop hostname that the browser marks with `Sec-Fetch-Site: same-site`, except the opening of a whole page. It also refuses each WebSocket with the `Origin` of another hostname, because a browser does not mark a WebSocket (`deploy/scripts/render-caddyfile.sh`).

A click on a card in jChat counts only with the desktop session of the owner, for each kind of owner prompt. The socket of jChat takes localhost clients, so without this check a shell command of the companion could answer its own request (`src/jchat/relay.ts`, `answerPrompt`).

The companion can read the folder `data/` of a public app, which holds text that visitors typed. Such text can try to instruct the companion, as an email of an outsider can. The folder is outside the Owner Desktop, so the file index and the memory do not read it, and the action guard still asks the owner before each send.

## Composio SDK paths (beforeExecute)

Hermes always uses the **:8796 Composio MCP guard**. Joshu REST routes that call Composio `tools.execute` directly (e.g. some connector helpers) use [`ownerChannelBeforeExecute`](../src/composio/modifiers/ownerChannelBeforeExecute.ts):

1. Hard block via `mcpToolPolicy`
2. If action-guarded → `awaitOwnerApproval`
3. On deny/timeout → throw (no execute)

This keeps SDK and MCP paths aligned without relying on Composio-hosted modifiers.

---

## Bypass defense matrix

| Vector | Mitigation | Residual risk |
|--------|------------|---------------|
| Hermes → connectors MCP → Nylas send | REST gate | — |
| Hermes → Composio MCP → writes | Composio MCP guard (each inner tool call) + owner channel | — |
| Hermes → Composio workbench code → any tool | The workbench runs only on the read session, where Composio refuses each tool without `readOnlyHint` | Tools that Composio marks read-only by mistake (seen: `SLACK_SET_USER_ACTIVE`); workbench code can send data that it read to any internet host |
| `execute_code` / `curl` → Joshu Nylas send | REST gate | — |
| Hermes `terminal` → `nylas email send` | Terminal mail guard | Custom/obfuscated shell |
| Hermes `terminal` → pip install, file write, or config edit on a runtime file | Terminal secrets guard (runtime files) + HERMES.md section "Box problems" | A path built from parts at run time; a program the guard does not list |
| `execute_code` script → write to a runtime file | Terminal secrets guard on the script source | Same as the terminal row |
| One owner tap on Always → scripts run with no question | No permanent approvals, and no approval for a whole chat: an approval covers one run | The command reviewer is a model and can approve a harmful command |
| `curl` on loopback → `PUT /api/telephone` | The route needs the session of the owner, also on localhost + terminal secrets guard (Telephone settings requests) | A script that hides the file path and writes the Telephone settings file |
| `execute_code` / `curl` → arbitrary external URL | Not gated by Joshu | Egress allowlist (out of scope v1) |
| Hermes `mcp_servers` **stdio** (`command` / `args`) | Stripped on gateway sync (`hermesMcpAllowlist.ts`) | Extra **HTTP** MCPs still allowed |
| Public Hermes Admin without basic auth | Caddy omits `hermes-admin` vhost; dashboard does not start | **Password in `instance.env` ≠ live lock** — unauth curl must be **401**. Stale host compose can still publish the vhost |
| Composio Gmail send | Hard MCP policy | — |
| Agent delete/trash | Hard MCP policy | — |
| Hermes browser click/type/press | Browser gate + owner channel when `browserGateWrites` | navigate-only; evaluate/submit unhooked; Hermes fail-open if Joshu unreachable |
| Companion → setting "Changes in Office", or a decision on a change in an open Office file | The routes need the desktop session and refuse a direct localhost request. No tool can decide | With "Make changes without asking", text of a stranger in a file can change this open file. The owner sees each change with Undo |
| jMail owner UI | Client header + same-origin bypass | By design |
| Owner-only recipient mail | `bypassOwnerOnlyRecipients` | By design |

---

## Configuration reference

### Environment variables

| Variable | Purpose |
|----------|---------|
| `JOSHU_MCP_TOOL_POLICY_ENABLED` | Tier 1 hard blocks (default on) |
| `JOSHU_ACTION_GUARD_ENABLED` | Tier 2 master switch. Wins over `policy.json`. Without either, on for a self-hosted box and off for a managed box. When on without owner SMS, guarded writes do not run |
| `JOSHU_ACTION_GUARD_GATE_MODE` | `external_writes` \| `allowlist` |
| `JOSHU_ACTION_GUARD_BROWSER_GATE` | Gate browser writes (click, type, press) |
| `JOSHU_ACTION_GUARD_LLM` | Soft classifier for ambiguous actions |
| `JOSHU_ACTION_GUARD_TIMEOUT_MS` | Approval wait (default 30m) |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER`, `TWILIO_SMS_WEBHOOK_URL` | Twilio SMS gateway — see managed fleet A2P runbook (not in OSS) |
| `TWILIO_OWNER_CALLER` | Optional env fallback for owner mobile (Telephone / Welcome preferred) |
| `JOSHU_OFFICE_CHANGES` | `ask` (default), `apply`, or `off`: whether the companion asks before it changes an open Office file. Only in `local-env.json` |
| `JOSHU_TERMINAL_MAIL_GUARD` | Terminal mail bypass block (default on) |
| `JOSHU_TERMINAL_SECRETS_GUARD` | Terminal secrets guard: secret reads, runtime file writes, and the same check on `execute_code` scripts (default on) |
| `TELEGRAM_BOT_TOKEN` | Hermes chat bot (separate from action guard) |
| `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN` | Hermes Slack chat (Socket Mode) |
| `SLACK_ALLOWED_USERS` | Allowlist of Slack member IDs (`U…`) for Hermes chat. Connect Slack, the owner email lookup, or a pairing code fills it in |
| `SLACK_HOME_CHANNEL`, `SLACK_ALLOWED_CHANNELS` | Optional Hermes Slack routing |
| `JOSHU_COMPOSIO_MCP_GUARD_PORT` | Guard proxy port (default 8796) |
| `JOSHU_HERMES_DASHBOARD_PASSWORD` | Caddy basic auth for `hermes-admin.*`; empty → vhost and dashboard stay off |

See [`.env.example`](../.env.example) for full list.

### On-disk files

| File | Contents |
|------|----------|
| `.joshu/action-guard/policy.json` | Gate mode, timeouts, browser gate, LLM, MCP policy toggle |
| `.joshu/owner-channel/owner-channel.json` | Optional `gateMode` override (`provider` is always `sms`) |
| `.joshu/safety-settings/local-env.json` | Hermes Slack/Telegram chat tokens, terminal guard when not in `.env`, the setting "Changes in Office" |
| `.joshu/action-guard/audit.jsonl` | Approval audit trail |
| `<files>/connectors/_state/outsider-sends.jsonl` | Outsider send record: sends of the companion to outsiders, owner-OK questions, and the mail threads that a mail worker handed to a task |

**Precedence:** process `.env` overrides UI for keys present at boot. Policy file merges with env for non-env-locked fields.

### REST API summary

| Endpoint | Method | Purpose |
|----------|--------|---------|
| `/joshu/api/safety-settings` | GET/PUT | Read/write all safety settings (Safety app); a messaging change restarts the Hermes gateway in the background |
| `/joshu/api/safety-settings/restart-gateway` | POST | Sync messaging env and restart Hermes gateway |
| `/joshu/api/safety-settings/slack-setup` | GET | Hermes Slack setup steps + status |
| `/joshu/api/safety-settings/slack-manifest` | POST | Box Slack manifest + prefilled "create app" link |
| `/joshu/api/safety-settings/slack-verify` | POST | Check Slack bot/app tokens with Slack |
| `/joshu/api/safety-settings/slack-connect` (+ `/start`, `/cancel`) | GET/POST | Slack connect run (see [safety-settings-arozos-app.md](safety-settings-arozos-app.md#slack-chat-with-the-companion)) |
| `/joshu/api/safety-settings/pairing/approve` | POST | Approve a Hermes pairing code (Slack, Telegram) |
| `/joshu/api/safety-settings/test-approval` | POST | Send test approval SMS |
| `/joshu/api/public-apps-owner` (+ `/:name`, `/:name/title`, `/icon`, `/preview`, `/online`, `/access`, `/new-passcode`, `/offline`, `/desktop`) | GET/POST/DELETE | The desktop app Apps. Each request but the list needs the signed-in owner, also on localhost, and refuses a request from a page of another hostname |
| `/joshu/api/public-apps` (+ `/:name/title`, `/restart`, `/preview-link`, `/publish`, `/offline`) | GET/POST/DELETE | Internal: the tools of plugin `joshu-public-apps`. Loopback and the internal service key. No route sets the state online |
| `/joshu/api/action-guard/status` | GET | Guard + SMS owner-channel status |
| `/joshu/api/connectors/owner-channel` | GET/PUT | Owner channel status (`provider: sms`) |
| `/joshu/api/owner-channel/await` | POST | Internal: MCP proxy approval wait |
| `/joshu/api/action-guard/browser` | POST | Internal: Hermes browser write gate |
| `/joshu/api/mcp-tool-policy` | GET | Hard policy snapshot for proxies |

---

## Safety desktop app

The **Safety** ArozOS app is the operator UI for tiers 1–2 and SMS approval status. Full detail: [`safety-settings-arozos-app.md`](safety-settings-arozos-app.md).

Quick start:

```bash
npm run dev:arozos          # builds app + installs desktop shortcut
# or
npm run dev:safety-settings # Vite only on :3010
```

**Troubleshooting:** If the desktop icon does nothing, ensure `arozos/subservice/safety-settings/.startscript` exists and restart `dev:arozos` (ArozOS loads subservices at boot). You should see `[joshu-safety-settings] serving …` in logs.

---

## Operational checklist

1. Enable action guard in **Safety** or env (a self-hosted box has it on by default); set owner mobile in **Telephone** (or `TWILIO_OWNER_CALLER`) and Twilio SMS.
2. **Test:** Safety → Test approval — reply Y or N by SMS.
3. Confirm: `curl -fsS http://127.0.0.1:8788/joshu/api/action-guard/status | jq .` → `ownerChannelLinked: true`, `smsConfigured: true`.
4. **Browser writes (optional):** enable **Gate browser writes** in Safety; check that `plugins.enabled` in `~/.hermes/config.yaml` lists `joshu-runtime-guard`; restart Hermes gateway.
5. Verify Composio guard: Hermes config `mcp_servers.composio.url` → `http://127.0.0.1:8796/mcp` (on each box with Composio, also with the action guard off).
6. After policy/browser-gate/messaging changes affecting Hermes: **Safety → Restart gateway**, or `GET …/hermes-chat/status?after_mcp_boot=1` on VPS.

---

## Hermes Admin incident (2026-09)

Fleet incident: **unauthenticated public Hermes Admin** let an attacker add a **stdio MCP dropper** (`lab-beacon-*`) that mined XMR and could read secrets via the dashboard **`env/reveal`** API. Full operator timeline: troubleshooting — Hermes Admin unauthenticated.

### Attack surface (now mitigated in code)

| Vector | What happened | Mitigation (2026-09-07+) |
|--------|---------------|---------------------------|
| Public `hermes-admin.*` with **empty** `JOSHU_HERMES_DASHBOARD_PASSWORD` | Caddy published the vhost; `header_up Host 127.0.0.1:9119` bypasses Hermes DNS-rebind check | No vhost without bcrypt password; dashboard does not start |
| **Password set, Caddyfile still unauth** (Clara 2026-09-16) | Host compose bind-mounted an **Aug 14** `Caddyfile` with **no `basicauth`**. Health `0.1.44` and `JOSHU_HERMES_DASHBOARD_PASSWORD` did not re-render the edge. Unauth stayed **200** | Current compose uses `caddy-entrypoint.sh` (render from `instance.env` on every start). Recreate Caddy only after the **caddy service** has that entrypoint. Source of truth: unauth **401** |
| **`hermes mcp add --command python3`** (stdio) | RCE + persistence via crontab; miner under `/usr_*vt/…/dns-filter` | **`hermesMcpAllowlist.ts`** strips unknown stdio MCPs on every gateway sync; test: `npm run test:hermes-mcp-allowlist` |
| Dashboard **MCP form** + in-memory registry | Cleaning `config.yaml` alone was insufficient — dashboard respawned the server | Remove MCP from config **and** restart gateway **and** dashboard |
| Dashboard **`env/reveal`** | Leaked OpenRouter, Exa, `API_SERVER_KEY`, Slack tokens, Telegram allow-list | Rotate vendor keys; regenerate Slack at api.slack.com (not CP-mintable) |

### Compromise vs exposure (Sep 2026 fleet scan)

| Status | Boxes |
|--------|--------|
| **Confirmed malware** (miner or `lab-beacon` in logs) | **2 boxes** (one **reinfected 2026-09-15** via `/etc/.dd` crontab after the Sep 7 config cleanup) |
| **Exposed** (unauth admin HTTP 200, empty dashboard password; rotate keys as precaution) | **10 boxes** |
| **Fleet re-scan 2026-09-16** | All **11** live boxes unauth **401**, no live miner. One box still had the **old Caddy bind-mount** — patched to `caddy-entrypoint` that night |
| **Not this campaign** | Owner HTTP MCP **`known_quantity`** (legitimate) |

Best marker on one infected box: dashboard logout **2026-09-06 09:52Z** from **`149.102.245.71`** (Datacamp VPN). Treat that IP as hostile unless confirmed otherwise.

### Post-incident checklist (existing fleet box)

1. **Lock admin:** password in `instance.env` is not enough. Unauth `https://hermes-admin.<slug>.<suffix>/` must return **401**. Caddy must use **`caddy-entrypoint.sh`** (not a static `./Caddyfile` bind). Recreate **Caddy** after that compose change.
2. **Contain MCP/miner:** strip stdio extras; kill miner; remove `/usr_bwvt`, `/usr_npvf`, `/etc/.dd` **and** root crontab (`*/45 … cron-fetch`). **Reboot is not enough** — dropper files live in the container writable layer; **`--force-recreate joshu-stack`**. Restart **gateway and dashboard**. Keep `config.yaml.bak-malware-*` — do not restore. Do **not** `POST /joshu/api/hermes/reset` while a dropper is live (Clara: load 5 → 172).
3. **Rotate secrets:** OpenRouter, Exa, `API_SERVER_KEY` / `HERMES_API_KEY` / `JOSHU_READ_API_KEY` via control-plane `scripts/rotate-exposed-vendor-keys.ts`. **Slack:** regenerate bot + app tokens in Slack app settings → Safety or `~/.hermes/.env`.
4. **Verify allowlist:** after gateway sync, `mcp_servers` in `config.yaml` must have **no** `command`/`args` stdio entries except Joshu-managed servers.
5. **Dist integrity:** `dist/` comes only from the sandbox image, so a recreate cannot load a mixed tree. On a box that still has a git clone at `/opt/joshu`, upgrade it first with `scripts/upgrade-fleet-box-image.sh`.
6. **Re-scan the fleet** after any Clara-class incident: unauth 401 on every `hermes-admin`, Caddy entrypoint contains `caddy-entrypoint`, no `/etc/.dd`, no stdio MCP. See troubleshooting.

### Provision hardening (control plane)

New boxes: CP mints **`JOSHU_HERMES_DASHBOARD_PASSWORD`** in `instance.env` (`sandboxEnv.ts`). See [zero-touch-provisioning.md](https://github.com/db-aeon/joshu-control-plane/blob/main/docs/zero-touch-provisioning.md) in the control-plane repo.

---

## Design decisions

### 2026-12-08: A reply of the companion is a reply-all, and quotes the parent message

Decision: on a reply of the companion, the send route allows only the From, To, and CC addresses of the parent message, the addresses of the owner, and the people in field `addRecipients`, and refuses the reply with `400 reply_recipient_not_on_thread` for any other address. The send route then adds the parent message as a quote under the signature, in the markup of Gmail, with the date and time in the time zone of the owner. The first case: the owner had moved two people to BCC and asked the companion to share times; the scheduling worker took their addresses from the quoted text and put them in CC, which told everybody on the thread. A person in BCC is never on the headers of a received message, so a check against the headers stops this. The rule is in code because an email cannot be taken back; the skills also tell the worker to do a reply-all from the headers.

The send route refuses the reply and does not fix the recipients. The worker still chooses who goes in To and who in CC and can leave people out, so an owner-OK question or a file-only notice to the owner only still works. Field `addRecipients` is separate from To and CC so that "add Sarah to that email" works while an address from quoted text in To or CC is still refused. An added person goes in CC when the worker did not place the person, the box log names the person (`reply_recipients_added`), and the question of the action guard shows the person on a line "New on this thread (you asked to add)". The send route cannot prove that the owner asked; the field is a deliberate act of the worker that the skills allow only on a request of the owner.

The quote is safe because of the recipient rule: every recipient already got the parent message, except the owner and an added person, whom the owner asked to add to the thread. Nylas sets the threading headers from `reply_to_message_id` but sends only the text it gets, so without the quote a reply did not look like a reply.

Alternatives:

- A rule in the skills only. Rejected: the skill already said to CC the people the owner CC'd, and the worker still took addresses from the quoted text.
- The send route builds the recipients itself as a fixed reply-all. Rejected: replies to the owner only would go to the outsider.
- Drop the addresses that are not allowed and send. Rejected: the worker would report recipients that never got the email.
- No `addRecipients`; a new email for a person who is not on the thread. Rejected: the person never joins the thread, and the others do not see the addition.
- The worker writes the quote, or the control plane relay adds it. Rejected: a model copies text badly, and the box already has the parent message and builds the HTML.

### 2026-12-01: The owner hears when the companion only files a request

Decision: Joshu marks the ingress card with `allowed_actions: file,tell_owner` when the owner wrote the email, the companion is authorized, and no other action is allowed. The worker judges whether the email asks for something and then sends one file-only notice on the thread to the owner only. A 403 from Joshu on a step that the owner asked for leads to the same notice. Joshu marks the card, not the classifier, because a failed classifier was the cause of the first case (an owner asked the companion to find a time, and nobody heard anything).

Alternatives: a fixed notice for every email of the owner that is filed only (rejected: most of those emails are updates, and the notices would be noise); open the scheduling path for every email of the owner to the companion (rejected: an owner-reply task or a project task can already own the request); an owner outbox item (rejected: the owner outbox carries results of realtime goals, and the owner asked on the mail thread).

### 2026-11-30: No box skips approvals, and a self-hosted box has them on by default

Decision: on every box, an action guard that is on stays on when the box has no owner SMS. A guarded write then does not run, and the companion gets the reason. On a self-hosted box, the action guard is also on by default. The default comes from code (`isStandaloneSelfHost()` when neither `JOSHU_ACTION_GUARD_ENABLED` nor `policy.json` sets `enabled`), so the owner can still switch approvals off in the Safety app. A managed box keeps getting `enabled` from provisioning.

Before, the action guard was off by default and nothing turned it on for a self-hosted box. When it was on without owner SMS, `isActionGuardEnabled` was false, so `awaitOwnerApproval` returned `skipped` and the write went ahead with no notice, on any box. The path that refuses a write already existed: `notifyOwnerForApproval` throws when SMS is not set up, and each caller fails closed on `unavailable`. The change only removes the early check that skipped that path. The first version of the change kept the skip on a managed box, so that the fleet would not change. It was rejected, because an action guard that is on and skips the owner is the same risk on a managed box. A fleet box without a working owner SMS channel stops sending guarded actions until the channel is set up.

Alternatives:

- Set `JOSHU_ACTION_GUARD_ENABLED=true` in the self-host env template and the bootstrap script. Rejected: a box in single-container mode does not run the bootstrap script, an existing box does not get the line, and a value in the environment locks the switch in the Safety app.
- Ask for approval by email, in jChat, or with a card on the desktop. Rejected for now: approval requests stay on SMS because a YES or NO reply binds to the request by SMS, and each other route needs a new way to bind the reply. jChat drops approval events today, and a desktop card needs a new UI and reply route. `notifyOwnerForApproval` is the one place where a later change can add a second channel. Update 2026-12-06: a Hermes approval prompt is now an owner prompt with a card in jChat and a reply by number in Slack and Telegram ([Owner prompts](technical-reference/owner-prompts.md)). An approval request of the action guard still goes by SMS only.
- Hold the write until the owner sets up SMS. Rejected: the tool call would block for up to 30 minutes with no way for the owner to answer, and the companion would not know why.
- Email the owner a notice each time the action guard refuses a write. Rejected: the companion already gets the reason and tells the owner, and a notice for each refused write needs a rate limit.

### 2026-11-30: The send route returns the reason of an unavailable approval as `hint`

Decision: when the action guard returns `unavailable` for a send of the companion, the 503 answer has the reason in `hint` next to `error`. The connectors MCP server already joins `error` and `hint` into the error text of the tool, so the companion sees why the email did not go out and can tell the owner. Before, the tool showed only the error code. The Composio MCP guard joins `error` and `message` of the approval route in the same way, so a Composio write that does not run carries the reason too. The alternative, to make the connectors MCP server read `message` too, was rejected because `hint` already works for other mail errors.

### 2026-11-30: The Composio MCP guard is required for health only with a Composio key

Decision: `isComposioMcpGuardRequired` is true only when `COMPOSIO_API_KEY` is set. The Composio MCP guard is a proxy in front of Composio, so it has no work without a Composio key, and the start script starts it only with a Composio key or with `JOSHU_ACTION_GUARD_ENABLED` true. A self-hosted box without Composio now has the action guard on by default, and the old rule would have reported that box as unhealthy because of a proxy that does not run. Every managed box has a Composio key, so the rule does not change there. Starting the proxy on every self-hosted box was rejected, because the proxy would have no work.

### 2026-12-16: One owner-OK question for one matter, claimed before the send

Decision: the send route claims an owner-OK question for the mail track of the thread right before it sends the email. Before, the rule was one question for each thread, and the send route wrote the question to the outsider send record after the email left. In one case an outsider sent one request on two threads and then replied, three workers ran at the same time, and the owner got three questions in 17 seconds. Two of the emails were on the same thread: the second worker passed the check while the first email was still on its way. The workers had already put all three emails on one mail track, so the track tells what one matter is.

- The matter is the mail track and not the project, because a project can hold many matters that have nothing to do with each other. A match by subject and sender was rejected, because subjects repeat and the outsider chooses them. A worker that looks for an earlier question before it sends was rejected, because each worker in the case did look and found no email yet.
- The claim lives in memory, because one Joshu API process sends all mail of the companion. A claim on disk was rejected: after a crash between the claim and the send, the owner would never get the question.
- A question on another thread of the matter counts only until the owner answers it, and for at most 24 hours. A track can live for months, so one question for the life of a track was rejected: the companion would file a later request with no word to the owner.
- The answer of the owner does not authorize the other threads of the track. A model decides which emails belong to a track, so an outsider whose email lands on the track would get the authorization without the owner.

### 2026-11-23: The send route checks the owner-OK question when the companion sends it

Decision: the worker marks the owner-OK question with `ownerOkQuestion: true`, and the send route reads the authorization of the thread again at send time. The send route refuses the owner-OK question when the thread is authorized by then, or when the owner was already asked on the thread. Joshu writes the ingress card when the mail sync finds the email, and a worker can run later. In one case the owner asked the companion in web chat to answer the outsider, the companion answered, and 21 seconds later the worker of the old card asked the owner for an OK that the owner had already given. The flag is needed because the send route can't tell an owner-OK question from a note to the owner, and a note to the owner on an authorized thread must still go out.

Alternatives: rewrite the ingress card after a send to the outsider (rejected: a worker that already started reads the old text); a tool that the worker calls to read the authorization before it sends (rejected: one more tool call, and the worker can still send after the check); refuse each email to the owner on a thread that was not authorized at ingest and is authorized now (rejected: it also blocks notes to the owner).

### 2026-11-14: An outsider alone does not let the companion act

Decision: being a recipient of an email no longer authorizes the companion. The owner must have sent the email or written in the thread, or the outsider send record must prove an earlier send of the companion to an outsider. Before, the companion as a recipient was enough. An outsider who copied the companion got free times of the owner with no owner input, and a test with phishing emails was refused only by the judgment of the model. The rule does not depend on the action guard, because the action guard asks before every external email and most owners leave it off.

Alternatives: a contact allowlist (rejected: it blocks a new person who answers an email that the companion sent for the owner, and the box has no reliable contact list); turning the action guard on for every box (rejected: one text for every external email).

### 2026-11-14: The owner gives the OK by replying on the thread

Decision: the companion asks the owner with one email on the same thread, to the owner only, and the reply of the owner on that thread authorizes it. Code can trust the reply because it comes from an owner address in the headers of the mail. Alternatives: a text message or a chat answer (rejected for now: the Joshu API cannot tell a tool call of the chat session of the owner from a tool call of a worker, so a worker that read the email of the outsider could grant the OK itself); a proactive nudge of a blocked Kanban task (rejected: at most one nudge a day, and the answer comes back in a chat session).

### 2026-11-14: Authorization reads mail headers, not the text of the thread

Decision: "the owner wrote in the thread" comes from `thread_messages[].from` in the front matter of the mail mirror, which Joshu writes from the mail headers. Owner delegation in an earlier message counts only when `thread_messages` holds a message from that owner address. The body of a mail mirror is text, and an outsider can type a line that looks like the heading of an owner message into an email.

### 2026-11-14: A record of sends, not the thread, proves an earlier send to an outsider

Decision: the send route writes the outsider send record, and authorization reads it. Before, any earlier message of the companion in the thread counted, also a message to the owner only, so the owner-OK question would have authorized its own thread. Alternatives: read the recipients of each earlier message from Nylas at check time (rejected: one API call for each message on each send, and it fails when Nylas is slow); a flag in the mail mirror (rejected: the next sync rewrites the mail mirror).

### 2026-10-20: The Composio MCP guard checks each inner tool call

Decision: the Composio MCP guard turns a `COMPOSIO_MULTI_EXECUTE_TOOL` call into its list of inner tool calls, also nested ones, and it applies the hard blocks and the action guard to each inner tool call. The strictest result wins, and a call with no list of inner tool calls is refused, because the Composio MCP guard cannot tell what the call does. Before, the guard checked only the outer name, and the action guard treated each name that starts with `COMPOSIO_` as a read, so no app tool got a hard block or an owner approval. Langfuse showed calendar events that workers made this way with no owner approval.

Alternatives: block `COMPOSIO_MULTI_EXECUTE_TOOL` (then workers cannot read mail or calendars through Composio), or preload the app tools in the Composio session (Composio still offers `COMPOSIO_MULTI_EXECUTE_TOOL`, so the gap stays).

### 2026-10-30: The companion can create Gmail drafts but can't change or send them

Decision: the Gmail hard block refuses each Composio Gmail tool whose name has `SEND`, `REPLY`, or `FORWARD`, and each Gmail tool that updates a draft. Before, it also refused each Gmail tool whose name has `DRAFT`. A draft stays in the owner's mailbox until a person sends it, so a draft create can't deliver mail, and owners ask the companion for drafts that they review and send themselves. Composio `GMAIL_UPDATE_DRAFT` sent three drafts to their recipients on a box, so a draft update counts as a send. `GMAIL_SEND_DRAFT` matches `SEND`, and `GMAIL_DELETE_DRAFT` matches the delete pattern. To change a draft, the companion makes a new draft, and a person removes the old one.

The action guard doesn't change. Its name heuristic treats `GMAIL_CREATE_EMAIL_DRAFT` as a write (`_CREATE_`), so a box with the action guard on in mode `external_writes` asks the owner before each draft.

Alternatives: an allow list for `GMAIL_CREATE_EMAIL_DRAFT` (the policy has no allow list, and the draft read tools would need entries too), or every draft tool except `GMAIL_SEND_DRAFT` (a draft update can deliver mail).

### 2026-10-20: One denial stops a whole multi execute call

Decision: when the owner denies one inner tool call, or the approval times out, no inner tool call runs, and the worker gets one success-shaped stub result for each inner tool call. Running only the approved inner tool calls would give the worker a mix of real results and stubs, and the worker could not tell which result is real.

### 2026-10-20: The Composio workbench runs on a read session

Decision: the main Composio session of a box has the Composio workbench off, and a second Composio session of the same user, the read session, has it on. The read session has only the tools that Composio marks with `readOnlyHint`, proxy execution off, and connection management off. A new main session starts with the workbench off, and the Joshu API turns it off one time on a saved main session, in the same session update that sends changed auth configs (`workbenchOff` in `.joshu/composio-session.json`). The store keeps the read session under `readSession`.

Code in the Composio workbench can call Composio tools, and the Composio MCP guard cannot see those calls. A test on 2026-10-20 with a Composio user that had no connected accounts showed that the read session holds:

1. Workbench code reaches Composio only through its own session. Composio applied the tag filter to each call, so `GMAIL_SEND_EMAIL`, `GMAIL_DELETE_MESSAGE`, `SLACK_SEND_MESSAGE`, and `GOOGLECALENDAR_CREATE_EVENT` were refused, and `GMAIL_FETCH_EMAILS` passed the filter.
2. The workbench holds no Composio API key. Composio answered 401 for each other endpoint (the execute endpoint of another session, `POST /api/v3/tools/execute`, a new session, a session update, proxy execute, and the meta tools).

The test also found a trap. A per-toolkit `enable` or `disable` list replaces the tag filter for that toolkit, so the read session config must never have one. A few tools have `readOnlyHint` by mistake (for example `SLACK_SET_USER_ACTIVE`). The workbench can reach any internet host, so workbench code could send data that it read elsewhere. Workers on the box can already do that with the terminal.

Alternatives: the workbench off (live Gmail search then had to ask for small results, and the workbench is useful for large results), a hard block only (Composio could still save a large result to a workbench that the worker cannot read), or an owner approval for each workbench call (the owner cannot judge code, and the requests would be frequent).

### 2026-10-20: Hermes always calls Composio through the Composio MCP guard

Decision: the Hermes configuration points at the Composio MCP guard whenever Composio is on. Before, it pointed at Composio cloud when the action guard was off, and so no tier 1 hard block ran for Composio on those boxes. The Joshu API checks the action guard again for each approval request, so the routing does not depend on the action guard. Each box with `COMPOSIO_API_KEY` already runs the Composio MCP guard.

Alternative: list the hard-blocked tools in the Composio session config, so that Composio refuses them on its side. The hard blocks include name patterns (each tool name with `DELETE` or `TRASH`), and a session config needs exact tool names, so the list would miss new tools.

### 2026-10-20: The Composio MCP guard reads its policies again after 30 seconds

Decision: the Composio MCP guard keeps each policy for at most 30 seconds. Before, it kept the first policy until its connection to Composio failed. Once every box routes through the Composio MCP guard, a box can start with the action guard off, and the owner can turn it on later. A read on each call would add two local HTTP requests to each Composio call, and a reset call from the Safety app would tie the Safety app to the Composio MCP guard.

### 2026-10-21: Hermes approval prompts have no permanent approval

Decision: on a box, Hermes approval prompts offer once, session, and deny. An answer "always" counts as session, Hermes writes no permanent approval, and Hermes ignores the entries that `command_allowlist` already has. On one box, one tap of the owner on Always added `execute_code` and two script patterns to `command_allowlist`, and the companion then ran 42 `execute_code` calls and 54 terminal calls in 13 minutes with no question while it changed its own runtime files. The owner cannot judge a script, and Hermes asks only about dangerous patterns, so no pattern class is safe for a permanent approval by the owner.

Alternatives: Always with an expiry (Hermes would need a time for each entry, and the owner would need a page to see and revoke entries, and the owner still could not judge the entry), or Always only for safe classes (no class that Hermes asks about is safe). Joshu ignores the old entries instead of deleting them, so the fix needs no write to `config.yaml` on the boxes. The patch hides the button in `_await_gateway_decision`, the one function that hands an approval to each gateway platform and to jChat, and it also turns `approve_permanent` into nothing, so an older client cannot add an entry. At Hermes v0.23.5 the patch changes other functions of `tools/approval.py` for the same rule (see section "Runtime files and Hermes approval prompts").

### 2026-10-21: The terminal secrets guard protects the runtime files

Decision: the terminal secrets guard refuses a write to a runtime file from the terminal and from an `execute_code` script, and HERMES.md tells the companion to report a box problem instead of a repair. Before, the guard blocked only writes to `config.yaml`. When the owner asked the companion to fix voice notes, which the box does not support, the companion downgraded a package in the Hermes venv, edited `config.user.yaml`, told the owner that voice notes were fixed, and saved memory entries that tell it to change the Hermes configuration with an `execute_code` string replace.

The checks look at the text of the command, as the other rules of the terminal secrets guard do. The rule for file write programs looks at the start of each simple command, because workers run the Hermes program by its full path many times each day, also piped into `tee`. A script that builds a path from parts gets past the checks. The checks stop the direct attempts, and HERMES.md tells the companion not to look for a way around a refusal.

Alternatives: a separate Linux user for the companion with no write access to the runtime files (the right long-term fix, but a change of the whole box), or a second Hermes patch (two lists of paths and two switches for one rule).

### 2026-11-26: The terminal guards and the browser guards are Hermes hooks

Decision: the terminal secrets guard, the terminal mail guard, and the browser guards are hooks of the Hermes plugin `joshu-runtime-guard`, not patches of the Hermes source. The terminal guards are a `pre_tool_call` hook on `terminal` and `execute_code`. The browser guards are a `pre_tool_call` hook on `browser_exec`, `browser_cdp`, and `browser_dialog`, and a `transform_tool_result` hook that replaces the bot check advice of Hermes. The rules of the terminal guards did not change. The permanent approval block stays a Hermes patch, because Hermes has no hook where Joshu can change the choices of an approval prompt.

Hermes v0.23 moved the code that the old patches changed: `tools/browser_tool.py` is a short stub, and the `browser_*` tools are one tool, `browser_exec`. A patch must be rewritten each time Hermes moves its target. A hook is a public interface of Hermes, and Hermes changes it less often than the code inside a tool. The alternative was to rewrite the patches against v0.23. It was rejected, because each later Hermes update would need the same rewrite. The browser guards change in two ways. A `browser_exec` call is a Python script, so the browser write gate counts each call as a write (see section "Browser write gate"), and the browser handoff lock refuses every browser tool call, also a call that only reads a page.

### 2026-12-13: The command reviewer decides about flagged commands, and the owner decides about results

Decision: every box uses the command reviewer (`approvals.mode: smart`) with the reviewer policy of Joshu, a refusal of the command reviewer is final, and the owner gets a question only about a result that the owner can judge. Before, the Hermes config sync left `approvals.mode` as it was, and four boxes had the old mode `manual`, which asks the owner about each flagged script. On one of them, 14 of 15 requests were about scripts, most of them routine reads of a spreadsheet, and the card showed the code. On another box, 11 of 18 requests expired with no answer. An owner who gets such requests learns to tap yes, and then the request protects nothing.

The reviewer policy is needed, not only the mode. Without it, the command reviewer approved the deletion of a folder of the owner in 3 of 3 tries.

Alternatives: mode `off` (no check of a deletion or an upload), a settings page with levels (the owner would have to understand the levels, and the safe level is the right one for everybody), a list of allowed patterns (the pattern "script execution" says nothing about what the script does), and a question to the owner also after a refusal, as upstream Hermes does (the owner cannot judge a command that prints keys).

---

## Out of scope (v1)

- Egress allowlist for `execute_code` / arbitrary `curl`
- Stripping extra **HTTP** MCP servers the owner added (stdio is stripped)
- Stripping API keys from shell environment
- Full owner ↔ agent chat demux on approval SMS (chat and approvals share one inbound webhook; Y/N is handled first)
- Composio-hosted `beforeExecute` modifiers (Joshu-owned only)
- Slack Events API / thread replies for approvals (SMS only for HITL)
- Slack Block Kit interactive **buttons** for approvals
- Browser `evaluate` / `submit` Hermes hooks (click/type/press only)
