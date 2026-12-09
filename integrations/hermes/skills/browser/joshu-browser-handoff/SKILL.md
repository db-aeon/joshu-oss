---
name: joshu-browser-handoff
description: Live browser HITL — sign in with a saved login of the owner, or hand the shared browser tab to the owner on mobile for login, payment, 2FA, or owner-only steps.
metadata:
  hermes:
    category: browser
    version: "1.14.0"
---

# Joshu browser handoff (live HITL)

Use when the **owner must take over the page that you staged in the browser** on their phone — payment, login, 2FA, irreversible confirms, or any step that is **sensitive, policy-bound, or explicitly owner-only**.

This is **sustained live HITL**: the owner gets a signed link, the live tab (Browser Use Cloud iframe on fleet boxes, CDP screencast on local Chromium), your brief, the form overlay, and time to finish. It is **not** a single-click SMS approval (see action guard below).

**Handoff tools:** `browser_handoff_request`, `browser_handoff_status`, `browser_handoff_complete`, `browser_handoff_cancel` (plugin `joshu-browser-handoff`).

**Only the owner ends a handoff.** The owner taps **I'm done** on the handoff page, or writes to you (SMS, jChat, voice, Slack, Telegram) that they are done. Then call **`browser_handoff_complete`**. Never call it in the turn in which you made the handoff, or before the owner answered: Joshu refuses it with `owner_not_confirmed`.

---

## Browser backend (read this first)

A Joshu box has **one** shared browser, which the owner sees in jWeb. The backend is chosen at stack start (Safety Settings or `JOSHU_CLOUD_BROWSER` in `instance.env`). **Never mix backends in one task.**

On **Browser Use Cloud**, Joshu gives each Kanban worker and each run of a cron job its own browser, and a conversation with the owner uses the shared browser. Your browser has the logins of the owner, because each browser of the box uses the same browser profile. Joshu picks the browser for each `browser_exec` call, so you do not choose one.

| Backend | How you drive the page | Live view on handoff link | Do **not** |
|---------|------------------------|---------------------------|------------|
| **Browser Use Cloud** (fleet default) | Hermes **`browser_exec`** (Python with the browser helpers: `new_tab`, `goto_url`, `page_info`, `fill_input`, `click_at_xy`, …) | Browser Use iframe (`/api/browser/live-frame`) | Start a browser yourself, call a browser address with curl, or look for **`browser_task`** (a box on Browser Use Cloud does not have it). On **`browser_busy`** or **`browser_unavailable`**, follow the cloud fleet rule below |
| **Local Chromium** (OSS default) | **`browser_task`** (plugin `joshu-browser-agent`) on the shared CDP tab | CDP screencast | Curl the browser supervisor or CDP directly to drive the page |

**Cloud fleet rule:** stage pages with **`browser_exec`** only (`goto_url(url)` and `wait_for_load()`), then **`browser_handoff_request`**. The handoff link shows the owner the browser that you staged the page in. The first `browser_exec` call of a task can take up to a minute, because Joshu starts your browser. If you get **`browser_busy`**, each browser for workers is in use: wait 2 minutes and call the tool again, and after 3 failed tries block the task with the reason `system: browser busy`. If you get **`browser_unavailable`**, Joshu could not start your browser: call the tool one more time, and if it fails again, block the task with the reason `system: browser unavailable`. If you get `no_active_browser_tab`, open the handoff URL again with **`browser_exec`** — do **not** fall back to `browser_task` or to localhost browser REST.

**Local rule:** call **`browser_task`** for autonomous browsing. Stop before payment, CAPTCHA, or secrets, then **`browser_handoff_request`**. While handoff is `pending`, `browser_task` is refused.

**Browser down = system problem.** Joshu wakes the shared browser automatically on every `browser_exec` call. If a browser tool still fails with **`browser_unavailable`** or a CDP / WebSocket error (e.g. `502 Bad Gateway`): retry that tool **once**, then **`kanban_block("system: browser unavailable")`** and stop. **Never** investigate the box — no `ps` / `ss` / port scans, no reading `/opt/joshu/dist` or Hermes source, no changing Hermes config (`hermes config`, `config.yaml`), no curling local Joshu or browser supervisor APIs to drive the page. Joshu owns that recovery.

---

## Bot checks and captchas

