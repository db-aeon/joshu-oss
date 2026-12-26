# Telephone (ArozOS desktop app)

**Telephone** shows the phone number assigned to the box, lets the owner save **their mobile** (SMS approvals + voice greeting), and view/change the spoken **think passphrase** used on inbound PSTN calls.

Related: [`vps-sandbox/twilio-self-host.md`](vps-sandbox/twilio-self-host.md) (buy number + wire Twilio) · [`vps-sandbox/voice-realtime.md`](vps-sandbox/voice-realtime.md) · [`vps-sandbox/voice-think-speak.md`](vps-sandbox/voice-think-speak.md). SMS / A2P: see [twilio-self-host.md](vps-sandbox/twilio-self-host.md).

---

## Stack

| Layer | Path |
|-------|------|
| Desktop UI | `apps/telephone/` → `dist/telephone/` → `arozos/subservice/telephone/app/` |
| ArozOS subservice | `arozos/subservice/telephone/` |
| REST API | `src/telephoneSettings/` → `/joshu/api/telephone` |
| Owner override | `.joshu/telephone/settings.json` (under the Aroz user on the shared `joshu_arozos` volume) |
| Provision env | `TWILIO_PHONE_NUMBER`, `TWILIO_THINK_PASSWORD` in `/etc/joshu/instance.env` |
| Runtime readers | Joshu (`telephoneSettings/resolve.ts`) + voice-realtime (`thinkPassword.ts`) |

