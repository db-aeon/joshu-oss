# Saved logins

## Purpose

A saved login is the username and the password of the owner for one website address, kept on the box. When a website asks the companion or a worker to sign in, Hermes puts the saved login into the sign-in page, and the model never gets the password. This document tells where a saved login is kept, how the owner saves one, how the companion uses one, and who can read the vault.

The owner side of the feature is in [Safety and approvals](../user-manual/07-safety-and-approvals.md) of the user manual. The shared browser, the worker browsers, and the browser handoff are in [Shared browser](shared-browser.md).

## Motivation

Before saved logins, each sign-in went to the owner. The companion asked for a browser handoff, the owner opened the link and typed the password, and the same thing happened again when the website ended its session. A Hermes cron job that ran at night stopped at the sign-in page until the owner woke up.

These constraints shaped the design:

- The model must never get a password. A password in a tool result goes into the stored session, the logs, and the traces of the box.
- A password must go only into the website that the owner saved it for. A page that looks like the website, at another address, must not get it.
- Hermes v0.23.5 has a credential vault with a fill tool. A second store in Joshu would repeat that work and add a second place for secrets.
- A box runs each companion turn through the API server of Hermes, where nobody can answer a prompt of Hermes. The save action of the vault tool needs such a prompt, so the companion cannot save a login, and the command `hermes vault add` works only at a terminal.
- Joshu does not patch Hermes for this feature.
- Only the owner decides which logins the box holds. The companion reads text from web pages and from mail, and such text must not be able to add or change a login.

## Architecture

![Architecture diagram: the owner saves a login on the browser handoff page or in the logins screen of jWeb. The handoff routes keep the typed login in the save offer store, in memory, until the owner taps Save. The logins routes take a new login, a removal, or the Chrome passwords file, and keep the rows of the file in the import store, in memory. Both groups of routes call the vault module, which starts the vault helper in the Python of Hermes and sends the login on standard input. The helper writes the vault of Hermes. The companion or a worker calls the tool browser_vault, the browser guard checks each call and wakes the browser, and Hermes fills the login into the sign-in page over CDP.](diagrams/saved-logins.svg)

Source of the diagram: [`diagrams/saved-logins.json`](diagrams/saved-logins.json).

The parts of Hermes that Joshu uses and does not change:

- **Vault.** The files `vault.json.enc` and `vault.key` under `<HERMES_HOME>/vault/`, both readable by the Hermes user only. Hermes makes them at the first save. Each login has a handle, one origin (scheme, host, and port), a username, and a password.
- **Tool `browser_vault`.** The action `list` returns the handle, the origin, and the username of each login. The action `fill` puts a login into the current page over the CDP connection of the browser session, and returns the number of filled fields and the origin. Hermes compares the origin of the page with the origin of the login before the fill, and again inside the page right before the write. Hermes also adds the password to its result redaction, so a later browser call cannot return the password to the model.

The parts of Joshu:

- **Vault helper** (`scripts/hermes-vault-bridge.py`). A short script that runs in the Python of Hermes and imports the vault store of Hermes. Each run does one command: list, add, or remove. The request is one JSON object on standard input, and the answer is one JSON object on standard output. The answer never holds a password.
- **Vault module** (`src/savedLogins.ts`). Starts the helper with the Python and the `HERMES_HOME` of the Hermes gateway, and turns an address that the owner typed into an `https` origin.
- **Logins routes** (`src/savedLoginsRoutes.ts`). The list, add, remove, and import routes of the logins screen, under `/api/logins`.
- **Import store** (`src/savedLoginsImport.ts`). Parses the Chrome passwords file and keeps its rows in memory under a one-time token.
- **Save offer store** (`src/browserHandoff/saveOffer.ts`). Decides whether a fill on the browser handoff page is a sign-in, and keeps the login of that fill in memory until the owner answers.
- **Handoff routes** (`src/browserHandoff/routes.ts`). The route `fill-form` adds the save offer to its answer, and two new routes take **Save** and **Not now**.
- **Logins screen** (`public/jweb-logins.js`, `public/index.html`). The panel behind the **Logins** button of jWeb.
- **Question on the browser handoff page** (`public/handoff-save-offer.js`, `public/handoff.js`).
- **Browser guard** (`.hermes/plugins/joshu-runtime-guard/browser_guard.py`). The `pre_tool_call` hook covers `browser_vault`.
- **Terminal secrets guard** (`.hermes/plugins/joshu-runtime-guard/terminal_guard.py`). The `pre_tool_call` hook on `terminal` and `execute_code` refuses each command that names the vault.
- **Skill `joshu-browser-handoff`.** Tells the companion when to list and fill a saved login, and when to ask for a browser handoff.

## Theory of operation

### The owner saves a login on the browser handoff page