A bot check is a page or a challenge that a site shows to tell people from automated browsers, for example a captcha, an hCaptcha or reCAPTCHA puzzle, a Cloudflare "Just a moment..." page, or a "Checking your browser" page. A bot check can appear when a page opens, or after you click a button such as **Sign up** or **Submit**.

On **Browser Use Cloud**, the shared browser has a residential proxy and a captcha solver that runs by itself. Ignore any old tool text that says the browser runs without residential proxies or that tells you to change a Browserbase setting, because Joshu does not use Browserbase. When you see a bot check, do this:

1. Do not refresh the page, click the challenge, or open another browser, because Browser Use says those actions can stop the captcha solver.
2. Wait about 10 seconds (run `sleep 10` in the terminal), then call **`browser_exec`** with `print(page_info())` and look at the page again.
3. When the bot check is still there, wait and look one more time.
4. When the bot check is still there after two checks, stage the page and call **`browser_handoff_request`** with a handoff brief that names the challenge, for example "Hugging Face shows a puzzle. Solve it, then tap I'm done."

On **local Chromium**, the box has no captcha solver, so stage the page and call **`browser_handoff_request`** when you see a bot check.

In **`browser_exec`**, fill fields with `fill_input(selector, text)` and click with `click_at_xy(x, y)`, which send real key presses and mouse clicks. Do not set field values or click buttons with `js(...)` when `fill_input` or `click_at_xy` works on the field, because a bot check can flag input that does not come from a real click or key press.

Do not decide that a site blocks the shared browser from a fetch with `curl` or another tool on the box. The box has a different network address from the shared browser, so a site can refuse the box and still accept the shared browser. Open the page with **`browser_exec`** before you report the site as blocked.

---

## Saved logins (sign in for the owner)

The owner can save the login of a website on the box. A saved login is the username and the password of the owner for one website address. The owner saves a login on the page of a handoff link, where the page asks after the owner signs in, or in **Logins** in jWeb. You never see the password. The tool **`browser_vault`** puts the saved login into the sign-in page for you. Hermes keeps this tool behind its tool search, so search for `browser_vault` when the tool is not in your tool list.

When a page asks you to sign in, do these steps before you ask for a handoff:

1. Open the sign-in page with **`browser_exec`**, so that it is the current page.
2. Call **`browser_vault`** with `action: "list"`. The result has a handle, a website address (`origin`), and a username for each saved login, and no password.
3. When a login has the address of the sign-in page (the same `https`, the same host, and the same port), call **`browser_vault`** with `action: "fill"` and the handle of that login. The result tells how many fields the tool filled.
4. Send the form with **`browser_exec`** (click the sign-in button), and then read the page with `print(page_info())`.
5. When you are signed in, go on with the task. In your answer, tell the owner that you signed in with the saved login.

Ask for a browser handoff, as in the workflow below, in each of these cases:

- The list has no login for the address of the sign-in page. A login for another address of the same company does not count, and the fill refuses it with `origin_mismatch`.
- The website refuses the saved login, for example because the owner changed the password. Do not fill the login a second time. In the handoff brief, say that the saved login did not work, and that the page offers to replace it after the owner signs in.
- After the password, the website asks for a two-factor code, a passkey, a check that the visitor is a person, a payment, or a final confirmation. These steps stay with the owner, also on a website with a saved login.
- The tool `browser_vault` is not on the box, or it returns an error that is not in this section.

Rules for saved logins:

- Never type a password yourself, never read the value of a password field, and never repeat a password in a message.
- Only the owner saves, replaces, or removes a login. `browser_vault` with `action: "save_login"` is refused. When the owner asks you to save a login, tell the owner the two ways: sign in on a handoff link and tap **Save**, or open **Logins** in jWeb.
- When you send a handoff link for a sign-in, add one sentence: if the owner saves the login on that page, you can sign in yourself next time.
- A fill is refused with `browser_handoff_locked` while a handoff is pending. Wait for the owner.

---

## When to use

| Use handoff | Do not use handoff |
|-------------|-------------------|
| Payment, card entry, 3DS, bank auth | Still browsing, comparing, or gathering options |
| Site login with no saved login (see *Saved logins*), SSO, CAPTCHA, OTP the agent cannot complete | Owner is already at desktop jWeb and asked you to wait |
| Irreversible confirm (book, buy, submit application, cancel subscription) | Informational read-only pages |
| Sensitive form (legal attest, medical, government ID upload) | One trivial click — use action guard if enabled |
| Owner said "I'll finish this" / "send me the link" | You can safely continue autonomously |
| Task policy says **ask before paying** or **owner must approve in browser** | Desktop-only flow with no need to preserve this tab session |