**Display name:** **Telephone**. Icon: `img/joshu/telephone.png` — GNOME `call-start` handset (CC BY-SA 3.0 US); Tango has no phone glyph, so this icon is **not** produced by `build-arozos-desktop-file-icons.sh`. See [`THIRD_PARTY.md`](THIRD_PARTY.md#design-assets).

---

## Behavior

### Phone number

From `TWILIO_PHONE_NUMBER` (set in `instance.env` after you buy a Twilio number — see [`twilio-self-host.md`](vps-sandbox/twilio-self-host.md)) or an optional override in `settings.json`. Displayed as a formatted number; copy uses E.164. Managed fleet boxes get this at provision.

**SMS:** the same number can send/receive SMS when A2P 10DLC is registered on the owning Twilio account ([Twilio A2P quickstart](https://www.twilio.com/docs/messaging/compliance/a2p-10dlc/quickstart)). Owner chat replies are GSM-folded and capped at 640 characters (Twilio **30019** on longer UCS-2 essays). Short **Y** / **N** / **ok** is action-guard approval; “Ok on …” in a sentence is chat. Managed fleet: private per-box runbook managed fleet A2P runbook (not in OSS). OSS self-host: [`twilio-self-host.md`](vps-sandbox/twilio-self-host.md) (SMS gateway env + SmsUrl).

### Owner mobile

Your cell — not the box number. Used as the inbound SMS allowlist and for the owner vs guest voice greeting.

Precedence: settings file `ownerCaller` → `TWILIO_OWNER_CALLER` in `instance.env` → process env. Saving in Telephone takes effect immediately (no stack recreate). Welcome **Schedule & email** writes the same field on complete.

Existing boxes that never had `TWILIO_OWNER_CALLER`: open **Telephone** and save a mobile. Action-guard SMS stays off until this is set *and* Twilio SMS is wired.

### How Joshu reaches you

The channel order: the channels (`sms`, `email`, `call`, `slack`, `telegram`) that Joshu tries, in that order, when it has a result or a question of a task that has no named channel and no direct channel of the owner to go back to. The app shows it as a numbered list with Up, Down, and Remove buttons, an add-back button for each removed channel, and a "Not set up" mark. Saved as `ownerChannelOrder` in the same `settings.json`; without the field the order is `sms`, `email`, `slack`, `telegram`, with `email` first when the channel choice is `email`. The owner also changes it by asking the companion ("email me first, then text"), which calls connectors MCP tool `owner_channel_order_set`.

The channel choice: whether Joshu texts or emails the owner when Joshu starts a message (reminders, nudges, results, and links during a call). It is the first of `sms` and `email` in the channel order, and a save of the choice moves that channel to the front of a saved order. Saved as `ownerChannelChoice` (`sms` or `email`) in the same `settings.json`; without the field the box texts. The owner sets it here, in Welcome **Schedule & email** (shown when a mobile is given), or by asking the companion ("stop texting me"), which calls connectors MCP tool `owner_channel_set`. Email needs the companion mailbox and a work email; SMS needs the owner mobile. Approval requests and replies to the owner's own texts stay on SMS for both choices. Details: [theory of operation, "Channel choice"](technical-reference/owner-projects.md#channel-choice).

**Save from a phone call.** On a box without an owner mobile, when the owner calls the box and unlocks the call with the passphrase or the PIN, the voice agent offers one time to save the number of the call as the owner mobile. On a clear yes, the box saves the caller ID as `ownerCaller` and closes the owner-mobile setup card. A blocked or hidden caller ID gets no offer. The save never replaces an owner mobile, sends no SMS, and does not turn on **Skip the passphrase from my phone**. Code: [`ownerMobileOffer.ts`](../packages/voice-realtime/src/ownerMobileOffer.ts).

### Think passphrase

Every call — inbound or a Joshu callback — asks for this phrase (or the keypad PIN) before the assistant joins; there is no ungated mode. **Three incorrect attempts hang up** the call (silence and fillers do not count). Full call UX: [voice-realtime.md — Call gate](vps-sandbox/voice-realtime.md#call-gate-passphrase--pin).

Owner can change it in the app:

- **Show / Hide** reveals the currently configured passphrase (from settings file or env). Show asks `POST /joshu/api/telephone/passphrase` for the passphrase, and the app forgets the passphrase on Hide, on a reload, and after a save. The status that `GET` returns never holds the passphrase.
- **New passphrase** is always empty on load and after save — never prefilled with the live secret. **Save passphrase** stays disabled until the field is non-empty.
- On save, the override is written to `.joshu/telephone/settings.json` and read by Joshu + voice-realtime on the **next inbound call** (no stack recreate required for the override path).

Precedence for phone number, owner mobile, and passphrase: settings file → `instance.env` → process env.

### Choosing a phrase the phone can hear

Matching is fuzzy **and phonetic** (`quartz` heard as `Courts` still unlocks). It cannot rescue a phrase the transcriber never gets close to. Short words get absorbed into their neighbours over a phone line: one box configured with `swift olive` had it transcribed as `Swallowed all of` and `Swift Home`, so the call never unlocked. Prefer **two clear, distinct, multi-syllable words** (`harbor lantern`, `copper canyon`). The gate primes Twilio's recognizer with the passphrase words. If unlock keeps failing, `gate wrong entry … heardPreview` in the `voice-realtime` logs shows what was actually heard — or set a keypad PIN.

If no passphrase is configured anywhere, PSTN stays disabled (routes not registered; media streams rejected).

### Keypad PIN and verified caller ID (call gate)

Both are checked by the call gate before any model joins the call ([voice-realtime.md — Call gate](vps-sandbox/voice-realtime.md#call-gate-passphrase--pin)).

- **Keypad PIN** — 4–8 digits (6 recommended); repeated or sequential PINs are refused. Stored only as a salted scrypt hash (`pinHash`, `pinLength`); the API never returns it. Callers can key it in instead of saying the passphrase. Ten wrong PINs across calls within an hour disable the keypad for that hour.
- **Skip the passphrase from my phone** (`trustVerifiedCallerId`, default off) — a call from the owner mobile whose caller ID the carrier fully verified (STIR/SHAKEN "A") is let straight in. Anyone holding the owner's unlocked phone gets in too. Joshu's own callbacks always ask.

---

## API

| Method | Path | Notes |
|--------|------|-------|
| `GET` | `/joshu/api/telephone` | Desktop session. Status: box number, owner mobile, configured flags (`thinkPasswordConfigured`, `pinConfigured`), sources. Never the passphrase |
| `POST` | `/joshu/api/telephone/passphrase` | Session of the signed-in owner, also on localhost. Returns `{ thinkPassword }` for button Show, with `Cache-Control: no-store` |
| `PUT` | `/joshu/api/telephone` | Session of the signed-in owner, also on localhost. Returns the status without the passphrase. Body: `{ thinkPassword?: string, phoneNumber?: string, ownerCaller?: string, pin?: string, trustVerifiedCallerId?: boolean, ownerChannelChoice?: "sms" \| "email", ownerChannelOrder?: string[] }` — empty `ownerCaller` clears the settings-file override; empty `pin` removes the PIN; `ownerChannelChoice` is checked as for `owner_channel_set`; `ownerChannelOrder` is checked as for `owner_channel_order_set`, before anything is written |
| `GET` / `PUT` | `/api/owner-channel` | Localhost only (the connectors MCP tools `owner_channel_get` and `owner_channel_set`); Caddy gets 403. `PUT` body: `{ ownerChannelChoice: "sms" \| "email" }`; 400 when the box has no owner mobile (sms) or cannot email the owner (email) |
| `GET` / `PUT` | `/api/owner-channel/order` | Localhost only (the connectors MCP tools `owner_channel_order_get` and `owner_channel_order_set`); Caddy gets 403. `PUT` body: `{ order: ["email", "sms", ...] }`; 400 for an unknown channel or an empty list; repeats are dropped. Both return the order, the channel choice, and `channelSetup` (whether each channel is set up) |
| `POST` | `/joshu/api/telephone/owner-mobile/from-call` | Voice service only (loopback and service key). Body: `{ callSid, caller }`. Saves `caller` as `ownerCaller` when the box has no owner mobile: 200 `saved`, 409 `already_set`, 400 `invalid` (not a mobile, or the box number). |

A request without a desktop session (the ArozOS login of the owner) gets `401 desktop_session_required`. A direct localhost request passes for `GET` only. `PUT` and the passphrase route answer it with `403 owner_session_required` when it has no session of the signed-in owner, because a shell command of the companion is a direct localhost request. Gates: [box-api-edge-security.md](vps-sandbox/box-api-edge-security.md).

---

## Dev

```bash
npm run dev:telephone      # Vite :3012
npm run build:telephone
```

Without ArozOS on the same computer, start the Joshu API with `JOSHU_OFFICE_TRUST_LOCALHOST=1`. Otherwise a save in the Telephone app gets 403, because no owner is signed in.

A change reaches a live box with a release. After the update, hard-refresh the ArozOS desktop and open **Telephone**.