First, the handoff page scans the fields of the sign-in page, and the save offer store remembers what each field is: a sign-in password, a new password, a username, a payment card field, a one-time code, or other text. The scan holds no value that the owner typed. Second, the owner types the username and the password into the fields of the handoff page and taps **Fill and continue**. The route `POST /api/browser-handoff/:id/fill-form` reads the address of the page, writes the values into the page, and gives the values to the save offer store. Third, when the fill holds exactly one sign-in password and a username, the store keeps the origin of the page, the username, and the password in memory for the browser handoff, and the answer of the route names the website and the username. The answer holds no password. Fourth, the page shows the question with **Save** and **Not now**, in a strip between the picture and the fields, so the question does not cover **I'm done**.

**Save** calls `POST /api/browser-handoff/:id/save-login` with an empty body. The server takes the kept login out of the store and writes it through the vault helper. **Not now** calls `POST /api/browser-handoff/:id/save-login/decline`, and the store drops the login. The store also drops the login when the browser handoff ends, and after 10 minutes without an answer.

The store has these rules for which fill is a sign-in:

- A fill with a payment card field, a one-time code field, a new-password field, or two password fields gets no question, because that form is not a sign-in.
- The username is the value of the username field before the password field in the same frame. The value can be typed by the owner or already in the page.
- Some websites ask for the username on one page and for the password on the next page. The store keeps the username of the first step, and uses it for the password step only when the two pages have the same origin.
- After **Not now**, the page does not ask again in the same browser handoff.
- When a login with the same website and username is already saved, the question says that **Save** replaces it. A website refuses a saved login after the owner changed the password, so the next sign-in of the owner on a handoff page is the place where the owner replaces the login.
- When the server cannot read the vault, the page asks nothing.

### The owner adds, imports, and removes logins in jWeb

The **Logins** button in the header of jWeb opens the logins screen. `GET /api/logins` returns the website and the username of each saved login, and no password.

**Add** sends the address, the username, and the password to `POST /api/logins`. The vault module makes the origin from the address: the host and the port, always with the scheme `https`. An address with another scheme, with a user name in it, or with a host that has no dot is refused.

**Import from Chrome** takes the passwords file that Chrome exports. First, `POST /api/logins/import/upload` gets the text of the file, at most 5 megabytes. The import store reads the columns `url`, `username`, and `password`, and drops each other column. A row that has no website address, no username, or no password is skipped, for example the row of a phone app, and the answer tells how many rows were skipped. Second, the store keeps the rows in memory under a one-time token for 10 minutes, and the route returns the token and, for each row, an index, the website, the username, and whether a login for that website and username is already saved. Third, the owner ticks rows and chooses **Import**, and `POST /api/logins/import` sends the token and the ticked indexes. The server writes those logins through the vault helper and drops each other row. The file never goes to disk. **Cancel** and the close of the logins screen call `POST /api/logins/import/cancel`, which drops the rows at once. The box holds the rows of one file at a time.

**Remove** asks one question in the row of the login and then calls `DELETE /api/logins/:id`. The removal cannot be undone, because the box cannot show the password that it removes.

### The helper writes the vault

The vault module starts the helper as a child process and writes the request to its standard input. The password is never an argument of the process, so it is not in a process list. To add a login, the helper calls `add_item` of the vault store with the kind login, the host as the label, the origin, the username, and the password. To replace a login, the helper writes the new login first, and then removes each earlier login with the same origin and username, so a write that fails leaves the earlier login in place. The helper never passes an authenticator key, and it never adds a payment item. When the helper reports an error, it first removes each password of the request from the error text.

In a live test on a box, a login that a separate process added was in the list of the companion at once, so the helper does not restart the Hermes gateway.

### The companion signs in

Hermes keeps `browser_vault` behind its tool search, so skill `joshu-browser-handoff` names the tool and gives the steps. First, the companion opens the sign-in page with `browser_exec`. Second, it calls `browser_vault` with the action `list`. Third, when a login has the origin of the sign-in page, it calls `browser_vault` with the action `fill` and the handle of the login. Fourth, it sends the form with `browser_exec` and reads the page. Fifth, it tells the owner that it signed in with the saved login.

The companion asks for a browser handoff, as before, in these cases: no login has the origin of the page, the website refuses the login, or the website asks for a two-factor code, a passkey, a check that the visitor is a person, a payment, or a final confirmation.

The `pre_tool_call` hook of plugin `joshu-runtime-guard` runs before each call of `browser_vault`:

- The action `fill` gets the checks of the other browser tools. The hook wakes the browser of the caller (the shared browser, or the worker browser of a worker), and it refuses the call while a browser handoff holds that browser for the owner.
- The action `save_login` is refused, because only the owner saves a login.
- The action `list` passes with no check, because it reads no page.
- A fill is not a write for the browser write gate. The fill only puts text into fields, and the `browser_exec` call that sends the form already counts as a write.

