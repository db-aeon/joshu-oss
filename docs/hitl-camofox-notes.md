# HITL Shared Browser Notes

The Hermes parts of these notes describe the browser patches of Hermes before v0.23 (`patch-hermes-browser-cdp-guards.mjs`, the `browser_*` tools, and the terminal guard patches), which Joshu replaced with hooks of the Hermes plugin `joshu-runtime-guard` on `browser_exec`, `browser_cdp`, and `browser_dialog` ([`technical-reference/shared-browser.md`](technical-reference/shared-browser.md#design-decisions)).

Working notes for the shared browser of a box: the browser that the companion, workers, and the owner use together in jWeb and on the browser handoff page. The notes cover Joshu, Hermes, the shared browser, and the jWeb ArozOS subservice.

Fleet topology: [`vps-sandbox/runtime-topology.md`](vps-sandbox/runtime-topology.md).

Camofox (the Firefox browser server) and noVNC are removed from Joshu; the names that still contain "camofox" (for example `CamofoxSessionCoordinator`, `CAMOFOX_URL`, the `/api/camofox/*` routes, and the name of this file) are older than local Chromium and now refer to the shared browser. An operator who used `JOSHU_BROWSER_VNC=1` to watch the browser for debugging now uses the CDP screencast in jWeb, or `chrome://inspect` through the CDP port `9222` of local Chromium.

## Browser backend (local Chromium vs Browser Use Cloud)

Joshu supports two backends for the shared browser. **Default is local Chromium** (OSS self-host, no browser-use.com subscription).

| Backend | When | Live view | Agent / handoff CDP |
|---------|------|-----------|---------------------|
| **Local Chromium** | Default; or Safety → **Local Chromium** | CDP screencast (`/api/browser/screencast`, CDP `:9222`) | Box `BROWSER_CDP_URL` |
| **Browser Use Cloud** | Fleet boxes; Safety → **Browser Use Cloud** | Browser Use iframe (`/api/browser/live-frame`) | CP-provisioned `cdpUrl` |

**Precedence:** Safety Settings (`.joshu/safety-settings/local-env.json`, keys `JOSHU_BROWSER_BACKEND` / `JOSHU_CLOUD_BROWSER`) overrides `instance.env`. Then `instance.env` / process env. Then default **local**.

**Toggle:** ArozOS desktop → **Safety** → *Browser backend (jWeb / handoff)*. After saving, **restart `joshu-stack`** so `vps-start.sh` starts the right browser process and Joshu attaches to the correct CDP endpoint.

**OSS self-host:** leave **Local Chromium**. Optional `PROXY_*` (Decodo) for residential egress — see below. Do not set `JOSHU_CLOUD_BROWSER=1` unless the box is enrolled on the Joshu control plane.

**Fleet boxes:** may ship with `JOSHU_CLOUD_BROWSER=1` in `instance.env`. Owners can switch back to local Chromium in Safety Settings; the saved choice wins on the next stack restart.

### Browser Use Cloud idle policy (fleet)

Browser Use Cloud sessions bill until stopped or Browser Use’s ~4h cap. Joshu stops them when idle so forgotten jWeb tabs and stack restarts do not leave paid orphans running.

**Design tradeoff:** optimize for **not paying for forgotten viewers and restart orphans**, not for keeping a warm session indefinitely. A stopped session is recoverable (`ensureCloudBrowser()` on the next need) but **in-tab state is lost** (cart, partial checkout, login cookies in that Browser Use profile).

#### Lifecycle signals

| Signal | Effect |
|--------|--------|
| **`CLOUD_BROWSER_IDLE_TIMEOUT_MS`** | Idle shutdown for cloud mode (default **300000** = 5 min). Falls back to `BROWSER_IDLE_TIMEOUT_MS` when unset. Timer resets on each qualifying **touch** (below). |
| **`busy()`** | Blocks stop while: local browser sidecar phase is `running` (local Chromium path), a **pending handoff** holds the browser (`pendingHandoffBlocksCloudBrowser`: until the link expires while the owner has not opened the handoff page, then only while the last heartbeat or overlay poll is less than **10 min** old), or Hermes **`browser_*`** tools ran within the last **120s** (`hermesBrowserActivityRecent`). Agent **handoff lock** still applies for any `pending` record until complete/expiry — only cloud idle uses the owner-activity gate. |
| **Orphan reconcile** | On startup and every lifecycle tick (~30s), when in-memory session is null, Joshu **GET**s the control plane. If CP has an active browser and nothing is busy → **POST stop**. If busy → hydrate in-memory session so the normal idle timer applies. The reconcile runs in the same queue as each start and stop of the session, and it does not stop the session that the process holds. |
| **Live-frame touch** | `GET /api/browser/live-frame` resets idle only when the client passes **`?viewer=active`** (visible jWeb tab) or the request is a handoff viewer. Background/hidden tabs still get the cached iframe URL but **do not** keep the session alive. Implemented in [`cloud-live-frame.js`](../public/cloud-live-frame.js). |
| **Hermes ensure** | The `pre_tool_call` hook of plugin `joshu-runtime-guard` POSTs **`/api/browser/ensure`** before every `browser_exec`, `browser_cdp`, and `browser_dialog` call ([`browser_guard.py`](../.hermes/plugins/joshu-runtime-guard/browser_guard.py)) — see [Hermes self-heal](#hermes-browser-self-heal-cloud) below. Counts as Hermes activity (touch + 120s `busy()` grace). `retargetBrowserCdp()` in [`hermesApi.ts`](../src/hermesApi.ts) also notes activity. `/api/browser/touch` (idle timer only) is still served. |
| **Handoff heartbeat** | While handoff status is **pending**, heartbeat (~20s) touches via [`browserHandoff/routes.ts`](../src/browserHandoff/routes.ts). Terminal handoffs stop touching. Heartbeat extends link `expiresAt` by **15 min** per pulse, capped at **`HANDOFF_MAX_TTL_MS`** (default **3 h** from `createdAt`). Overlay `page-key` / `form-fields` / `fill-form` refresh **`lastOwnerActivityAt`** without extending the link. |
| **Kanban cancel** | Cancelling a realtime-goal kanban task cancels pending handoffs for that `kanbanTaskId` ([`broker.ts`](../src/realtimeGoals/broker.ts), kanban bridge), unblocking idle stop. |
| **SIGTERM / SIGINT** | `joshu-stack` shutdown POSTs cloud browser **stop** when cloud mode is enabled. |

**Worker browsers:** the table above is for the shared browser. On Browser Use Cloud, each Kanban worker and each run of a Hermes cron job has its own worker browser (at most four for each box), which the Joshu server stops after 5 minutes without a browser call, when Hermes closes the session, when the Kanban task or the run ends, and at shutdown. A worker browser with a pending browser handoff keeps running. To see the worker browsers of a box, read the log lines `[worker-browser] started …` and `[worker-browser] stopped … (<reason>)` of the Joshu server, or open jWeb, which lists them in its header. Details: [`technical-reference/shared-browser.md`](technical-reference/shared-browser.md#worker-browsers-on-browser-use-cloud).

**Stop rule (simplified):** stop when `now - lastTouch >= CLOUD_BROWSER_IDLE_TIMEOUT_MS` **and** `busy()` is false. Reconcile can stop sooner when the box restarted with no in-memory session but CP still holds a browser.

#### What keeps the session up (normal paths)

- Owner **watching jWeb** with the browser pane visible (poll + `viewer=active` every ~8s).
- A **pending handoff** that the owner has not opened yet (until the link expires, default 45 min).
- Owner on a **pending handoff** page (heartbeat / overlay polls within **`HANDOFF_OWNER_ACTIVITY_MS`**, default 10 min).
- **Kanban / Hermes worker** calling `browser_*` often enough that last touch stays within the idle window, or within the 120s `busy()` grace after each browser call.
- **Pending handoff** blocking stop even if touches pause briefly.

#### Premature-close risks (known)

| Scenario | Why it can stop early | Impact |
|----------|----------------------|--------|
| **Long gap between browser tools** | Fleet workers use Hermes `browser_*`, not the local `browser_task` sidecar. If a kanban run goes **>5 min** without a browser tool call (long LLM turn, email/calendar tools, etc.), idle wins even though the task is still “running”. The 120s `busy()` grace only extends **after** the last `browser_*` call, not across the whole run. | Next `browser_*` call re-provisions through `/api/browser/ensure` (same Browser Use profile, new `browserId`) and returns the tool error **`browser_restarted`** once, so the companion knows Joshu stopped the browser. **Open tabs, carts, and half-filled forms are gone**; logins saved to the profile usually survive. Main product risk for flight/booking flows. |
| **Background jWeb tab** | Pane open but tab/window **hidden** → no `viewer=active` touches. | Session stops after idle timeout. **Intentional** (cost control); can surprise someone who minimized the desktop. |
| **Kanban cancel while owner on handoff** | Cancel clears pending handoff → heartbeat returns 409, `busy()` clears. | Session can idle out within ~5 min even if the owner still has the handoff URL open. |
| **Owner closed handoff tab** | Heartbeats stop; record stays `pending` (agent lock) but **`lastOwnerActivityAt` ages out** after ~10 min. (A handoff that the owner never opened holds the browser until the link expires.) | Cloud browser can idle-stop ~5 min later. Handoff link still works until `expiresAt` (capped at 3 h from create), and `browser_handoff_status` returns a `message` that says Joshu stopped the browser and the staged page is gone. |
| **Handoff link expired** | Nobody finished the handoff before `expiresAt`. | Cloud browser idle-stops ~5 min later; `browser_handoff_status` says so in `message`. |
| **Stack restart** | In-memory session lost; orphan reconcile stops CP browser if nothing is busy. | Correct for orphans. Active work on the box dies with the restart anyway; CP stop prevents billing drift. |
| **Hermes ensure patch missing** | Image-baked patch older than the repo (the canary box on 2026-09-24 had the handoff lock only), or gateway not reloaded after patch. | No wake: after an idle stop every `browser_*` gets **CDP 502** from the dead Browser Use URL, and the worker starts debugging the box. `vps-start.sh` applies the current patch at each start, so a release update or a restart fixes it. |

**Not a risk:** SIGTERM on deploy (intentional); data corruption (stop is remote browser teardown only); local Chromium (local Chromium has no idle shutdown).

#### After stop

- jWeb live-frame returns **`warming: true`** until a real viewer or agent calls ensure again (two consecutive visible polls for jWeb — see `noteLiveFramePoll()` in [`cloudBrowser.ts`](../src/cloudBrowser.ts)).
- Hermes / kanban **continues**; the next `browser_*` (via `/api/browser/ensure`) or explicit ensure starts a **new** Browser Use session (new `browserId`, same instance profile).
- Treat unexpected mid-task stops as **session loss**, not a retry of the same tab.

#### Hermes browser self-heal (cloud)

Trace `8a92b096` (canary box, 2026-09-24, before worker browsers): after an idle stop, a kanban worker's `browser_navigate` hit **CDP 502** and the worker spent ~20 terminal calls reverse-engineering the box (ps/ss, grepping `dist/`, `hermes config set browser.cdp_url`) before it drove the browser with curl calls to a local HTTP API. Two causes: nothing on the Hermes path woke the browser, and Hermes resolves `BROWSER_CDP_URL` (process env, fixed at gateway/worker start) **before** `browser.cdp_url` in config.yaml — so even after Joshu rotated the session and rewrote config, running workers kept dialing the dead URL. The trace tells the behavior of that time. Since change worker-browsers, Joshu sets neither value for Hermes on Browser Use Cloud, and Hermes gets each address from the browser provider `joshu`.

| Piece | Behavior |
|-------|----------|
| **`POST /api/browser/ensure`** ([`server.ts`](../src/server.ts), localhost only) | Cloud: `ensureLiveCloudBrowser()` in [`cloudBrowser.ts`](../src/cloudBrowser.ts) — trust a session that answered a CDP probe in the last **30s**; else probe `${cdpUrl}/json/version` (3s); if missing/dead → control-plane **ensure** (CP checks Browser Use, recreates on the same profile). For a conversation with the owner, returns `{ ok, backend: "cloud", session: "", cdpUrl, generation }`, or **502 `browser_unavailable`**. For a worker or a run of a Hermes cron job, the route starts the worker browser of the caller through the control plane and returns `{ ok, backend: "cloud", session: "<name>", generation }`, or **409 `browser_busy`** when four worker browsers run, or **502 `browser_unavailable`**. Local backends: `{ backend: "local", cdpUrl: "" }`. Concurrent calls share one round trip. |
| **Hook of `joshu-runtime-guard`** ([`browser_guard.py`](../.hermes/plugins/joshu-runtime-guard/browser_guard.py)) | Before every `browser_exec`, `browser_cdp`, and `browser_dialog` call: call ensure with the Hermes task id, the Hermes session id, and the Kanban task id. When the generation of the browser of the caller changed, drop the browser sessions that Hermes cached in the process. On `browser_unavailable`, return a tool error telling the worker to retry once then `kanban_block("system: …")`. On `browser_busy`, tell the worker to wait and retry. On Browser Use Cloud, the hook does not set `BROWSER_CDP_URL`: Hermes gets each address from the browser provider `joshu`. |
| **Broker** | `kanban_block` reasons starting with **`system:`** classify as system blocks ([`blockCause.ts`](../src/realtimeGoals/blockCause.ts)) → bounded auto-recovery, never paged to the owner as a question. |
| **Skill** | [`joshu-browser-handoff`](../integrations/hermes/skills/browser/joshu-browser-handoff/SKILL.md) — *Browser down = system problem*: never inspect the box, change Hermes config, or curl local browser APIs. |
| **Terminal guard** | `hermes config set|edit|…` and writes to `~/.hermes/config.yaml`, `config.user.yaml`, and the other runtime files are blocked for the agent terminal and for `execute_code` scripts ([`terminal_guard.py`](../.hermes/plugins/joshu-runtime-guard/terminal_guard.py), [agent-safety.md](agent-safety.md#runtime-files-and-hermes-approval-prompts)). |

#### Stable CDP relay (cloud browser)

Every Browser Use session has its own CDP URL. `retargetBrowserCdp()` wrote the
new URL into Hermes config and restarted the gateway each time a session was
created — five restarts on the canary box on 2026-09-26, each landing on a live
voice turn or Kanban worker (api_server drains ~45 s, `/instance/health` 503).

With the relay, Hermes is configured once with `http://127.0.0.1:9333`
([`cdpRelay.ts`](../src/cdpRelay.ts), `JOSHU_CDP_RELAY_PORT`). The relay serves
`/json/*` from the current session (WebSocket URLs rewritten to the relay) and
pipes `/devtools/*` WebSockets to it. The relay uses only the session that runs
(`cloudBrowserRelayUpstream()`) and never starts a browser: with no session, it
answers 502, and the next Hermes browser tool call wakes the browser with
`POST /api/browser/ensure`. When the session changes, the relay closes client
sockets (1012) and bumps `generation`; `/api/browser/ensure` returns
`{ cdpUrl: <relay>, generation }` and the patched `browser_tool.py`
(`joshu_cloud_browser_ensure_v4`) drops cached CDP sessions on a new generation.
After an idle stop, the first ensure also returns `restarted` (the restart
notice), and the patched tool returns the error `browser_restarted` once; see
[session lifetime](technical-reference/shared-browser.md#session-lifetime-on-browser-use-cloud).
No config rewrite, no gateway restart. Joshu's own CDP use (live frame, window
fill) keeps the direct URL.

Independently, automatic gateway restarts (MCP catalog reload, LLM env sync,
takeover) now wait while Hermes turns are in flight or the owner is on a live
call, for up to 10 minutes (`deferGatewayRestartIfBusy` in
[`hermesApi.ts`](../src/hermesApi.ts)); the 30 s watchdog retries pending ones.

Tests: `npm run test:cdp-relay`, `npm run test:gateway-restart-guard`,
`npm run test:hermes-tool-patches`.

The old touch patch inserted its call right after each `def` line — inside `browser_snapshot`'s multi-line signature, a Python syntax error. The ensure patch inserts after the signature and docstring and removes those legacy lines on upgrade. It also adds a module-level `import requests`: upstream imports it only lazily, so the handoff-lock helper's `requests.get` raised `NameError` (swallowed) and the lock was silently off.

#### Cloud handoff page (phone) — live view and form overlay

**Zoom on a phone.** The owner can spread two fingers to enlarge the handoff page. The viewport of the page sets no largest scale, and the live view area has `touch-action: pinch-zoom`, so one finger still goes to the remote page. On Browser Use Cloud, a pinch that starts inside the live view goes to the Browser Use viewer first.

Fixes from the same canary-box session (AA passenger-details checkout, 2026-09-24):

| Symptom | Cause | Fix |
|---------|-------|-----|
| Live view says **"browser unavailable"** | [`cloud-live-frame.js`](../public/cloud-live-frame.js) built the poll URL with `new URL(path, location.origin)`, dropping the `/joshu/` base whenever the path had a query (the handoff token) → `/api/browser/live-frame` 404. jWeb's query-less path also never sent `viewer=active`. | Resolve against `document.baseURI`; always add `viewer=active` for visible/interactive viewers. |
| Live view **blanks and reloads every ~15s** | [`handoff.js`](../public/handoff.js) `maybeWarm()` judged readiness by the health of local Chromium, which always reads "not running" on cloud boxes, so the 8s status loop re-called `connectLive()` → a new iframe (and a leaked poller) each time. | Skip the local browser warm in cloud mode; mount the cloud frame once (it reloads itself only when Browser Use starts a new `browserId`). |
| Overlay status shows **`handoff_token_required`** | `getJson()` appended `?t=…` to `form-fields?fast=1` → `?fast=1?t=…`, so the fast scan had no token. | `withToken()` appends with `&` when the path already has a query. |
| Overlay **dropdowns truncated** (DOB year stopped at 2004, countries at "Belgium") | Field catalog kept ≤24 `<option>`s per select ([`chromiumSession.ts`](../src/chromiumSession.ts) `scanFrame`). | `MAX_SELECT_OPTIONS = 300` (the LLM labeler still trims to 12). Select fill uses the native `HTMLSelectElement` value setter so framework trackers see the change. |

**Native `<select>` in the live picture:** tapping a page dropdown inside the Browser Use iframe may show nothing — Chrome draws native select popups outside the streamed page surface. Owners pick values in the **form overlay** and tap **Fill**.

#### Tuning and ops

| Goal | Action |
|------|--------|
| More headroom for long runs | Raise **`CLOUD_BROWSER_IDLE_TIMEOUT_MS`** on the box (e.g. 600000–900000). Fleet default matches `BROWSER_IDLE_TIMEOUT_MS=300000` from control-plane provision. |
| Force stop now | Inside `joshu-stack`: `stopCloudBrowser("shutdown")` (CP POST stop). Clear pending handoffs; close visible jWeb browser panes. |
| Verify CP state | CP GET `/api/instances/browser-use/browsers` → `404 browser_not_running` when stopped. |
| Guard drift | The browser guards are hooks of plugin `joshu-runtime-guard`, so a Hermes pin bump does not drop them. Check: `hermes plugins list` in the container shows `joshu-runtime-guard` enabled. |
| Tests | `npm run test:cloud-browser-lifecycle`, `npm run test:browser-handoff`, `npm run test:runtime-guard-plugin`, `npm run test:cdp-relay` |

#### Possible follow-ups (not implemented)

- Tie `busy()` to **active Hermes / kanban run** (not only last `browser_*` + 120s).
- Align Hermes activity grace with idle timeout (e.g. both 5–10 min).
- Touch on **any** tool during a browser-tagged kanban task, not only `browser_*`.
- Control-plane stop on deprovision / stale-browser cron (fleet-wide orphan sweep).

## Chromium CDP (shared browser)

Local `scripts/ensure-camofox-container.sh` starts **one headed Chromium** (`joshu-chromium-cdp:local`). The container publishes two ports on localhost only: CDP `http://127.0.0.1:9222` and the health port `:9377` of the Chromium supervisor (`CAMOFOX_URL`). Chrome 136+ binds DevTools to container localhost, so the supervisor ([`browser/chromium/supervisor.mjs`](../browser/chromium/supervisor.mjs)) proxies `0.0.0.0:9222` to that socket. On a box, `vps-start.sh` starts the same supervisor in the stack container through `/opt/browser/entrypoint.sh`.

Joshu drives that browser with Playwright `connectOverCDP` when `BROWSER_CDP_URL` is set (`scripts/dev-arozos.sh` and `vps-start.sh` export it). Form scan, fill, and paste run in the page. See [Why Hermes `browser.backend` is off](#why-hermes-browserbackend-is-off) for how the agent drives the same page.

Decodo is unchanged: the container gets `PROXY_*` (`PROXY_HOST=us.decodo.com`, `PROXY_PORTS=10001-10010`, country `us`). When credentials are set, `supervisor.mjs` runs a localhost auth-inject proxy (`127.0.0.1:8877`, [`localProxy.mjs`](../browser/chromium/localProxy.mjs)) and points Chromium at it with `--proxy-server`. Raw CDP clients never see Decodo's `Proxy-Authorization`. Health on `:9377` reports `proxyPort` and `localProxyPort`.

**Port rotation.** A CONNECT that is not HTTP 200, times out, or drops tries the next `PROXY_PORTS` entry before Chrome is told the tunnel failed. Chromium stays on `127.0.0.1:8877`, so the tab and its cookies survive the switch. A tab already showing Chrome's error page (`chrome-error://chromewebdata/`, body `ERR_TUNNEL_CONNECTION_FAILED` or "This site can't be reached") is reloaded on the next port, up to three times. `POST /rotate-proxy` only relaunches Chromium when the upstream address was passed straight to the browser. With the local proxy it only advances `proxyPort`. Joshu's own `goto` treats that error the same way and reloads instead of killing Chrome.

**Startup probe.** Before launch, the supervisor CONNECTs to `probe.example:443` on each port. Decodo often answers that name with `502`, so every port looks unhealthy, the log says `no healthy upstream port found; launching anyway`, and the browser still starts. The first real site CONNECT then rotates. `proxyPort` in `/health` is the port after that rotation, not proof that the probe passed.

**What a tunnel error costs.** The handoff viewer is the live tab. `ERR_TUNNEL_CONNECTION_FAILED` means the checkout never loaded; the address bar host is only Chrome's error title. After the proxy recovers, a reload requests that URL again. An airline cart does not come back; the site usually returns its search form. Restarting `supervisor.mjs` starts a new profile under `/tmp/playwright_chromiumdev_profile-*`, so cookies die even if the proxy is healthy.

These files live in the image's `/opt/browser` layer. A hotpatch there is lost when the container is recreated. `vps-start.sh` copies `/opt/joshu/hotfix/browser` only when `/opt/browser/entrypoint.sh` is missing, which it is not on a box that already booted Chromium. Image `0.1.46` does not contain the rotation above.

**Viewer shape.** The CDP screencast is not locked to 4:3. jWeb fills its pane and the phone handoff fills the picture above the form. Each viewer sends that box over the screencast socket (`{type:"viewport"}`). [`viewportForBox`](../src/browserViewport.ts) turns it into a browser size whose area stays near **1024×768**. A tall phone becomes a portrait viewport; a wide jWeb pane becomes landscape. There is one Chromium, so the last viewer to resize wins. `VNC_RESOLUTION` sets the Xvfb screen size. [`entrypoint.sh`](../browser/chromium/entrypoint.sh) uses `1600x1600` when `VNC_RESOLUTION` is unset, so a portrait window has room. `vps-start.sh` and `ensure-camofox-container.sh` pass `1024x768` when `VNC_RESOLUTION` is unset. An existing box keeps the resolution it was created with until the browser process starts again.

**Browser agent Python.** `browser-use` is installed in the 3.12 venv (`/opt/browser/venv/lib/python3.12/site-packages`). The venv's plain `python` can be a 3.13 symlink, and that interpreter cannot import `browser-use` (`No module named 'browser_use'`, `browser_task` returns 502, agent phase `error`). [`entrypoint.sh`](../browser/chromium/entrypoint.sh) starts the sidecar with `python3.12` when that binary exists. A task error with that message means the running agent is on the wrong interpreter; restart it with `/opt/browser/venv/bin/python3.12`, not `python`.

**Handoff form fields.** The overlay scans inputs inside open shadow roots. A control that is 1×0 is still included when its custom-element host is visibly sized (Alaska `mbx-auro-input` / `mbx-auro-select`). Fill writes the host's `value` as well as the inner control, because the picture follows the host. The overlay does not rebuild while the owner has typed, so a page-key poll cannot wipe the form. "I'm done" marks the handoff complete and, if the record has no `sms:` session, continues on the owner phone from Telephone settings. A kanban worker often mints the handoff without `hermesSessionKey`.

**Image without Chromium.** When the image has no `/opt/browser/entrypoint.sh`, `vps-start.sh` copies it from the hotfix bundle `/opt/joshu/hotfix/browser` if the bundle is there. When the image has no `chromium` binary, `vps-start.sh` installs `chromium` and `xvfb` with `apt-get`. When Browser Use Cloud is off and either is still missing, `vps-start.sh` logs `no shared browser` and starts no local browser.

## Hermes and the live view

Hermes and the live view in jWeb are **parallel paths into the same Chromium page**, not the
same pipeline:

- **The agent** drives the page over CDP. On local Chromium, the agent uses
  `browser_task`, a sidecar that drives the page over CDP. On Browser Use Cloud,
  the Hermes `browser_*` tools attach to the CDP relay. Neither path goes through
  the pixels of the live view. The section below tells why `browser.backend` is off.
- **jWeb / mobile handoff** is the human view: the live view. On local Chromium,
  the live view is the CDP screencast ([`src/browserScreencast.ts`](../src/browserScreencast.ts),
  [`public/screencast-client.js`](../public/screencast-client.js)). Clicks, wheel,
  and keys go back over the screencast socket as CDP input events. On Browser Use
  Cloud, the live view is the Browser Use iframe ([`public/cloud-live-frame.js`](../public/cloud-live-frame.js)),
  which shows the active page that [`src/cloudBrowserActivePage.ts`](../src/cloudBrowserActivePage.ts) sets.
  jWeb asks `/api/browser/live-frame?chrome=1` and gets the browser chrome of Browser Use
  (`ui=true`): the tab strip, back, forward, reload, and the address bar. So the owner sees a tab
  that a page opens (for example the 2-factor page of a Slack sign-in) and can switch to it.
  jWeb hides its own address bar in that mode (`body.live-browser-chrome`); the buttons
  **Paste** and **Copy** stay. The phone handoff page keeps `ui=false` (page only).
- Shared-tab contract: Joshu and Hermes both use the existing page. Extra tabs
  are closed unless they are a sign-in popup. On Browser Use Cloud, only a
  conversation with the owner uses the shared browser, and a worker uses its own
  worker browser. Handoff lock and the browser write
  gate live in [`browser_guard.py`](../.hermes/plugins/joshu-runtime-guard/browser_guard.py).
- Same-tab shim: Joshu puts a script in each page (`installHitlShim` in
  [`src/chromiumSession.ts`](../src/chromiumSession.ts)) that loads
  `target="_blank"` links and `window.open` calls in the same tab. The one
  exception is a `window.open` to an identity provider (the URL parts in
  `OAUTH_POPUP_URL_MARKERS`). That call opens a real sign-in popup, because Google,
  Microsoft, GitHub, and Apple send the sign-in result to `window.opener`. See
  [Sign-in popups on Chromium and Browser Use Cloud](#sign-in-popups-on-chromium-and-browser-use-cloud).

A faster live view helps humans. It does not speed up Hermes tool calls.

## Why Hermes `browser.backend` is off

Hermes [Browser Use mode](https://hermes-agent.nousresearch.com/docs/user-guide/features/browser#browser-use-mode-default)
is one `browser_exec` tool: the Hermes model writes Python and the CLI runs it,
often in Hermes's own browser. Joshu does not use that mode.

On local Chromium, `BROWSER_CDP_URL` is set, and Joshu writes `browser.backend: "off"` and
`browser.cdp_url` to the Hermes config. On local Chromium, Joshu also drops the
Hermes `browser` toolset. Web work is `browser_task`, which calls a sidecar
(`browser/chromium/agent-service.py`) running the browser-use **Agent** class
against that same CDP Chromium. The model is `ChatBrowserUse`. Fleet boxes send
those completions to the control-plane relay (`BROWSER_USE_LLM_URL`); the `bu_`
key stays on the control plane. On Browser Use Cloud, the sidecar does not run.
Joshu keeps the Hermes `browser` toolset, writes `browser.cloud_provider: joshu`
and `browser.inactivity_timeout: 300`, and writes no CDP address for Hermes,
because a CDP address wins over a browser provider. Hermes then asks the
browser provider of plugin `joshu-runtime-guard` for the browser of each
session: the shared browser for a conversation with the owner, and a worker
browser for a worker. jWeb and the
handoff page watch the tab with the live view. Xvfb remains so local Chromium
has a screen.

That Hermes default is the wrong driver for this stack:

- **One window.** With no cloud provider and no `/browser connect`, Browser Use
  mode launches Hermes's own Chromium and closes it after
  `browser.inactivity_timeout` (120s in the Joshu Hermes config). A `session`
  name starts another browser. The phone live view shows one long-lived headed
  Chromium, with Decodo set at launch. Hermes has to drive that process.
- **The lock is a split between tools.** While a handoff is pending,
  `browser_snapshot` still works and navigate, click, type, press, and back are
  refused. `browser_exec` is one Python call that can look and click, so the
  lock of the old Hermes patch could not express that split.

Older Hermes checkouts ignore an unknown `backend` key and already expose the
built-in tools. Writing `off` keeps a newer Hermes on those tools.

## Current shape

- **`npm run dev:arozos`** mirrors production topology locally: local Chromium
  (`scripts/ensure-camofox-container.sh`), optional Hindsight, source-built
  ArozOS, Joshu on loopback at `/joshu`, ArozOS public on `127.0.0.1:8787`.
- **`arozos/subservice/joshu/`** — jWeb module; `start.sh` runs
  `scripts/aroz-subproxy.mjs` to reverse-proxy `/joshu/*` to Joshu on `8788`.
- Plugin **`joshu-runtime-guard`** (`.hermes/plugins/joshu-runtime-guard/`)
  holds the browser guards and the terminal mail and secrets guards as Hermes
  hooks.
- Pin in [`deploy/RELEASE.json`](../deploy/RELEASE.json): **`hermesRef`**, the
  Hermes Agent git SHA. Sync the Dockerfile default with
  `npm run vps:sync-hermes-pin` (runs in `vps:predeploy`).

Desktop shortcuts: [`arozos-desktop-shortcuts.md`](arozos-desktop-shortcuts.md).

### jWeb UI (URL bar + identity bubble)

jWeb is **browser-first**: a full-width live view, no legacy Hermes run sidebar.

| UI | Role |
| --- | --- |
| **URL bar** (browser chrome) | `POST /joshu/api/camofox/navigate` → Playwright `ensureTab(url, { navigateExisting: true })`. Press Enter to load the address. Use this for addresses — **not** **Paste** (that targets page inputs via insert-text, not the address bar). Hidden on Browser Use Cloud, where Browser Use shows its own address bar. |
| **Paste** and **Copy** (header) | **Paste** reads the clipboard of the owner's computer and sends the text to the focused field of the page (`insert-text`). **Copy** reads the selection of the page (`copy-selection`) and writes it to the clipboard of the owner's computer. Both work on local Chromium and on Browser Use Cloud. |
| **Status** (header) | One of "Live", "Starting", "Reconnecting", "View only", and "Not available". jWeb connects the live view again by itself when the connection drops. |
| **Settings** | The status of the shared browser in one sentence, and **Restart browser** with a confirm. |
| **Identity bubble** (`public/jchat-bubble.js`) | Chat Head FAB from `GET /joshu/api/instance/identity`; click posts `joshu:toggle-jchat-docked` to the ArozOS desktop (same docked jChat as the taskbar avatar). Closed by default — no embedded iframe. |

Status poll updates the URL bar from `lastBrowserUrl` unless the owner is editing it.

## Mobile owner browser handoff

When the agent has **staged a sensitive or owner-only step** (payment, login, 2FA, irreversible
confirm, etc.) in the shared browser tab, use **`browser_handoff_request`** (Hermes plugin
`joshu-browser-handoff`) to share a link for the box owner to take over on their phone.

| Step | Who | Action |
|------|-----|--------|
| 1 | Agent | `browser_navigate` to the staged handoff page in shared tab |
| 2 | Agent | `browser_handoff_request(instructions=…)` → returns `https://{slug}.box.joshu.me/joshu/handoff/{id}` |
| 3 | Owner | Opens link on phone → **signs in with box username/password** (even if already on the desktop) → instructions + live view. Password fields have a **show/hide** eye toggle ([`public/handoff-password-toggle.js`](../public/handoff-password-toggle.js)). |
| 4 | Owner | Types in native fields (Fill stays disabled until something is typed), or **More Options** for Scan / paste; taps **I'm done** when finished |
| 5 | Agent | Poll `browser_handoff_status` → `completed`, then `browser_snapshot` to verify. Field `message` says in plain words whether the staged page is still there. |
| 5b (SMS) | Joshu | After **I'm done**, `deliverSmsHandoffContinuation` waits 20s, runs a Hermes turn on the current `sms:` session of the owner, and texts the owner the assistant reply (never `nylas_send_message`). A system message of the turn gives the handoff brief, the staged page, the objective of the realtime goal, and the title and body of the Kanban task of the handoff ([shared browser technical reference](technical-reference/shared-browser.md#sms-continuation-after-a-browser-handoff)) |

**Session continuity:** handoff pins the staged page: the visible tab, which is the tab in front, and not the first tab, which can be a page that an earlier task left open. While the handoff is pending, the handoff page, the form overlay, and the agent act on the pinned page ([technical reference](technical-reference/shared-browser.md#the-staged-page-and-the-owner-sign-of-a-browser-handoff)). The handoff record keeps the staged `pageUrl`. While the handoff is pending, the pinned URL replaces `CAMOFOX_START_URL` as the bootstrap URL. The handoff page sends a **heartbeat** every 20s. The heartbeat keeps the shared browser alive, opens the pinned URL again when the shared browser has no tab, and extends link expiry on owner activity (capped at **3 h** from create). Do not navigate away or restart the shared browser during a pending handoff.

**Timeouts:** initial link TTL **45 min**; each heartbeat adds **15 min** to `expiresAt` up to
**`HANDOFF_MAX_TTL_MS`** (default 3 h). A pending handoff that the owner has not opened keeps
Browser Use Cloud alive until the link expires. After the owner opened it,
**`HANDOFF_OWNER_ACTIVITY_MS`** (default 10 min) controls how long a pending handoff keeps Browser Use
Cloud alive after the owner leaves — agent lock is unchanged until complete/cancel/expiry.

**Only the owner ends a handoff:** the owner taps **I'm done** on the mobile link, or writes to the
companion that they are done, and the companion calls **`browser_handoff_complete`**. Joshu refuses that
call with `owner_not_confirmed` unless a message of the owner started the turn after the handoff was
made. A handoff that shows the wrong page ends with **`browser_handoff_cancel`**. The SMS preflight
(`ownerHandoffConfirm.ts`) completes a pending handoff of the same SMS session before the agent's turn,
but since Hermes v0.23 the session keys do not match, so the owner SMS reaches the companion as a turn.

**SMS continuation:** [`src/browserHandoff/smsContinue.ts`](../src/browserHandoff/smsContinue.ts) must use the **Joshu process singleton** `HermesApiRunner` from [`src/server.ts`](../src/server.ts) (passed through [`registerBrowserHandoffRoutes`](../src/browserHandoff/routes.ts)). Do **not** construct a second `HermesApiRunner` in the handoff path — an orphan runner sees a healthy `:8642` but does not own `this.gateway`, so `ensureApiServer()` logs `replacing existing Hermes gateway with current process env`, SIGTERMs the live gateway, and the in-flight chat stream aborts with **`terminated`**.

**No secrets by text:** the companion never asks the owner to send a password, passcode, PIN, recovery code, or one-time code by SMS, chat, email, or voice. It stages the page and makes a browser handoff instead (section "Never ask the owner to send a secret" of the skill).

Skill: [`integrations/hermes/skills/browser/joshu-browser-handoff/SKILL.md`](../integrations/hermes/skills/browser/joshu-browser-handoff/SKILL.md).

**Implementation:** [`src/browserHandoff/`](../src/browserHandoff/) (store + APIs), mobile shell [`public/handoff.js`](../public/handoff.js) + [`public/handoff-shell.css`](../public/handoff-shell.css) served at `GET /joshu/handoff/:id?t=&exp=`, Hermes plugin [`.hermes/plugins/joshu-browser-handoff/`](../.hermes/plugins/joshu-browser-handoff/), lock hook [`browser_guard.py`](../.hermes/plugins/joshu-runtime-guard/browser_guard.py).

**Auth:** the signed `t`/`exp` query is a capability token (proves the SMS link). Opening the
link always shows a **Joshu sign-in gate** (box username + password checked against ArozOS
`/system/auth/login`). An existing desktop session cookie is **not** enough — HITL re-prompts
every time. Success sets an HttpOnly `joshu_handoff_auth` cookie for that handoff id. Direct
localhost (no proxy headers) skips the gate for Hermes/tests. Caddy `/joshu/*` does **not** go
through ArozOS auth, so Joshu must enforce this itself.

### Mobile overlay (native fields + live view on top)

The live view is a picture of the page, so the phone OS does not open a keyboard for inputs in
the remote page. The handoff page puts the **live view in the remaining viewport** (header is a
compact logo + brief) and a **native field panel below**. Type in the native fields, not in the
inputs of the remote page.

1. Joshu scans the shared browser page with Playwright over CDP (`GET /joshu/api/browser-handoff/:id/form-fields`) — frames + shadow DOM.
2. A Joshu-side JSON LLM call **labels fields and picks Continue / Sign in** from a **sanitized
   catalog** (ids, types, placeholders, button text). Live values and owner overlay input never
   go to the model, Hermes, or Langfuse.
3. The owner types in real `<input>`s (keyboard works). **Fill fields** stays disabled until
   they edit a field.
4. **Fill and continue** posts values to `POST /joshu/api/browser-handoff/:id/fill-form`. Joshu
   fills the page over CDP (native setter + click by catalog button id). No AI on this path.
   When the fill holds a username and one sign-in password, the answer of the route names the
   website and the username, and the page asks whether to save the login
   ([saved logins](technical-reference/saved-logins.md)).
5. The overlay **auto-rescans** when the remote URL or field shape changes (poll `page-key`, no LLM).
   **Scan fields** lives under **More Options** as a manual override. **I'm done** is bottom-right.

Fallback: **More Options** also has paste-into-focused-field for CAPTCHA / custom widgets. Heuristic labels
are used if OpenRouter is down.

## Clipboard and page actions

jWeb and the handoff page do not send clipboard text through the live view. They call Joshu APIs,
and Joshu acts on the shared browser page over CDP:

| Action | UI | Joshu API | Shared browser (CDP) |
|--------|----|-----------|----------------------|
| Navigate to URL | **URL bar**, Enter key | `POST /joshu/api/camofox/navigate` | Playwright navigate on shared HITL tab |
| Paste into focused field | **Paste** (jWeb), **Paste into field** (handoff page) | `POST /joshu/api/camofox/insert-text` | Insert text at the caret of the focused control |
| Overlay scan (handoff) | **More Options → Scan fields** (auto on page change) | `GET /joshu/api/browser-handoff/:id/form-fields` | Form scan in the page + Joshu LLM labels |
| Overlay page watch | (poll) | `GET /joshu/api/browser-handoff/:id/page-key` | Playwright evaluate — URL + control shape, no stamps |
| Overlay fill (handoff) | **Fill and continue** | `POST /joshu/api/browser-handoff/:id/fill-form` | Fill in the page (no LLM) |
| Copy selection / focused field | **Copy** (jWeb), **Copy from browser** (handoff page) | `POST /joshu/api/camofox/copy-selection` | Read the selection or the focused field |
| Scroll / page keys | (API only) | `POST /joshu/api/camofox/scroll` | Playwright scroll, or a key press when the body has `key` |

jWeb has no clipboard bar. **Paste** and **Copy** use the clipboard of the owner's computer
directly ([`public/jweb-clipboard.js`](../public/jweb-clipboard.js)). When the browser of the owner
refuses clipboard access, jWeb shows a one-line box: the owner pastes into the box with the keys,
and jWeb sends the text to the page and hides the box. On local Chromium, the paste keys and the
copy keys do the same as the buttons while the live view has the focus.

The handoff page keeps its clipboard bar. Its textarea is the path for a phone: paste
into the textarea, then tap **Paste into field**.

Wiring: jWeb connects its two buttons in [`public/app.js`](../public/app.js) with
[`public/jweb-clipboard.js`](../public/jweb-clipboard.js). The handoff page gives `pasteViaApi`,
`copyViaApi`, and its clipboard bar to [`public/screencast-client.js`](../public/screencast-client.js)
from [`public/handoff.js`](../public/handoff.js).

Live-box UI hotpatch: `public/` is image-baked — after recreate, `docker cp` the changed HTML/JS into `/opt/joshu/public/` or wait for the next image bake. Lane table: `vps-sandbox/hotpatch-running-box.md`.

## Warm the shared browser

Local Chromium has no idle shutdown. `BROWSER_IDLE_TIMEOUT_MS` is only the fallback of
`CLOUD_BROWSER_IDLE_TIMEOUT_MS` (see [Browser Use Cloud idle policy](#browser-use-cloud-idle-policy-fleet)).

| Knob | Default | Why |
|------|---------|-----|
| `CAMOFOX_START_URL` | `https://joshu.me/` | Default jWeb home on warm |
| jWeb UI | `fit-viewport` when the health of the shared browser shows no tab | Auto-warm on open |
| Agent / EA | `POST /joshu/api/camofox/warm` | Same bootstrap as fit-viewport **without** viewport resize; on Browser Use Cloud it also starts the cloud browser |

Agents call `POST /joshu/api/camofox/warm` before the first navigate on a cold browser. The EA
scheduling skill documents a **2-navigate retry budget** then email fallback — do not loop
Calendly submits.

## Slack connect drives the shared browser

**Connect Slack** in the Safety app uses the shared browser for the steps on api.slack.com that have no Slack API: the configuration token and the app token ([safety-settings-arozos-app.md — Slack chat](safety-settings-arozos-app.md#slack-chat-with-the-companion)). Fixed code in the Joshu API drives the page with Playwright (`withPage` on `CamofoxSessionCoordinator`, steps in `src/slackConnect/browserSteps.ts`), not the companion and not a model. The owner signs in and clicks **Allow** in jWeb.

- Before a run starts, the Joshu API refuses while a browser handoff is pending, and pauses the browser-use agent when it runs. The agent stays paused after the run.
- The code clicks by role and visible name. It finds tokens by pattern in the page text, `input` values, and `value` / `data-clipboard-text` attributes, and uses only a token that was not there before the click. `api.slack.com/apps` shows the configuration token only behind **Copy access token**, so the code puts a copy catcher in the page (it wraps `document.execCommand("copy")` and `navigator.clipboard.writeText`, and writes nothing to the clipboard) and clicks that button. When a button is missing, the card in the Safety app tells the owner which button to click in jWeb.
- After the sign-in, Slack shows `docs.slack.dev`; the code opens `api.slack.com/apps` again. The app settings page is `app.slack.com/app-settings/<team>/<app>/general`.
- Slack blocks datacenter IP addresses, so the steps work on local Chromium only with the residential proxy (`PROXY_*`). Browser Use Cloud uses its own proxy. On Browser Use Cloud, each step also keeps the cloud browser awake.
- The local Chromium profile is temporary: a restart of the stack container signs the owner out of Slack. Slack connect needs the sign-in only during the run.

## `CAMOFOX_START_URL` / `about:blank`

- VPS default is **`https://joshu.me/`**.
- Joshu `normalizeHttpUrl` accepts `about:blank`; bootstrap does **not** navigate
  an existing non-blank tab unless `navigateExisting` is set.
- Status polling must **not** call `ensureTab(START_URL)` on every tick (that
  used to reset users mid-session).

Per-box overrides (Slack apps URL, etc.) belong in `instance.env` — do not
hardcode customer sites in AGPL sources.

## Troubleshooting

When the live view is blank, read the health of the Chromium supervisor (`curl -s "$CAMOFOX_URL/health"`, port `9377`). The fields `browserRunning`, `browserConnected`, `activeTabs`, `proxyPort`, and `localProxyPort` tell the state of local Chromium.

### Ports and URLs (local `npm run dev:arozos`)

| URL | What it is |
|-----|------------|
| `http://127.0.0.1:8788/joshu/...` | Joshu Express **directly** (always works if Joshu is up) |
| `http://127.0.0.1:8787/...` | ArozOS public desktop only |
| `http://127.0.0.1:8787/joshu/...` | Joshu **only** when the **jWeb** subservice is registered and running |
| `http://127.0.0.1:9222` | CDP of local Chromium (`chrome://inspect`, `/json/list`) |
| `http://127.0.0.1:9377/health` | Health of the Chromium supervisor (`CAMOFOX_URL`) |

If `8787/joshu/*` returns ArozOS **404**: check boot logs for
`[Subservice] Subservice Registered: jWeb`; remove
`.local/arozos-data/subservice/joshu/.disabled` if present.

### Sign-in popups on Chromium and Browser Use Cloud

**Symptom:** on a site with "Sign in with Google" (for example x.com), the
Google page loads in the same tab as the site and stays blank. The browser
has one tab, and the site is no longer in that tab.

**Cause:** before shim version 3, the same-tab shim replaced `window.open` with
`location.href = url` for every URL. Google Identity Services opens
`accounts.google.com/gsi/select?…&ux_mode=popup` with `window.open` and sends the
credential to `window.opener`. In the same tab, `window.opener` is `null`, so the
Google page cannot finish.

**Fix (shim version 3):** the same-tab shim saves the browser's own
`window.open` in `window.__hitlNativeOpen` and calls it when the URL contains a
part from `OAUTH_POPUP_URL_MARKERS`. The sign-in popup opens as a second page,
and `closeOtherTabs` does not close pages while a sign-in popup is open. A page
that was open during an upgrade keeps the old shim until the page navigates.

**Active page on Browser Use Cloud:** the Browser Use live view shows the active
page. Browser Use changes the active page only on CDP `Target.activateTarget`.
Browser Use does not change the active page when a page opens or closes, and
when the active page closes, the live view shows a blank picture. The Browser
Use documentation does not describe this behavior; a test on a box in October
2026 found it. `src/cloudBrowserActivePage.ts` keeps one browser WebSocket open
for each session (started by the `onCdp` hook, stopped by `stopCloudBrowser`)
and sets the active page with two rules:

1. A new page with an opener (a sign-in popup) becomes the active page.
2. When the active page closes, the opener of the closed page becomes the
   active page. If the opener is closed too, the newest open page becomes the
   active page.

The live view keeps `ui=false`, so the owner does not see the Browser Use tab
bar and does not need it. The module does not count as a viewer for the idle
stop of the cloud browser.

**Local Chromium:** the CDP screencast shows the last page of `/json/list`.
Chrome lists the newest page first, so the CDP screencast can show the opener
while a sign-in popup is open. The active page module does not change the CDP
screencast.

**What the owner can expect on a site:**

- A site can refuse the first "Sign in with Google" in a new browser session.
  For example, x.com showed "Something went wrong" on the first try and accepted
  the second try. Click "Sign in with Google" again.
- A passkey cannot work in the Browser Use browser. When the site asks for a
  second factor, pick a code, an authenticator app, or SMS.

**Diagnose:** list the pages with `curl -s http://127.0.0.1:9333/json/list` in
the stack container (Browser Use Cloud) or `:9222` (local Chromium). Read the
history of the tab with CDP `Page.getNavigationHistory`: an IdP URL with
`ux_mode=popup` and transition `link` in the same tab means the old shim. To see
the active page change, open the browser WebSocket of the relay (from
`/json/version`), send `Target.setDiscoverTargets {discover: true}`, and watch
`Target.targetCreated` (with `openerId`), `Target.targetDestroyed`, and
`BrowserUse.activeTargetChanged`. The stack log has one line
`[cloud-browser] active page <target id>` for each change that the module makes.

Tests: `npm run test:hitl-tab-shim`, `npm run test:cloud-browser-active-page`.

**502 page-key loop:** when `activeTabs: 0` but `browserRunning: true`, handoff
`maybeWarm` + heartbeat recreate the pinned tab via `fit-viewport` / `ensureTab`.

### Environment and scripts

| Variable / script | Role |
|-------------------|------|
| `VNC_RESOLUTION` | Xvfb screen size of local Chromium (apply at **container create**). See **Viewer shape** above for the defaults. Live screencast size is `viewportForBox`, not this screen |
| `CAMOFOX_VIEWPORT_WIDTH`, `CAMOFOX_VIEWPORT_HEIGHT` | Window size at Chromium launch and the viewport that bootstrap fits (default **1024×768**) |
| `CAMOFOX_START_URL` | Default tab URL when none exists (`https://joshu.me/`) |
| `CAMOFOX_URL` | Health URL of the Chromium supervisor (default `http://127.0.0.1:9377`) |
| `BROWSER_CDP_URL` | CDP endpoint of local Chromium (`http://127.0.0.1:9222`) |
| `BROWSER_IDLE_TIMEOUT_MS` | Fallback of `CLOUD_BROWSER_IDLE_TIMEOUT_MS`; default **`300000`**. No effect on local Chromium |
| `BROWSER_IDLE_TAB_MINUTES` | Local Chromium only: the supervisor points a tab at `about:blank` when its address has not changed for this many minutes, no browser handoff holds the browser, and the browser agent is not running (default **30**, `0` = off). An animated page in an idle tab otherwise keeps Chromium busy, because Chromium on Xvfb draws in software |
| `PROXY_*` / `PROXY_COUNTRY` | Residential egress for local Chromium (Decodo). Self-host: set in `.env` / `instance.env`. Fleet boxes get `PROXY_*` from the control plane at provision |
| `scripts/ensure-camofox-container.sh` | Create/start the local Chromium container (ports `9377` and `9222`) + wait for `/health` |
| `src/browserScreencast.ts`, `public/screencast-client.js` | Live view of local Chromium (CDP screencast, `/api/browser/screencast`) |
| `public/cloud-live-frame.js` | Live view of Browser Use Cloud (iframe, `/api/browser/live-frame`) |
| `src/cloudBrowserActivePage.ts` | Active page of the Browser Use live view: follows sign-in popups and returns to the opener |
| `POST /joshu/api/camofox/fit-viewport` | Bootstrap tab → fit the viewport of the shared browser |
| `POST /joshu/api/camofox/warm` | Same bootstrap as fit-viewport **without** viewport resize (agent / EA) |
| `POST /joshu/api/camofox/navigate` | jWeb URL bar — explicit Playwright navigation (`navigateExisting: true`) |
| `POST /joshu/api/camofox/insert-text` | Playwright paste into focused control |
| `POST /joshu/api/camofox/copy-selection` | Read selection or focused field |
| `POST /joshu/api/camofox/scroll` | Wheel / Arrow / Page keys via Playwright |
| `public/app.js` `layoutLetterboxedScreen` | Before a live view connects, jWeb letterboxes the empty pane at **4:3**. The CDP screencast and the Browser Use iframe fill the jWeb pane or the phone picture, and the browser viewport follows that shape at about **1024×768 pixels** (`viewportForBox`) |

**Requires:** Joshu `dist/server.js` from `npm run build:deploy` before
`vps:build-image`.

### Soft-restart caution

Joshu listens on `:8788`; Docker healthchecks that endpoint. `vps-start.sh` ends in `wait "${JOSHU_PID}"` under `set -e`, so the node process exiting makes pid 1 exit and Docker restarts the whole stack. That drops the Chromium profile and any staged checkout. Killing only
`node dist/server.js` without a fast relaunch can also fail health → **stack recreate**
(~5–7 min boot). Prefer an image bake over ad-hoc hotpatches. **`vps-start.sh` does not
respawn** killed background node processes — wait for `healthy` or restart the
container once.

**Do not** start a second `node dist/server.js` while `vps-start.sh` is still
booting — you get `EADDRINUSE :8788`, health fails, and the stack restart-loops
(validated on a fleet box 2026-08-21). Wait for `healthy` or recreate once and let
`vps-start` own the listen.

**`public/` on fleet:** [`deploy/docker-compose.yml`](../deploy/docker-compose.yml)
mounts no host `public/`. Handoff and live view assets come from the sandbox image.
An in-container `docker cp` is lost at the next recreate.

**jWeb browser restart must not leave Hermes down (validated on a fleet box, 2026-08-22):**
On local Chromium, `restartBrowser()` of jWeb POSTs `/joshu/api/camofox/restart` then `/joshu/api/hermes/reset`.
On Browser Use Cloud, `/joshu/api/camofox/restart` stops the shared browser and starts a new one,
answers `cloud: true`, and jWeb does not call `/joshu/api/hermes/reset`.
Reset used to SIGTERM the gateway and return. Instance health only **probes**
`:8642` (no 180s `ensureApiServer` on that route), so jChat/Slack/cron/phone
stayed dead. `HermesRunner.reset()` now stops then starts when auto-start is on;
a 30s watchdog also respawns a dead gateway.

### Live view layout

The CDP screencast fills the pane, and the browser viewport follows it. A wide jWeb frame or a tall phone frame is expected. The JPEG stays near 1024×768 pixels.

**Browser chrome visible but no live view (zero-height black strip):** `.workspace` is a column flex; `.browser-column` must be `flex: 1` (and `min-height: 0`) so `#browser-frame` of jWeb has a definite height. Dropping the old two-column grid without that rule collapses the pane.

### ArozOS float window

[`arozos/subservice/joshu/moduleInfo.json`](../arozos/subservice/joshu/moduleInfo.json)
`InitFWSize: [1024, 768]` matches the default `VNC_RESOLUTION` of `vps-start.sh`.