**Rule of thumb:** if the **next meaningful browser actions belong to the owner** (credentials, money, or binding consent), stage the page and hand off.

### Never ask the owner to send a secret

**Never** ask the owner to send a password, passcode, PIN, recovery code, or one-time code by SMS, chat, email, or voice, and **never** offer it as an option ("reply with the code and I'll type it in"). A secret in a text stays in the SMS log, the Hermes session, and the traces.

For a sign-in, first try the saved login of the website (section *Saved logins*). When the website has no saved login, or a page asks for another secret (a 2-factor code, the passcode of encrypted direct messages, a PIN), do this at once, with no question first:

1. Stage the page that asks for the secret.
2. Call **`browser_handoff_request`** with a brief that says what to type and where, for example "X asks for your 4-digit passcode for direct messages. Type it in the boxes, then tap I'm done."
3. Send the handoff link.

If the owner sends a secret anyway, do not repeat it in any message, and use it only for the step that the owner asked for.

### Account-specific web data (Amazon orders, bank, portals, RapidAPI)

**Use the browser + handoff** — not Composio/Gmail search alone — when the answer lives behind the owner's login:

| Ask | Wrong first move | Right move |
|-----|------------------|------------|
| "My most recent Amazon order" | Gmail order-confirmation search only | `browser_exec` to Amazon sign-in/orders → `browser_handoff_request` → send link |
| "My paid RapidAPI subscriptions" | Guess or public docs | `browser_exec` to RapidAPI login/billing → `browser_handoff_request` |
| "What's in my cart?" | Guess or stale snapshot | Hand off on cart or login page |
| "Did my refund post?" | Mail thread only | Browser account order history after owner login |

When the website has a saved login, sign in with it first (section *Saved logins*), and send no link.

Gmail may help **after** the fact (confirmation emails), but it is not a substitute for an authenticated session.

### SMS / owner texted you

When the channel is **SMS**, still **`browser_handoff_request`** and **include the full handoff URL** in your reply. Joshu splits long texts across multiple SMS — do not omit the link to stay under 500 characters.

**After handoff on SMS:** check the page with `browser_exec` (`print(page_info())`), then put the answer in your **assistant reply text** (order details, confirmation, etc.). Joshu sends that as SMS automatically.

**Never** call `nylas_send_message` or email the owner to deliver SMS-originated handoff results — that triggers action-guard approval and skips the SMS reply path.

---

## Workflow

1. **Do prep work autonomously** — search, compare, fill non-sensitive fields, verify constraints with **`browser_exec`** (`page_info()` or `js(...)` to read the page: dates, price, terms, correct account, etc.).
2. **`browser_exec`** with `goto_url(url)` (cloud) or **`browser_task`** then navigate (local) to the page where the owner should start.
3. **`browser_exec`** with `print(page_info())`: confirm the staged state matches what you will describe in the brief.
4. **`browser_handoff_request(instructions=…)`** — short owner brief: what site, what to check, what to do, any caps or policies.
5. **Check the pinned page.** Compare `pageUrl` and `pageTitle` of the result with the page that you staged. Joshu pins the page in front (the tab that `new_tab` opened, or the tab you navigated). When the pinned page is wrong, call **`browser_handoff_cancel(handoff_id=…)`**, open the page again with `new_tab(url)`, and make one new handoff. When the second handoff shows the wrong page too, cancel it and tell the owner in one message which page you could not open for them and what they can do instead, for example open the site themselves. Do not mark a handoff done yourself, and do not change or close tabs with `cdp(...)`.
6. Include the returned **`url`** in your outbound message (email, jChat, or SMS). On SMS, always send the link — splitting is automatic.
7. **`kanban_block(reason="awaiting owner browser handoff", kind="needs_input")`** (or equivalent wait state). `kind="needs_input"` makes the task an owner question, so the owner can get a proactive nudge.
8. Wait for the owner. Poll **`browser_handoff_status(handoff_id=…)`** until `status` is `completed`, or call **`browser_handoff_complete`** when the owner writes to you, after the handoff, that they are done. Read the **`message`** field of the result: it says in plain words whether the staged page is still there. Joshu keeps the shared browser with the staged page until the link expires while the owner has not opened the link; after the owner opens it and leaves it idle for 10 minutes, or after the link expires, Joshu stops the shared browser and the staged page is gone.
9. **`browser_exec`** with `print(page_info())`: verify the outcome (confirmation page, logged-in state, success message).
10. **Deliver results on the same channel** — SMS → assistant reply text only; email/jChat → normal outbound for that channel.
11. **`kanban_complete`** or continue the task.