### Who can read the vault

The vault and its key are two files on the disk of the box. A process that runs as the Hermes user on the box can read both, and so can a backup or a snapshot of the box. The other secrets of the box in `.env` have the same exposure.

The model reaches the vault through `browser_vault`, which returns no password. The file tools of Hermes refuse a read of the vault folder by themselves. The companion also has a terminal tool that runs as the Hermes user, and Hermes has no vault rule for it. The terminal secrets guard of Joshu therefore refuses each terminal command and each `execute_code` script that names the vault folder, the file names `vault.json.enc` and `vault.key`, the module `vault_store`, the vault helper, or the command `hermes vault`. The refusal tells the companion to use `browser_vault`. The same rule keeps the companion from an add or a removal through the helper.

A script of the website can read the password after the fill, as it can when the owner types the password. When the browser is on Browser Use Cloud, the browser provider can see the page with the filled password, as it can for each password that the owner types on the browser handoff page.

## Design decisions

- **2026-12-04: saved logins are in the local vault of Hermes.** Hermes already encrypts the vault, binds each login to one origin, fills from inside its own process, and redacts the password from results. The first alternative was a store in the Joshu server with a fill over CDP, which repeats that work and adds a second place for secrets. The second alternative was the password store of Chromium, which is plain text on Linux with `--password-store=basic`, and whose fill under CDP is not reliable.
- **2026-12-04: Joshu writes the vault through a helper in the Python of Hermes.** The command `hermes vault add` asks its questions at a terminal and takes no file and no arguments. The action `save_login` of `browser_vault` needs a prompt that Hermes offers only to its own terminal and desktop app. The helper imports the vault store and calls its functions. The risk is that the vault store is an internal interface of Hermes. A test runs the helper against the pinned Hermes in CI, so a Hermes upgrade that changes the functions fails the test.
- **2026-12-05: a replace writes the new login before it removes the earlier one.** The vault store has no replace function. The other order would lose the login when the write fails.
- **2026-12-04: the save offer uses the values that the owner typed on the browser handoff page.** The server already gets these values in `fill-form`, so the owner saves a login with one tap in the place where the owner types it. The first alternative was to save each login without a question, which stores a password that the owner did not agree to store. The second alternative was to read the password back from the website after the sign-in, which fails when the form is gone.
- **2026-12-05: the save offer keeps the username of an earlier step, for the same origin only.** Many websites ask for the username and the password on two pages. Without the rule, such a website would never get the question. The origin check stops a username of one website from joining a password of another website.
- **2026-12-05: after **Not now**, the page does not ask again in the same browser handoff.** A second question about the same sign-in asks the owner something that the owner already answered.
- **2026-12-04: the origin of a saved login is exact, and always `https`.** For a save on the handoff page, the origin is the origin of the page that held the password field. For the logins screen and the import, the origin is the host and the port of the address with the scheme `https`, because a password does not belong on a page without encryption. Hermes enforces the exact match, so Joshu has no match rule of its own. The alternative was to match the registered domain, which would fill a login on a subdomain that another party controls.
- **2026-12-04: the companion uses the tool, and Joshu fills nothing by itself.** The alternative was a rule in Joshu that detects a sign-in page and fills it without the model, which is a guard that guesses what the model wants. Hermes finds the fields of the form with its own classifier.
- **2026-12-04: the browser guards cover `browser_vault`, and a fill is not a write.** A fill must wake a stopped browser, and it must not touch a page that a browser handoff holds for the owner. The browser write gate counts the `browser_exec` call that sends the form.
- **2026-12-05: the hook refuses the action `save_login`.** Hermes refuses the action in a session of the API server anyway, because nobody can answer its prompt. The hook gives the same answer in each kind of session, with a message that tells the companion the two ways of the owner.
- **2026-12-04: the import parses the file in memory, and the owner ticks rows.** The alternative was to import each row, which gives the box hundreds of passwords that the companion does not need. A file on disk would stay in a backup.
- **2026-12-05: the import skips a row without a username.** Hermes needs a username for a login. The count of skipped rows includes such a row.
- **2026-12-04: no two-factor keys and no payment cards.** A two-factor key next to the password removes the second factor for anyone who gets the vault. A card fill of Hermes needs an approval that a box session cannot give. The alternative was to save the authenticator key, which Hermes supports, and which would let a Hermes cron job pass a two-factor step alone.
- **2026-12-04: the vault key is a file next to the vault.** The container has no system keychain, and Hermes then uses the file. The alternative was a key that the control plane keeps, which makes each sign-in depend on the control plane.
- **2026-12-04: only the owner changes the saved logins.** The logins routes need the desktop session of the owner, and the save route of the handoff page needs the session of that page, which the owner opened with the box password. No route returns a password.
- **2026-12-05: the logins routes refuse each direct localhost request.** The other desktop routes accept a direct localhost request, because tools of the box use them. The companion can make such a request with its terminal tool, so these routes refuse it before they look for the desktop session. The save route of the handoff page does the same check, because the session check of that page also passes a direct localhost request.
- **2026-12-05: the terminal secrets guard covers the vault.** The owner check of the routes does not help when the companion can run the helper or read the vault files from its terminal. The guard reads the text of a command, like its other rules, so it stops the direct ways and not a command that builds the path from parts. The stronger alternative is a separate user for the companion, which is a box-wide change.
- **2026-12-04: the logins screen opens from the header of jWeb.** The alternative was the Safety app, which holds approvals and guards. The owner looks for logins next to the browser.

