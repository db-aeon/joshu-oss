# Nylas agent mailbox

Joshu can provision a **dedicated agent email address** via [Nylas Agent Accounts](https://developer.nylas.com/docs/v3/getting-started/agent-own-email/) — no Google Workspace OAuth. The grant is stored per sandbox user under `.joshu/nylas/`.

## Operator setup

1. [Nylas Dashboard](https://dashboard.nylas.com/) — create app, copy **API key** (region must match `NYLAS_API_URI`).
2. Register and verify a domain ([provisioning](https://developer.nylas.com/docs/v3/agent-accounts/provisioning/)).
3. Set credentials:

| Environment | Where | Keys |
|-------------|--------|------|
| Local / OSS self-host | Repo root `.env` or box `instance.env` | `NYLAS_API_KEY`, optional `NYLAS_API_URI` (**direct** mode — default when key is set) |
| Managed Joshu fleet | Control plane only | Boxes do **not** store `NYLAS_API_KEY`; operators configure fleet proxy separately |

**Self-host / OSS:** keep `NYLAS_API_KEY` on the box (`/etc/joshu/instance.env` or Welcome). Bring your own Nylas API key — no proxy or relay URL is required.

```dotenv
NYLAS_API_KEY=nyk_v0_...
NYLAS_API_URI=https://api.us.nylas.com   # or https://api.eu.nylas.com
```

The operator laptop `.env` alone does **not** configure a remote VPS. For direct mode, set `NYLAS_API_KEY` in the box env file (`/etc/joshu/instance.env` or compose env) and recreate the stack.

### Create the `nylas` connector (one-time per app)

```bash
curl -s "${NYLAS_API_URI}/v3/connectors/nylas" \
  -H "Authorization: Bearer ${NYLAS_API_KEY}"
```

If you get `connector.not_found`:

```bash
curl -s -X POST "${NYLAS_API_URI}/v3/connectors" \
  -H "Authorization: Bearer ${NYLAS_API_KEY}" \
  -H "Content-Type: application/json" \
  -d '{"provider":"nylas"}'
```

## jMail (desktop email client)

After `npm run dev:arozos` (rebuilds jMail on template refresh):

1. Open **jMail** on the ArozOS desktop
2. **Setup** (first run): **Create Agent Account** — e.g. `agent@yourdomain.com` (must match a verified Nylas domain)
3. **Inbox** — list, search, and read messages; opening a message marks it read
4. **Compose** / **Reply** — outbound mail from the agent address
5. **Setup** also has test send and agent profile (owner name, notify email, timezone → `.joshu/nylas/profile.json`)

Grant file: `${AROZ_DATA}/files/users/<user>/.joshu/nylas/agent.json` (`grantId`, `email`).

## Joshu API

Each route under `/joshu/api/nylas` needs the desktop session of the owner or a direct localhost request; other requests get `401`. The one exception is `POST /joshu/api/nylas/agent/import`, which the control plane calls over HTTPS and which never replaces a saved grant ([box API edge security](vps-sandbox/box-api-edge-security.md#connectors-nylas-and-onboarding-routes)).

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/joshu/api/nylas/status` | Configured + agent provisioned + profile |
| POST | `/joshu/api/nylas/agent` | `{ "email": "agent@…" }` create Agent Account |
| POST | `/joshu/api/nylas/agent/import` | `{ "grantId", "email" }` save the companion grant that the control plane made. `409` `grant_already_set` when the box has a different grant |
| GET | `/joshu/api/nylas/messages` | List/search (`q`, `unread`, `limit`) |
| GET | `/joshu/api/nylas/messages/:id` | Full message (body, headers) |
| PATCH | `/joshu/api/nylas/messages/:id` | Update (`unread`, `starred`) |
| POST | `/joshu/api/nylas/messages/send` | Outbound mail (plain / light-markdown `body` → HTML with linkified URLs; API appends HTML signature). Optional `replyToMessageId`, `addRecipients`, `sourcePath` / `source_path`, `cc`, `bcc`, **`attachments`** (Desktop-relative paths — see [Outbound attachments](#outbound-attachments)). **Agent sends:** a reply to an outsider on a thread where the owner has not agreed gets `403 mail_send_not_authorized` (reason `outsider_needs_owner_ok`, see [Mail from an outsider](agent-safety.md#mail-from-an-outsider)); mail to the owner only is always allowed, except an owner-OK question (`ownerOkQuestion: true`) on a thread that is already authorized, or on a matter that already has an owner-OK question, which gets `409 owner_ok_not_needed`; auto-CC owner `primaryWorkEmail` on external recipients; action guard SMS warns when owner was not on prior thread messages — see [Owner visibility](#owner-visibility-on-external-mail). Action-guard approval lists attachment filenames. **jMail** owner compose bypasses auto-CC and action guard (attachments not in jMail UI yet — Hermes/MCP only). |
| POST | `/joshu/api/nylas/test-send` | `{ "to": "you@…" }` smoke test |
| GET | `/joshu/api/nylas/profile` | Read agent profile |
| POST | `/joshu/api/nylas/profile` | Update agent profile (incl. EA dials: `spendingThreshold`, `urgentChannel`, `workingHoursStart`, `workingHoursEnd`) |
| GET | `/joshu/api/nylas/events` | List events — **`date` + `timezone`** (preferred) or unix `start`/`end`, optional `calendar_id`, `limit` |
| GET | `/joshu/api/nylas/events/:id` | Event detail (`calendar_id` query, default `primary`) |
| POST | `/joshu/api/nylas/events` | Create event — **`date`, `startLocal`, `endLocal`, `timezone`** or `startTime`/`endTime` epochs |
| PATCH | `/joshu/api/nylas/events/:id` | Update event (same slot fields as create) |
| DELETE | `/joshu/api/nylas/events/:id` | Delete/cancel event |

**Local slots:** pass wall-clock times; Joshu converts to unix epochs server-side ([`src/nylas/localSlot.ts`](../src/nylas/localSlot.ts), `@js-temporal/polyfill`). Example create body:

```json
{
  "title": "Lunch",
  "date": "2026-06-10",
  "startLocal": "12:00",
  "endLocal": "13:00",
  "timezone": "America/Los_Angeles",
  "participants": [{ "email": "owner@example.com" }]
}
```

**Multi-recipient send:** `to` accepts a string or array; use **`cc`** / **`bcc`** for additional guests — do not put `"a@x.com, b@y.com"` in a single `to` string ([`src/nylas/recipients.ts`](../src/nylas/recipients.ts)).

**Thread replies:** when `replyToMessageId` is set, `subject` must match the parent message (only `Re:` / `Fwd:` prefix differences allowed). Decorating the subject (availability, names, task titles) returns **`400` `reply_subject_mismatch`** with `expectedSubject` + `hint` — the API does **not** mutate the subject ([`src/nylas/replySubject.ts`](../src/nylas/replySubject.ts)). Gmail/Google fork conversations when the subject changes even if reply headers are set. Retry with the exact parent subject from the thread mirror.

**Reply recipients and quote:** on a reply (`replyToMessageId` set, not a jMail send of the owner), each To, CC, and BCC address must be in the From, To, or CC of the parent message, be an address of the owner, or be in `addRecipients` (a person the owner asked to add; Joshu puts that person in CC when not placed, and the action guard question names the person as new on the thread). Any other address returns **`400` `reply_recipient_not_on_thread`** with `recipients` (refused), `allowed` (reply-all of the parent message), and `hint`. A person in BCC of the parent message is never on its headers, so an address taken from quoted text is refused. Joshu then appends the parent message as a Gmail-style quote under the signature (date and time in the owner time zone from the agent profile), so Gmail folds it under "show trimmed content". Code: [`src/nylas/replyAll.ts`](../src/nylas/replyAll.ts).

### Outbound attachments

Hermes **`nylas_send_message`** (and this REST route) accept optional **`attachments`**: an array of Desktop-relative path strings or `{ "path", "filename?", "contentType?" }` objects. Paths resolve under **`JOSHU_DESKTOP_ROOT`** (ArozOS Desktop sandbox — same tree as Hermes `write_file` / owner-reply deliverables). Example:

```json
{
  "to": "owner@example.com",
  "subject": "Re: Deck request",
  "body": "Attached — 4-slide brief as requested.",
  "replyToMessageId": "…",
  "sourcePath": "connectors/mail/nylas/…/threads/….md",
  "attachments": ["Projects/demo/deck.pptx"]
}
```

Limits (env-overridable): **`JOSHU_NYLAS_MAX_ATTACHMENTS`** (default 5), **`JOSHU_NYLAS_MAX_ATTACHMENT_BYTES`** (default 25 MiB per file). Action-guard approval SMS/Slack includes attachment filenames. Relay mode (fleet boxes without `NYLAS_API_KEY`) base64-encodes files through the control-plane Nylas proxy. The proxy is a Vercel function, and Vercel refuses a request body over 4.5 MB, so in relay mode one email can carry at most 3 MB of attachments in all (`RELAY_MAX_ATTACHMENT_BYTES` in `src/nylas/attachments.ts`). A larger send fails before the request, with an error that says to send a link to the file instead. **Not supported yet:** inbound attachment download for the agent Nylas mailbox (owner Gmail: [connectors.md — Mail attachments](connectors.md#mail-attachments)); jMail UI attach picker; CID inline images in body.

Implementation: [`src/nylas/attachments.ts`](../src/nylas/attachments.ts). Owner-reply skill: [`ea-owner-reply`](../integrations/hermes/skills/executive-assistant/ea-owner-reply/SKILL.md).

### Owner visibility on external mail

Agent sends (Hermes MCP, REST, `execute_code` → this route) enforce owner visibility on counterparty mail:

1. **Auto-CC** — when any recipient is external (not owner primary work email, not agent mailbox), Joshu appends owner `primaryWorkEmail` to `cc` if missing. Log: `[nylas-send] owner_cc_enforced`. Implementation: [`src/ea/ownerMailVisibility.ts`](../src/ea/ownerMailVisibility.ts).
2. **Thread scan** — when `sourcePath` is set, Joshu scans the mirror for prior owner presence and passes `ownerOnThread` / `threadContextSnippet` to action guard (approval SMS only — not sent to Nylas).
3. **Ingress flag** — mail ingress Kanban tasks include `owner_on_thread: true|false` for agents ([`ea-mail-ingress`](../integrations/hermes/skills/executive-assistant/ea-mail-ingress/SKILL.md)).

**Bypasses:** jMail owner compose (`X-Joshu-Mail-Client: jmail` + same-origin); owner-only recipient sends (action-guard `bypassOwnerOnlyRecipients`). Full policy: [`agent-safety.md` — Owner visibility](agent-safety.md#owner-visibility-on-external-mail).

Outbound sends always use the provisioned agent address as `from`. The Joshu API converts the agent `body` to email HTML ([`plainTextToSimpleEmailHtml`](../packages/email-signature/src/joshuEmailSignature.ts): paragraphs, lists, `**bold**` / `*italic*` / `` `code` ``, `[label](url)` and bare `https://` links) and **appends a branded HTML signature** (companion name, `{owner}'s Joshu`, and a signup link, which a self-hosted box leaves out) — built from instance identity at send time, inlined into the Nylas message `body`. Pass message content only (not signature markup). Configure identity via Welcome / `identity.json` — see [self-host.md](self-host.md#identity-without-control-plane).

**EA v2:** owner Gmail (Composio) and agent Nylas are **separate** polled mirrors — no forward-from-owner setup ([`ea-for-joshu.md`](hermes-integration.md)). Calendar CRUD uses the same Nylas grant as the agent mailbox.

## Connector mirror (gbrain)

Nylas threads are also mirrored to markdown for agent recall:

```text
joshu's files/connectors/mail/nylas/threads/{thread_id}.md
```

- **Sync:** `POST /joshu/api/connectors/mail/nylas/sync` or connector cron (**every 10m** when `JOSHU_CONNECTORS_CRON=true` — same tick as Gmail; see [`src/connectors/scheduler.ts`](../src/connectors/scheduler.ts)). Uses Nylas **Threads API** (`latest_message_after`, not `search_query_native`) for discovery + full `message_ids`, then hydrates bodies via `messages.list?thread_id=…` (up to 50 messages per thread).
- **Status:** `GET /joshu/api/connectors/status` → `nylas.mirror`
- **Search (app-local):** `GET /joshu/api/connectors/mail/nylas/search?q=`
- **Hermes recall:** gbrain **`query`** over indexed mirrors — see [`docs/connectors.md`](connectors.md) and [`docs/file-brain.md`](file-brain.md#connector-mail-and-calendar-gbrain)

jMail shows mirror health on the agent tab; **jChat/Hermes** should prefer gbrain + `connectors_sync_now` over live Nylas list for “find that email” tasks.

## Smoke test (curl)

```bash
curl -s http://127.0.0.1:8788/joshu/api/nylas/status | jq .

curl -s -X POST http://127.0.0.1:8788/joshu/api/nylas/agent \
  -H "Content-Type: application/json" \
  -d '{"email":"agent@yourdomain.com"}'

curl -s -X POST http://127.0.0.1:8788/joshu/api/nylas/test-send \
  -H "Content-Type: application/json" \
  -d '{"to":"you@example.com"}'

# Calendar — next 7 days (unix timestamps)
START=$(date -u +%s)
END=$(date -u -v+7d +%s 2>/dev/null || date -u -d '+7 days' +%s)
curl -s "http://127.0.0.1:8788/joshu/api/nylas/events?start=${START}&end=${END}&limit=20" | jq .

curl -s -X POST http://127.0.0.1:8788/joshu/api/nylas/events \
  -H "Content-Type: application/json" \
  -d '{
    "title": "Focus block",
    "startTime": '"${START}"',
    "endTime": '"$((START + 3600))"',
    "timezone": "America/New_York",
    "description": "Test event from Joshu API",
    "participants": [{ "email": "owner@example.com" }],
    "notifyParticipants": true
  }'
```

**EA scheduling:** events live on the **agent** calendar; always include the owner's `primaryWorkEmail` (and confirmed attendees) in `participants` so calendar invites reach real calendars. Hermes should use MCP `nylas_create_event` — see [`ea-scheduling`](../integrations/hermes/skills/executive-assistant/ea-scheduling/SKILL.md).

## Troubleshooting

| Symptom | Likely cause | Fix |
|--------|----------------|-----|
| `502` `Connector not found` | No `nylas` connector on the Nylas app | Create connector (above) |
| `502` `Domain not found` | Email domain ≠ verified Nylas domain | Use an address on a registered domain |
| `503` on status/agent | `NYLAS_API_KEY` missing on Joshu process | Set in `.env`, restart dev stack |
| `[nylas] events.list failed: Cannot read properties of null (reading 'length')` | Nylas Node SDK crash on agent calendar `events.list` (often empty grant or odd API payload) | **Non-fatal** — [`listEvents`](../src/nylas/client.ts) catches and returns `[]`; mail sync continues. Check `GET /joshu/api/connectors/status` → `nylas.sync` has no `lastError`. If persistent, rebuild PGLite is unrelated; try `GET /events` with valid `start`/`end` or recreate events via `POST /events`. |
| Many `400` / `404` on `/joshu/api/nylas/*` in `docker logs` | Hermes **`ea-scheduling`** trial-and-error (wrong path or missing required fields) | Use routes in the table above only. **404** on `/calendars`, `/events/create`, `/events/delete` means wrong URL — use `POST /events`, `DELETE /events/:id`. **400** on `POST /events` → need `title` plus **`date`/`startLocal`/`endLocal`/`timezone`** or `startTime`/`endTime`; on `messages/send` → `to`, `subject`, `body` (use **`cc`** for guests — not comma-separated `to`). Success lines (`200`) mixed in = normal agent learning, not outage. |
| `400` `reply_subject_mismatch` on `messages/send` | Agent set `replyToMessageId` but changed the subject | Retry with `expectedSubject` from the error (exact parent subject; no decorations) |
| `400` `reply_recipient_not_on_thread` on `messages/send` | A reply named an address that is not in the From, To, or CC of the parent message (often taken from quoted text, where a person may be in BCC) | Drop the addresses in `recipients`. Only when the owner asked to add a person, pass that person in `addRecipients` |
| `connectors/status` shows stale `lastSyncAt` | Cron disabled or Joshu API down | `JOSHU_CONNECTORS_CRON=true`; `GET /joshu/api/connectors/cron/jobs`; manual `POST …/connectors/mail/nylas/sync` |
| CP `[nylas-proxy] op=listThreads failed: Bad request` | Box sent `search_query_native` (Gmail `newer_than:Xd`). Agent Account grants do not support native search | CP proxy strips that param; box sync uses `latest_message_after`. Deploy both. |

**Log hygiene:** Express logs every HTTP status. For sync health, prefer **`/joshu/api/connectors/status`** over counting yellow `400`/`404` lines in `docker logs`. EA ops detail: [`ea-for-joshu.md`](hermes-integration.md#operations--logs).

## Owner mail → reply

When the **owner** emails the agent address (`{slug}@joshu.me`), Joshu mirrors the thread under `connectors/mail/nylas/threads/`, classifies a **quote-stripped** latest message, and (for actionable asks) queues `ea-mail-ingress` → ready **`ea-owner-reply`**. Short questions on reply threads that quote a long companion FYI must still route to `track` — see [`connectors.md` — LLM previews](connectors.md) and [`ea-for-joshu.md` — Mail and connectors](hermes-integration.md#phase-1--deterministic-ingest-joshu-app).