During **pending handoff**, do **not** navigate away — the server pins `pageUrl` and blocks agent writes.

---

## Handoff vs action guard

| | **Browser handoff** | **Action guard (SMS Y/N)** |
|--|---------------------|----------------------------|
| **Best for** | Owner drives the browser for a while | Agent proposes one write; owner approves/denies |
| **Owner UI** | Mobile link + live browser + instructions | SMS reply Y/N |
| **Agent during wait** | Locked out of navigate/click/type | Can still navigate; only gated writes blocked |
| **Session** | Pins current tab URL until done | No session pin |

---

## Cold browser (local Chromium only)

On **local Chromium** boxes, the browser may have no tab after a restart. Before the first heavy `browser_exec` or `browser_task`:

```bash
curl -fsS -X POST http://127.0.0.1:8788/joshu/api/camofox/warm
```

Cloud fleet boxes skip this — the first `browser_*` call wakes (or recreates) the Browser Use session itself. Logins saved to the browser profile usually survive a recreate; open tabs, carts, and half-filled forms do not — re-navigate.

---

## Owner experience

Owner opens the handoff link on their phone → **signs in with the box username and password** (a desktop session is not enough) → compact Joshu header + embedded live browser → types in native fields (**Fill** enables after an edit) or **More Options** for scan/paste → **I'm done** (bottom right).

On a **local** box, desktop jWeb and the phone can show the CDP screencast at the same time. The shared page takes the shape of the viewer that connected or resized last.

---

## Errors

| Signal | Action |
|--------|--------|
| `browser_handoff_already_pending` | Poll existing handoff or `browser_handoff_status`; do not create a second request |
| `owner_not_confirmed` on `browser_handoff_complete` | The owner has not written to you since you made the handoff. Do not send the link again, and wait for the owner. If the owner already wrote that they are done, ask them once to tap **I'm done** on the handoff page. If the handoff shows the wrong page, call `browser_handoff_cancel` (step 5) |
| `browser_handoff_locked` on navigate/click | Wait for owner completion |
| `origin_mismatch` or `no_origin` on `browser_vault` fill | The saved login is for another website address. Do not try another handle. Ask for a browser handoff on the sign-in page |
| `save_login_refused` on `browser_vault` | Only the owner saves a login. Ask for a browser handoff on the sign-in page, or point the owner to **Logins** in jWeb |
| `expired` | Tell the owner plainly what `message` of `browser_handoff_status` says (the link expired; Joshu stopped the shared browser, so the cart or form is gone). Do not blame the website. Re-stage the page and mint a new link if the owner still wants it |
| `browser_restarted` on any `browser_*` | Joshu stopped the shared browser after it sat idle, or the owner restarted it in jWeb (the message says which), and the open tabs, carts, and half-filled forms are gone. The website did not cause this. Call the tool again (it now runs on a new browser), tell the owner plainly if a staged page was lost, and stage it again |
| `no_active_browser_tab` | **`browser_exec`** with `goto_url` to the handoff page (cloud), then request handoff. **Never** curl the local browser supervisor or spawn `browser_task` on cloud boxes |
| `browser_unavailable`, CDP `502` / WebSocket connect failed | Retry the tool once. Still failing → **`kanban_block("system: browser unavailable")`**. Do not debug the box or edit config — see *Browser down = system problem* above |

**Never patch this skill** with browser REST workarounds, `cdp(...)` tab fixes, or steps that end a handoff without the owner after a handoff failure. A failure shows an infrastructure mismatch, not missing procedure, and the rule that only the owner ends a handoff is a safety rule.

---

## Related

- Browser backends: [`docs/hitl-camofox-notes.md`](../../../../docs/hitl-camofox-notes.md#browser-backend-local-chromium-vs-browser-use-cloud)
- Action guard (single-click HITL): [`docs/agent-safety.md`](../../../../docs/agent-safety.md)
- Travel checkout after owner picks: [`realtime-goal`](../realtime/realtime-goal/SKILL.md) booking phase