## Limits and failure modes

- A saved login works only at its exact origin. A login for `www.example.com` does not fill a page of `accounts.example.com`, and the fill returns `origin_mismatch`. The owner saves a second login for the second address.
- The box has no switch for one website that makes the companion ask before each sign-in. An owner who wants to see each visit to a website does not save its login.
- The box saves usernames and passwords only. Two-factor codes, passkeys, payments, and final confirmations go to the owner with a browser handoff.
- When the owner changes the password on the website, the website refuses the saved login. The companion asks for a browser handoff, and the handoff page offers to replace the saved login after the owner signs in.
- The logins routes work only through the hostname of the box (`CUSTOMER_DOMAIN`). A stack that the owner opens at `localhost` gets `owner_session_required` from each logins route, and a save on the handoff page is refused there too.
- When the Python of Hermes has no vault store, or the helper fails, the logins routes answer with status 503 or 502, the logins screen says that the logins did not load or were not saved, and the handoff page shows no question.
- A restart of the Joshu server drops the rows of an import and each kept login of a save offer. The owner picks the file again, or adds the login in the logins screen.
- After 10 minutes without **Import**, the box drops the rows, and the logins screen asks for the file again.
- The save offer store reads the kind of a field from its type and its `autocomplete` value. A sign-in form with unusual fields can get no question. The owner can then add the login in the logins screen.
- The fill was tested with the shared browser on Browser Use Cloud, from a session of the API server and from a Hermes cron job (2026-12-04). The fill on local Chromium and the fill of a Kanban worker in its worker browser are not tested yet.
- The terminal secrets guard is a text check. A command that builds the vault path from parts at run time passes it. A separate user for the companion would close this gap for the vault and for the other secrets of the box.
- A rollback to an earlier release leaves the vault files in place, and nothing reads them. To remove them, delete `<HERMES_HOME>/vault/`.

## Code map

| Area | Path |
|------|------|
| Vault helper (list, add, remove) | `scripts/hermes-vault-bridge.py` |
| Start of the helper, origin of an address | `src/savedLogins.ts` |
| Logins routes and the owner check | `src/savedLoginsRoutes.ts` (`ownerDesktopRequest`, `registerSavedLoginsRoutes`) |
| Parser of the passwords file, import store | `src/savedLoginsImport.ts` |
| Save offer store | `src/browserHandoff/saveOffer.ts` |
| Save offer in `fill-form`, the save and decline routes | `src/browserHandoff/routes.ts` |
| Logins screen | `public/jweb-logins.js`, `public/index.html`, `public/app.js`, `public/styles.css` |
| Question on the handoff page | `public/handoff-save-offer.js`, `public/handoff.js`, `public/handoff-shell.css` |
| Guard of `browser_vault` | `.hermes/plugins/joshu-runtime-guard/browser_guard.py` (`vault_pre_tool_call`) |
| Vault rule of the terminal secrets guard | `.hermes/plugins/joshu-runtime-guard/terminal_guard.py` (`_VAULT`) |
| Steps of the companion | `integrations/hermes/skills/browser/joshu-browser-handoff/SKILL.md`, section "Saved logins" |

Limits in the code: `IMPORT_MAX_BYTES` (5 megabytes) and `IMPORT_TTL_MS` (10 minutes) in `src/savedLoginsImport.ts`, and `SAVE_OFFER_TTL_MS` (10 minutes) in `src/browserHandoff/saveOffer.ts`. The feature has no environment variable.

Tests:

- `npm run test:saved-logins` runs the helper against the Hermes checkout that `HERMES_AGENT_ROOT` names, and covers the address rule, the parser, the import store, and the routes. It checks that no password is in an argument of the helper process, in an answer of a route, or in a file.
- `npm run test:jweb-logins` covers the logins screen.
- `npm run test:browser-handoff` covers the save offer store, the two routes, and the question on the page.
- `npm run test:runtime-guard-plugin` covers the guard of `browser_vault` and the vault rule of the terminal secrets guard.
