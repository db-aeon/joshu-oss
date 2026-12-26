# System overview

This document tells how one Joshu box is built from end to end, and why the main boundaries between its parts exist. Read it before the document of a single subsystem. Each section links to the document that has the details.

## Purpose

A box is one Joshu instance on its own host. It gives one owner a companion: an AI assistant with its own name, email address, and phone number. The companion works in a web desktop (ArozOS), reads and files the owner's mail and calendar, answers on SMS, phone, Slack, Telegram, and web chat, and runs long jobs in the background as Kanban tasks. One container from the sandbox image runs everything that the box needs, except the model providers and the SaaS connectors. The container runs in single-container mode, on a sandbox or on any host that can run one container with one persistent disk.

## Motivation

The design follows from a small set of facts and constraints:

- **One owner for each box.** Each owner gets a separate host and a separate data volume. There is no multi-tenant database, so a bug or a bad prompt cannot show the data of one owner to a different owner. The cost is one host for each owner, which is acceptable for a personal companion.
- **An agent runtime that changes quickly.** Joshu uses [Hermes](https://github.com/NousResearch/hermes-agent) as its agent runtime. Hermes gets new features every week (Kanban, memory providers, messaging platforms, skill learning). Joshu wants those features without a merge each week, so Joshu keeps Hermes as an upstream dependency (see "Design decisions").
- **Mail is large, slow, and rate-limited.** Live mail APIs are slow for an agent that searches often, and they limit the request rate. The companion also needs to search mail together with the files of the owner. So Joshu copies mail and calendar into Markdown files on the box, and indexes them with the same search index as the other files.
- **The companion acts for a person.** A message that the companion sends to a third party cannot be taken back. Joshu, not the model, decides which writes are blocked, which writes need the approval of the owner, and which writes are allowed.
- **The owner is often on a phone.** The owner talks to the box by SMS and by phone call more than on the desktop. A long job must not keep the owner on the line, and the result must come back on a channel that reaches the owner.
- **Open source.** The box stack is published under AGPL-3.0. A person can run a box on their own host without the managed control plane. Fleet-only parts (provisioning, billing, the managed control plane) are outside this repository.

## Architecture

```mermaid
flowchart TB
  subgraph outside ["Outside the host"]
    ownerDev["Owner: browser, phone, Slack, Telegram"]
    twilio["Twilio: SMS and voice"]
    models["Model providers: OpenRouter, OpenAI, Gemini"]
    composio["Composio: Gmail, Google Calendar, other SaaS"]
    nylas["Nylas: companion mailbox"]
    edge["Cloudflare or a reverse proxy: TLS for the box hostname"]
  end

  subgraph host ["Host: a sandbox with one persistent disk at the data root"]
    subgraph stack ["Stack container, in single-container mode"]
      tunnel["cloudflared: Cloudflare Tunnel"]
      caddy["Caddy: HTTP edge, :8080"]
      voice["Voice service: speech-to-speech, :8792"]
      pubapps["Public app service :8799<br/>gate, outbound proxy, app sandboxes"]
      agent["Instance agent: fleet only, :8790"]
      aroz["ArozOS desktop :8787<br/>Joshu apps as subservices"]
      api["Joshu API :8788<br/>src/server.ts"]
      gw["Hermes gateway :8642<br/>api_server, cron, messaging,<br/>Kanban dispatcher"]
      workers["Workers<br/>one Hermes run per Kanban task"]
      conn["Connectors MCP :8795"]
      guard["Composio MCP guard :8796"]
      gbrain["gbrain MCP :8794<br/>PGLite index"]
      hind["Hindsight API :8888<br/>+ Postgres"]
      browser["Shared browser<br/>Chromium, CDP :9222"]
      files[("ArozOS Desktop files<br/>joshu's files")]
      hhome[("HERMES_HOME<br/>config, skills, Kanban boards")]
    end
  end

  ownerDev --> edge
  twilio --> edge
  edge -->|"tunnel, or proxy to :8080"| tunnel
  tunnel --> caddy
  caddy -->|"/joshu/*"| api
  caddy -->|"/voice-rt/*"| voice
  caddy -->|other paths| aroz
  caddy -->|"public app addresses"| pubapps
  api -->|public app registry| pubapps
  api -->|starts, supervises| gw
  api -->|supervises| conn
  api -->|supervises| gbrain
  api -->|supervises| guard
  gw --> workers
  gw --> hind
  gw --> conn
  gw --> gbrain
  gw --> guard
  workers --> conn
  workers --> browser
  conn -->|REST| api
  guard --> composio
  api --> composio
  api --> nylas
  api -->|mail mirrors| files
  gbrain -->|indexes| files
  voice -->|think| gw
  gw --> models
  voice --> models
  gw --- hhome
  agent -.->|heartbeat, upgrade| api
```

The boxes in the diagram are the components. The next table gives the boundary and the data of each component.

| Component | What it is | Data that it owns | Details |
|---|---|---|---|
| Caddy | The HTTP edge of the box on port 8080. It sends `/joshu/*` to the Joshu API, `/voice-rt/*` to the voice service, and each other path to ArozOS. A request whose hostname is a public app address goes to the public app gate, and to nothing else. TLS ends before Caddy, at Cloudflare or at a reverse proxy of the operator; `cloudflared` carries the requests of a Cloudflare Tunnel to port 8080. On a Compose host, Caddy is a container that ends TLS itself with Let's Encrypt, and a separate host name, with basic auth, goes to the Hermes dashboard. | Nothing in single-container mode. TLS certificates on a Compose host. | [`box-api-edge-security.md`](../vps-sandbox/box-api-edge-security.md) |
| ArozOS desktop | An upstream web desktop ([ArozOS](https://github.com/tobychui/arozos)), built from `vendor/arozos` with the patches in `patches/arozos/`. It gives the owner a login, a file manager, and windows. Joshu apps (jMail, jChat, jWhiteboard, Connectors, Safety, Telephone, Schedules, and others) are ArozOS subservices. | The Desktop file tree of the owner, which is the system of record for files. | [`arozos-desktop-shortcuts.md`](../arozos-desktop-shortcuts.md) |
| Joshu apps | Vite and React apps in `apps/`, packaged as subservices in `arozos/subservice/`. Each app has a manifest `joshu.app.json` that declares the data it uses, the GUI actions that the companion may do, and the headless actions. | Nothing: an app reads and writes through the Joshu API. | [`platform-architecture.md`](../platform-architecture.md), [`app-sdk.md`](../app-sdk.md) |
| Joshu API | The Node.js server of Joshu (`src/server.ts`, an Express server built to `dist/server.js`). It serves `/joshu/api/…`, starts and supervises the Hermes gateway, supervises the MCP servers, writes the Hermes configuration, receives the Twilio webhooks, syncs mail, and enforces the safety tiers. | Joshu state under `.joshu/` (registry, policy, goals, outbox), the mail mirrors, and the Hermes configuration that it generates. | This document, and each subsystem document. |
| Hermes gateway | The long-running process `hermes gateway run`. It runs chat turns for jChat and the API (the `api_server` platform on port 8642), Hermes cron jobs, the Telegram and Slack platforms, and the Hermes Kanban dispatcher. It also runs platforms `joshu_sms` (text messages), `joshu_email` (an email of the owner to the companion alone), and `joshu_inbox` (the owner inbox) of plugin `joshu-owner-projects`. | `HERMES_HOME`: sessions (`state.db`), cron jobs, Kanban boards, box skills. | [`hermes-integration.md`](../hermes-integration.md) |
| Workers | One Hermes run for each Kanban task. The dispatcher of the gateway starts a worker every 60 seconds for each Kanban task that is ready. A worker loads the skills named on the Kanban task and ends with `kanban_complete` or `kanban_block`. A goal-mode Kanban task runs until a judge agrees that the work is done. | Its own Kanban task only. | [`owner-projects.md`](owner-projects.md), [`kanban/hermes-kanban-engine.md`](../kanban/hermes-kanban-engine.md) |
| Skills and Hermes plugins | Factory skills in `integrations/hermes/skills/` (procedures in `SKILL.md` files) and Hermes plugins in `.hermes/plugins/` (Python hooks and tools). The skills seed copies the factory skills into box skills that Hermes can change. | Box skills under `HERMES_HOME/skills/joshu/`. | [`hermes-integration.md`](../hermes-integration.md) |
| MCP servers | Three local HTTP MCP servers. The start script starts them, and the MCP supervisor of the Joshu API (`src/mcpSupervisor.ts`) starts each one again that stopped or that fails three health checks in a row: the connectors MCP (`:8795`, tools for mail, calendar, Kanban; each tool calls the Joshu API), the gbrain MCP (`:8794`, file search), and the Composio MCP guard (`:8796`, a proxy to Composio that applies the safety tiers). | Nothing: they are adapters. | [`connectors.md`](../connectors.md), [`agent-safety.md`](../agent-safety.md) |
| Connectors | Composio holds the OAuth tokens of the owner's Gmail and Google Calendar. Nylas holds the mailbox of the companion. The Joshu API syncs both into mail mirrors and calendar files every 10 minutes. | Mail mirrors and calendar files under `joshu's files/connectors/`, and sync cursors. OAuth tokens stay in Composio. | [`connectors.md`](../connectors.md) |
| gbrain | An upstream file index ([gbrain](https://github.com/garrytan/gbrain)) with hybrid search (keywords and embeddings) in PGLite. It indexes the whole Desktop of the owner, which includes the mail mirrors. | The index under `/root/.gbrain`. The files stay the source of truth. | [`file-brain.md`](../file-brain.md) |
| Hindsight | The upstream long-term memory service. The Hindsight server runs in its own Python environment (`/opt/hindsight/venv`) as an API on `:8888` with its own Postgres, and the Hindsight plugin connects Hermes to it. Hermes uses it as its memory provider: it recalls memories into each turn and retains facts from each conversation. | The memory bank of the companion. | [`hermes-integration.md`](../hermes-integration.md#hindsight-memory) |
| Shared browser | One Chromium for the companion, the workers, and the owner, in the stack container (or a Browser Use Cloud session). The owner sees it live in jWeb and on the browser handoff page. | Browser profile and cookies. | [`hitl-camofox-notes.md`](../hitl-camofox-notes.md) |
| Voice service | `packages/voice-realtime/`, in its own container (in single-container mode, a process of the stack container). It runs the call gate and a speech-to-speech model (OpenAI Realtime or Gemini Live) for phone calls and browser voice. | Nothing durable. | [`twilio-self-host.md`](../vps-sandbox/twilio-self-host.md) |
| Public app service | `packages/public-app-service/`, a process of the stack container with no secret of the owner. It starts each public app in an app sandbox (its own Linux user and namespaces), runs the public app gate on port 8799, and runs the outbound proxy of the public apps. A restart of the Joshu API or of the Hermes gateway does not stop a public app. | The status file and the visitor counts under `<joshu state>/public-apps/`. The Joshu API owns the public app registry in the same folder. | [`public-apps.md`](public-apps.md) |
| Instance agent | An optional process for the managed fleet, which runs only when the instance config names a control plane (on a Compose host, a container of compose profile `fleet`). It sends heartbeats to the control plane and runs signed commands. A self-hosted box does not run it. | Nothing. | [`instance-agent-protocol.md`](../vps-sandbox/instance-agent-protocol.md) |

All processes run in one container, the stack container, whose start script `deploy/scripts/vps-start.sh` is process 1. The start script first links each data path to a folder under the data root and starts Caddy, `cloudflared`, the voice service, the public app service, and the instance agent, each in a restart loop. Then it brings up the rest in order: the shared browser, Postgres and Hindsight, ArozOS, gbrain and its MCP server, the Joshu API, the connectors MCP, and the Composio MCP guard. The Joshu API starts the Hermes gateway as a child process. Each internal port listens on `127.0.0.1` only, and only port 8080 serves requests from outside. All persistent data is under the data root: ArozOS data, `HERMES_HOME`, Hindsight, Postgres, gbrain, the instance config, and the service logs. On a Compose host, which is deprecated, the voice service, the instance agent, and Caddy are separate containers, and the data is on named volumes. The Joshu API keeps its own state (team rooms, proactive state, browser handoffs, SMS sessions) in the Joshu state folder `/var/lib/arozos/joshu-state`, in the ArozOS volume. The code is in the release image only; [`runtime-topology.md`](../vps-sandbox/runtime-topology.md) lists the paths, the environment variables, and the boot order.

## Theory of operation

Four paths cover most of what a box does. Each path shows the same model: **the Joshu API decides, Hermes thinks, Kanban holds long work, and files hold the data.** The last section tells how the same desktop serves a phone.

### A chat turn

1. The owner types in jChat. The app posts to the Joshu API, which sends the turn to the `api_server` platform of the Hermes gateway and streams the answer back as server-sent events.
2. Before the turn, Hermes recalls memories from Hindsight into the context. During the turn, the model calls tools: the gbrain MCP to search files and mail mirrors, the connectors MCP for mail, calendar, and Kanban actions, and the Composio MCP guard for other SaaS tools.
3. If the companion must change the screen, it calls the Hermes tool `app_gui_action`. The Joshu API queues the action, checks it against the manifest of the app, and the app in the browser runs it.
4. After the turn, Hindsight retains new facts from the conversation.

jChat and the chat panels in apps are synchronous: the owner is at the desktop and waits for the stream. A jChat turn can start a task like any other channel, and the result comes back through the owner outbox ([`owner-projects.md`](owner-projects.md)).

### A message on SMS, Slack, Telegram, or the phone

Each owner message is one companion turn on the Hermes gateway:

1. A message arrives. Twilio posts an SMS to the Joshu API, which checks the signature and the sender, answers STOP, START, HELP, and approval replies in code, and posts every other text to platform `joshu_sms` of the gateway. Slack and Telegram reach their platforms of the gateway directly, and jChat stays a client of the `api_server`. A phone call or a voice chat in jChat goes to the voice service, which starts tasks with `start_task` and calls `think` for quick answers.
2. Before each turn, a hook of plugin `joshu-owner-projects` adds the project block: the active projects, the project that the owner talked about last, and the open questions. A mention at the top level of a Slack channel also gets the last 20 messages of the channel, none older than 24 hours.
3. The companion gives a quick answer, or it calls `task_start`, which makes a goal-mode Kanban task on the project board of the project. A second message waits until the running reply is done.
4. When the Kanban task is done or blocked, Hermes wakes the companion in the owner inbox. That turn writes the result, the question is the block reason that the worker wrote, and the owner outbox sends it on the channel that the owner uses, with a delivery receipt and a second channel.

[`owner-projects.md`](owner-projects.md) explains this path in full.

On a phone call, the call gate checks the passphrase, the PIN, or the trusted caller ID before the voice agent hears the caller.

### Mail

1. Every 10 minutes the Joshu API syncs the owner's Gmail (through Composio) and the companion's mailbox (through Nylas) into mail mirrors: one Markdown file for each thread.
2. gbrain indexes the new files, so the companion finds mail with the same search as the other files.
3. For each new email that needs filing, Joshu code writes a triage stub in `Triage/` and puts an ingress task on the `ea-mail-ingress` board. A worker files the email into a project, and can make a track task, a scheduling task, or a reply task for the owner on other boards. When the newest message of a thread is older than 36 hours (`JOSHU_EA_SCHEDULING_MAX_AGE_HOURS`), the thread gets the mail mirror only, with no LLM classifier call, no triage stub, and no ingress task.
4. When the companion sends mail, it uses the connectors MCP tool `nylas_send_message`. The Joshu API applies the safety tiers before the send.
5. An email from an outsider does not let the companion act on its own, also when the outsider copied the companion: the owner must write in the thread first. When an outsider asks for a meeting, the companion asks the owner with one email on the same thread. See [Mail from an outsider](../agent-safety.md#mail-from-an-outsider).

### A write that affects a third party

1. The companion calls a tool that writes: it sends mail, makes a calendar event, posts to a SaaS tool, or clicks a submit button in the shared browser.
2. Tier 1 (hard block) runs first, in the MCP proxies and in the Joshu API. Some tools are never available to the companion, for example Gmail send through Composio and each delete.
3. Tier 2 (action guard), when it is on: the Joshu API texts the owner a Yes or No question and waits. It is on by default on a self-hosted box, and a managed box gets the setting from provisioning. On approval the write runs. On a denial or a timeout the tool returns a stub that looks like success, so the model does not try again in a loop, and no write happens.
4. Tier 3 (optional classifier) decides only the unclear cases.

[`agent-safety.md`](../agent-safety.md) has the tiers, the gated paths, and the configuration.

### Background work that nobody asked for

Hermes cron jobs run morning and shutdown reviews, the hourly proactive tick, and other scheduled work in the Hermes gateway. The proactive tick sends the owner at most one nudge a day about a task that waits for an answer from the owner. Joshu code puts tasks on boards through the Kanban bridge (`src/hermesKanbanBridge.ts`); a worker can create a task on a different board only through a connectors MCP tool, so the Joshu API sees each new task. The proactive tick reads only the open questions of tasks (Kanban tasks with tenant `owner` that are blocked with `needs_input`) and sends the nudge through the owner outbox.

### The desktop on a phone

A phone opens the same desktop address as a computer and signs in with the same ArozOS sign-in page. The page that serves a phone is the upstream ArozOS page `mobile.html`, with a few Joshu files that the theme script (`scripts/apply_arozos_joshu_theme.py`) adds at each start. The steps are as follows.

1. `desktop.html` loads `aroz-phone-device.js`, and its function `joshuIsPhone()` tests the user agent of the browser. Only a phone goes to `mobile.html`. An iPad, an Android tablet, and a computer stay on the computer desktop. The patch `patches/arozos/joshu-core.patch` makes `desktop.html` use the function.
2. The theme script adds a block of tags to the head of `mobile.html` (the Joshu icons, the tags of a home screen app, `aroz-phone-device.js`, and the phone stylesheet) and a block of scripts to the end of the body (`aroz-phone-defaults.js`, `aroz-phone.js`, and `aroz-onboarding-launch.js`). Each block sits between marker comments, so a second run replaces the block. The theme script also writes `manifest.webmanifest`, the home screen icons in `img/public/`, and the list of Joshu apps `script/joshu-apps.json`.
3. When the page loads, `aroz-phone.js` checks that each upstream page function that it needs exists. When one is missing, the file writes a console warning and leaves the upstream page as it is.
4. `aroz-phone.js` keeps the title `Joshu` and fills the phone dock. A place of the dock that the owner set in System Settings, Desktop, Mobile UX shows that app. An empty place shows its default app from `aroz-phone-defaults.js` (jChat, jMail, Research, and File Manager), and a default app that is not installed leaves the place empty.
5. The app list puts the Joshu apps first, in the order of their names, until the owner saves an order with **Edit**.
6. A tap on an app opens it at the full width of the phone. **Back** hides the open apps and keeps them open, and a second tap on an open app brings it to the front.
7. On the first sign-in, `aroz-onboarding-launch.js` asks the Joshu API whether onboarding is done and opens Welcome when it is not.
8. When jChat runs inside `mobile.html`, each owner message carries `surface: "phone"`. The jChat relay appends one line to `<Joshu state>/jchat/devices.jsonl` with the time, the session id, and the device, without the text, and the engagement audit counts the lines.

Each Joshu app has its own phone layout in its own stylesheet. jChat uses its narrow layout under 760 pixels. jMail shows the message list or one message under 720 pixels, with a **Back** button in the message. Research uses one column under 720 pixels. The file manager keeps the upstream phone layout, and `aroz-phone-files.css` makes its toolbar buttons 44 pixels. The floating jChat bubble that apps show on a computer is hidden on a phone, because jChat is in the phone dock. `npm run check:phone-layout` opens each app at 375 by 812 pixels with the user agent of an iPhone, and it fails when a page scrolls sideways or when a visible button, link, or field is smaller than 44 pixels in both directions.

## Design decisions

**2026-05: Hermes is an upstream dependency, not a fork.**
Decision: the image copies Hermes from the upstream Hermes image of a pinned commit (`hermesRef` in `deploy/RELEASE.json`, the Hermes pin). Joshu changes Hermes behavior only through supported points: skills, Hermes plugins, environment variables, and the configuration that the Joshu API writes. When no supported point exists and the rule is a safety rail, or the change repairs a defect of Hermes that costs every box, a small idempotent Hermes patch (`scripts/patch-hermes-*.py`, listed in `scripts/apply-hermes-patches.sh`) edits the copy at image build. Since Hermes v0.23 the box does not patch Hermes at start, except the Kanban WebSocket patch when Hermes Admin is served under a path prefix ([`hermes-integration.md`](../hermes-integration.md#hermes-patches-hooks-and-config)).
Alternatives: a fork of Hermes; or a separate agent runtime written for Joshu.
Reason: Hermes changes fast, and Joshu gets each new feature with a pin change. A fork would need a merge for each upstream release. Each patch script is small and fails loudly when upstream changes the code that it edits, and the goal is to upstream a generic hook and then delete the patch.

**2026-05: ArozOS and gbrain are upstream projects too.**
Decision: ArozOS is built from `vendor/arozos` with a small set of patches, and gbrain is installed from a pinned commit (`gbrainRef`). Joshu adds apps, scripts, and configuration, not forks.
Alternatives: a desktop and a search index written for Joshu.
Reason: the same reason as for Hermes. One consequence: gbrain changes each page slug to lowercase, so the folder of the companion is `joshu's files` in lowercase.

**2026-11: A new ArozOS pin does not change the apps that the owner sees.**
Decision: when the ArozOS pin moves to a newer upstream commit, the patch adds each stock app that upstream added to its hidden list (`HiddenModules`), and a person decides later which of them to show. Where upstream rewrote a page that Joshu changes, the Joshu change becomes a small script that loads next to the upstream script. For System Settings, `joshu-settings.js` changes the answers of the setting list endpoint and the labels, and it does not edit `main.js`.
Alternatives: show each new upstream app by default; keep text patches inside the upstream scripts.
Reason: the pin moved from a commit of 2026-02 to the release `v3.0.2`, which added 30 stock apps (for example a terminal, a database tool, and an office suite). An owner would see 30 new apps after an update that was made for the fixes to the desktop and the file manager, and some of the apps register for file types that Joshu apps open (for example `.md` and `.txt`). A text patch inside an upstream script breaks without an error when upstream changes the script, and the theme script runs with its errors ignored at boot. A script that depends only on the endpoint and the label keys keeps working when upstream changes its code.

**2026-12: jNotes shows images from the folder of a note.**
Decision: jNotes loads a relative image link through the ArozOS route `/media`, and only the address that the browser loads changes. The link in the note stays relative.
Alternative: write `/media` links or server paths into the note.
Reason: a relative link works in each Markdown app and still works when the owner moves the folder. A `/media` link works only on the box, and a browser cannot load a server path.

**2026-12: jNotes writes back what nobody edited, and keeps front matter out of the editor.**
Decision: jNotes turns on the setting `preserveSource` of Milkdown. It cuts the front matter off before the editor gets the note and puts it back into each text that leaves the editor. It takes back the backslashes that Milkdown puts into a wiki link of an edited block. Milkdown is pinned to 7.25.0, and test `test:jnotes-note` checks that the installed Milkdown keeps an image with no title and its alt text.
Alternative: let Milkdown write the whole note in its own style, as before.
Reason: Joshu and the File Brain read front matter and wiki links. Milkdown has no front matter and turned it into a line and a heading, so a small edit of a project note broke its fields. Milkdown 7.22.1 dropped each image with no title, and the next save removed it from the file.

**2026-12: The stock app Photo opens image files.**
Decision: Photo is not in the hidden list, and a desktop script (`aroz-file-type-defaults.js`) makes it the default app of `.png`, `.jpg`, `.jpeg`, `.gif`, and `.webp`. Photo replaces a saved default only when the saved app is a hidden stock app. The patch of ArozOS also changes how Photo saves an edited image: Photo uses the name from the save window.
Alternatives: a small image viewer written for Joshu; show one of the upstream image editors (Pixel Studio or Raw Editor); replace each saved default one time.
Reason: each app that opens an image was hidden, so a double click on an image showed an empty list of apps. Photo already has a page for one image, so the box needs no new app. An image editor is the wrong app for an owner who wants to look at an image. No earlier release set a default app for an image type, so each saved default is a choice of the owner, and ArozOS cannot open a hidden app. Upstream saves an edited image with the name of the open image and ignores the name from the save window, so the owner would lose the original image without a warning.

**2026-12: A user file that opens as a page runs in a sandbox.**
Decision: the patch of ArozOS and the files route of the Joshu API answer with `Content-Security-Policy: sandbox allow-scripts` when they show a user file in the browser. Images, audio, video, PDF files, and downloads do not get the header. See [the routes and the types](../vps-sandbox/box-api-edge-security.md#user-files-that-open-as-a-page).
Alternatives: send each HTML file as a download; show HTML files as plain text; serve user files from a second hostname; add the header in Caddy.
Reason: an HTML file from an email or the web could act as the signed-in owner on the desktop. A download or plain text would take away the charts and diagrams that the companion makes as HTML pages. A second hostname needs a certificate and its own sign-in for each box. Caddy knows the type of an answer, but a local installation has no Caddy, and the rule belongs next to the code that serves the file.

**2026-12: HTML Viewer shows an HTML file as a page, in a sandbox.**
Decision: HTML Viewer is a static ArozOS app, a folder in `web/` with an `init.agi`, that the theme script copies at each start. It is the default app of `.html` and `.htm`. The app reads the file with the session of the owner and gives the text to a frame that has only the sandbox permission `allow-scripts`. A small script that the app adds to the page sends the address of each clicked link to the app, and the app opens the address in a new tab only when it is a website outside the box. The desktop script replaces Code Studio one time as the default app of `.html`.
Alternatives: a subservice like the other Joshu apps; the upstream app Web Builder; a page without scripts, as jMail shows an email; an address of the Joshu API with a sandbox header; the sandbox permissions for new tabs; keeping each saved default app.
Reason: the only visible app for HTML files was Code Studio, which shows the source, so the owner saw code when they opened a diagram that the companion made. The app has no server part, so a Node process for it would use memory for nothing. Web Builder can change the file and has no sandbox. Charts and animated diagrams need scripts, but the file can come from an email or the web. In the sandbox, the browser keeps the cookies, the storage, and the windows of the desktop away from the page, and it sends a request of the page to the box without the session cookie, which has `SameSite=Lax`. A sandbox header gives the same protection and needs a new endpoint. With the permission to open tabs outside the sandbox, a page could open its own file at `/media/`, which had no sandbox when the app was made, and run there as the owner, so the app opens the links and checks each address. Code Studio was the only app that ArozOS offered for `.html`, so a saved Code Studio was not a choice between apps.

**2026-11: The ArozOS pin follows the released line of upstream.**
Decision: the pin is the tip of the upstream branch `master`, which holds the releases. The pin does not use the upstream development branches (`v3.0.3` and later).
Alternatives: pin the newest development branch.
Reason: a development branch changes each day and holds unfinished features. On the day of the update, the newest branch had 192 commits more than `master`, with an experimental sync server among them. A pin there would bring unfinished features to owners.

**2026-11: The box turns off the ArozOS services that it does not use.**
Decision: the box starts ArozOS with `-enable_docker=false -arozcast_turn=false`, and `joshu-settings.js` hides the System Settings groups "AI Integration" and "Containers" and the entries "Screen Share Relay" and "Shared Spaces".
Alternatives: leave the upstream defaults and close the ports with a firewall.
Reason: upstream turns on a Docker management service and a TURN relay by default. The relay listens on UDP and TCP port 3478 on all interfaces, and on TCP port 5349 when the certificate files exist. The stack container uses the network of the host, so the relay would listen on the public address of the box. The flag for the relay is only a default: ArozOS reads a saved setting first, and the entry "Screen Share Relay" saves that setting and starts the relay, so the entry is hidden too. A box gets its models from the Joshu API and the owner does not manage containers, so the two groups would only confuse the owner.

**2026-12: The box turns off mDNS and SSDP of ArozOS.**
Decision: the box starts ArozOS with `-allow_mdns=false -allow_ssdp=false`, and the local stack (`scripts/dev-arozos.sh`) does the same. When ArozOS exits at start, the start script writes a warning to the log and starts the other services.
Alternatives: patch ArozOS so that a failed scan does not stop the program; start ArozOS again after an exit; stop the start of the box when ArozOS exits.
Reason: ArozOS uses mDNS and SSDP to find devices on the local network and to show itself to them, and a box has no such devices. Upstream turns both on by default. The mDNS registration succeeds when ArozOS can join a multicast group on IPv4 or on IPv6. ArozOS then starts a scan, which needs a multicast group on both, and the scan stops the whole program when one join fails. On a sandbox with the gVisor kernel, the network interface can have the multicast flag and still refuse the join. ArozOS then exited within a second of its start, and the box had no desktop. A sandbox whose interface has no multicast flag did not show the fault, because the registration failed first and ArozOS skipped the scan. A second start of ArozOS would exit in the same way, and a flag needs no change to the upstream code. The box goes on without the desktop because the Joshu API, Hermes, and the voice service do not need it, so the owner can still call, text, and email.

**2026-11: An empty theme preference means the light theme in each window.**
Decision: the theme script patches `ao_module_getSystemThemeColor()` in `script/ao_module.js` to answer `whiteTheme` unless the owner saved `darkTheme`.
Alternatives: patch each page that reads the theme.
Reason: the Joshu shell is light, and `desktop.html` reads an empty preference as the light theme. About 50 pages of ArozOS `v3.0.2` read an empty preference as the dark theme, so System Settings opened dark inside the light shell. One function serves all those pages. An owner who picks the dark mode in the quick panel still gets dark windows.

**2026-12: The phone uses the upstream page `mobile.html`, with Joshu scripts next to it.**
Decision: the theme script adds Joshu scripts and a stylesheet to `mobile.html` between marker comments. `aroz-phone.js` replaces a few page functions (the dock places, the app order, sign-out, and **Back**) after the inline script of the page has defined them. The patch of ArozOS changes only the redirect in `desktop.html`.
Alternatives: a text patch inside `mobile.html`; a phone page written for Joshu.
Reason: the upstream page already has a home screen, a dock, an app list, and full-screen apps that work on a phone. A text patch inside the page would break without an error when upstream changes the page, as the decision on the ArozOS pin above explains. The script checks the page functions that it needs and leaves the page alone when one is missing, and `scripts/test-arozos-phone.py` checks the same functions in the pinned page.

**2026-12: The phone dock has default apps that are not saved.**
Decision: an empty place of the phone dock shows a default app from `aroz-phone-defaults.js`, and the Mobile UX settings page shows the same default in each empty picker. Neither page writes the default to the settings of the owner.
Alternatives: write the defaults into the settings at the first sign-in; change the upstream defaults in Go.
Reason: upstream leaves the four places empty, so a new owner saw an empty dock. A default that is not saved can change in a later release for each owner who never chose an app, and a choice of the owner always wins. One file holds the list for both pages.

**2026-12: Only a phone gets the phone page.**
Decision: `joshuIsPhone()` in `aroz-phone-device.js` is the one test of a phone, and `desktop.html` and `aroz-phone.js` both use it. An iPad and an Android tablet get the computer desktop.
Alternatives: keep the upstream test, which also sends a tablet to `mobile.html`; test the width of the screen.
Reason: a tablet has room for the computer desktop and its windows, and the phone page shows one app at a time. iPadOS reports a Mac user agent by default, so a width test and the upstream test disagree on an iPad. A test of the user agent gives the same answer before the page loads and after a rotation.

**2026-12: Each shell has its own phone stylesheet.**
Decision: the theme script loads `aroz-paper-phone.css` from the design pack when the pack has it, else `aroz-vanilla-phone.css` from this repository. Both style the same parts of `mobile.html`, and both make each tap target at least 44 pixels.
Alternatives: one phone stylesheet for both shells.
Reason: the branded look is not in the public repository, and an image without the design pack still needs a phone page that matches its computer desktop.

**2026-12: The desktop can be added to the home screen of a phone.**
Decision: the theme script writes `manifest.webmanifest` with the name Joshu, `display: standalone`, and the start page `mobile.html`, and it copies icons of 180, 192, and 512 pixels to `img/public/`. ArozOS serves the manifest and `img/public/` without a sign-in, so the phone can read them before the owner signs in.
Alternatives: keep the upstream manifest, which names ArozOS.
Reason: a phone shows the name and the icon of the manifest on its home screen and opens the page without the address bar. A browser with no session goes to the sign-in page of ArozOS, and after the sign-in back to the phone page.

**2026-12: Back keeps the open apps.**
Decision: `aroz-phone.js` replaces the upstream **Back** so that it hides the open apps without closing them, and a tap on an open app brings it to the front.
Alternatives: keep the upstream **Back**, which closes each open app.
Reason: an owner who goes back to the home screen to open a second app does not expect to lose a message that is not sent yet.

**2026-12: jChat counts the owner messages from a phone.**
Decision: jChat names the surface `phone` in each `send` when its top window is `mobile.html`, and the jChat relay appends the device of each owner message to `<Joshu state>/jchat/devices.jsonl`, with no text. A failed append never stops the message.
Alternatives: test the user agent of the socket upgrade in the relay; write a line to the stack log.
Reason: the page already knows where it runs, and a second copy of the phone test in TypeScript could drift from the first. The stack log does not keep a whole audit period.

**2026-06: Markdown mirrors of mail, not live mail search.**
Decision: the Joshu API copies mail and calendar into Markdown files on a 10-minute schedule, and the companion searches the files with gbrain. Live Composio calls are the second step, only when the mirror does not have the email (for example mail older than the connection).
Alternatives: let the companion call the Gmail and Nylas APIs for each search.
Reason: a local search is fast, has no rate limit, works the same for each provider, and searches mail together with the projects and notes of the owner. The files are also readable by people and by deterministic code, for example the mail classifier. The connectors MCP is kept small: actions, not search.

**2026-06: Joshu enforces safety, in three tiers.**
Decision: hard blocks, owner approval by SMS, and an optional classifier, applied in the MCP proxies and in the Joshu API. The Composio MCP of the companion goes through the local guard proxy, not straight to Composio. The owner's own actions in the desktop apps are not gated.
Alternatives: trust the model and the skills to ask; or use only the modifiers of the Composio SDK.
Reason: a prompt is not a guarantee. The model can reach the same write through many paths (an MCP tool, `execute_code`, `curl`, the browser), so the rule must be in code that each path goes through. A denial returns a success-shaped stub, because a model that sees an error tries a different path.

**2026-06: The app layer talks to a platform, not to Hermes.**
Decision: apps declare the data that they use and the GUI actions that the companion may do in `joshu.app.json`, and use `@joshu/platform-data` for data. The companion has one GUI tool, `app_gui_action`, for all apps.
Alternatives: each app talks to the MCP servers and to Hermes directly.
Reason: app code stays the same when ports, paths, or the agent runtime change, and the Joshu API checks each GUI action against the manifest.

**2026-09: Long work from a realtime channel goes to Kanban.**
Decision: SMS, phone, Slack, and Telegram go through the realtime-goal broker. Long work becomes one Kanban task, and the result comes back through the owner outbox. jChat stays synchronous.
Alternatives: run each message as one long Hermes turn; or let the model decide in the turn to start background work.
Reason: a long turn blocks the channel, times out on the phone, and is lost when the process stops. A Kanban task is durable, can ask the owner a question and wait, and has one place for its status.
The 2026-11 decision on owner messages replaces this decision. The reason for Kanban still holds.

**2026-11: Each owner message is one companion turn on the gateway.**
Decision: text messages become platform `joshu_sms` of a Joshu Hermes plugin, Slack and Telegram stay Hermes platforms, and each turn gets the project block from one `pre_llm_call` hook. Work becomes a goal-mode Kanban task on the project board of its project, and its result comes back through platform `joshu_inbox` and the owner outbox. It replaces the 2026-09 decision above. Every box works this way since the first release after 0.1.70, and no setting turns it off.
Alternatives: keep the router model of the realtime-goal broker before the companion; keep SMS as an `api_server` client with a turn deadline of Joshu.
Reason: the router answered many owner replies itself, and those answers did not reach the Kanban task of the question. The gateway already gives Slack and Telegram one session, a queue for a second message, and hooks, so a platform for text messages gets the same with no code of Joshu for each channel. See [`owner-projects.md`](owner-projects.md).

**2026-10: The release image holds all code.**
Decision: a box runs code and factory skills from the release image only. The host has a small host bundle (the compose file, Caddy scripts, and the installer), and a hotfix overlay that each upgrade empties.
Alternatives: a git checkout on each host, mounted over the image.
Reason: with a checkout, each box could run different code than its release, and nobody could tell which. With the image, the release number tells what runs.

**2026-10: The Joshu API keeps its state in a volume, and the upgrade carries the old state over.**
Decision: the sandbox image sets `JOSHU_STATE_DIR=/var/lib/arozos/joshu-state`, and the Joshu API reads and writes its state there (`src/joshuStateDir.ts`). Before the instance agent recreates the stack container, it runs `deploy/scripts/carry-over-joshu-state.sh` in the old container, and the script copies the state of earlier releases from `/opt/joshu/.joshu` into the volume. The Joshu API runs the same copy at boot for a restart without a recreate. Neither copy overwrites state that is already in the volume.
Alternatives: a new named volume mounted at `/opt/joshu/.joshu`; or the `.joshu` folder of the ArozOS user, where the Nylas grants and the last30days state are.
Reason: the old state is in the writable layer of the old container, so only a process that runs before the recreate can read it. The old container already mounts `joshu_arozos` at `/var/lib/arozos`, so a plain `cp` in the old container writes to a place that the new container sees, with no change to the compose file. A new volume is empty in the old container, so the agent would need to copy the files out to the host and back into the volume. The folder of the ArozOS user depends on the name of the user, which the copy script in the old container cannot compute.

**2026-10: An upgrade removes old release images.**
Decision: after an upgrade or a rollback, when the stack is healthy, the box runs `deploy/scripts/prune-release-images.sh` from the host bundle. For each repository of the current release images, the script keeps the current release, the newest other image (the previous release, for a rollback), and each image that a container uses. The script removes the other images of those repositories and the dangling images. The instance agent and `scripts/lib/upgrade-box-remote.sh` both run the same script, and a failure of the script never fails the upgrade. `JOSHU_PRUNE_RELEASE_IMAGES=0` in `instance.env` turns the cleanup off.
Alternatives: the cleanup in TypeScript in the instance agent; a cron job on the host; `docker image prune -a`.
Reason: Docker keeps each pulled image, and the sandbox image is about 8 GB, so a box that gets many releases fills its disk. One script in the host bundle gives both upgrade paths the same rule. A cleanup at upgrade time, after the health check, keeps the previous release for a rollback, which `docker image prune -a` would remove.

**2026-10: A helper container replaces the instance agent in a release update.**
Decision: in the prepare step of a release update or a rollback, the instance agent does not recreate its own container. It starts the agent replace helper, a container named `joshu-agent-replace` from the agent image of the target release, and the helper runs `docker compose up -d --no-deps --force-recreate instance-agent` with the Docker socket and read-only mounts of `/opt/joshu` and `/etc/joshu`. The helper gets no secret of the agent. The old agent waits, and when the helper exits or hangs for 5 minutes while the old agent still runs, the old agent removes the pending update file and fails the command with the helper log. Code: `packages/instance-agent/src/agentReplace.ts`.
Alternatives: a systemd unit on the host that the agent starts; a detached child process in the agent container; the same compose command without `--force-recreate`; a helper with `--rm`.
Reason: compose creates the new container first and then stops the old one, so a compose process in the old agent container died with that stop, and the new container stayed in state `Created`. The helper is outside the compose project, so the stop does not reach it. The agent image already has the Docker CLI and the compose plugin, so the fix needs no new file on the host. A systemd unit would need a new mount and a unit file on each host, a child process dies with its container, and compose recreates on an image change even without `--force-recreate`. The helper has no `--rm`, so the old agent can read its log after a failure, and the next agent removes it. The old agent waits instead of exiting, because Docker restarts an agent that exits by itself, and the restarted old agent would resume the pending update next to the new one.

**2026-10: The new instance agent does not register while it resumes a release update.**
Decision: when the pending update file exists at start, the instance agent skips `register`, resumes and acks the update, and then starts the heartbeat loop. Other starts call `register` as before.
Alternatives: call `register` after the resumed update; change the control plane so that `register` keeps the status `updating`.
Reason: the control plane sets the status `bootstrapping` on each `register`, and the apply step runs for minutes with no heartbeat, so the deploy workflow read the status on the old release as a rollback. The old agent registered the box already, so the second call adds nothing, and the fix needs no control plane release.

**2026-10: One shared browser, local Chromium or Browser Use Cloud.**
Decision: the companion, the workers, and the owner use one browser, and the owner sees it live. Camofox was removed in release 0.1.51.
Alternatives: a separate headless browser for the companion.
Reason: the owner can take over for a sign-in or a payment, and the companion continues in the same session with the same cookies.

**2026-10: Old mail gets a mail mirror, not a triage stub.**
Decision: when the newest message of a mirrored thread is older than the age limit of mail ingest (36 hours by default), `createTriageStubAfterMirror` writes no triage stub. The check is one early exit in the function that both mail syncs call, and it reuses the age limit that already stopped the LLM classifier for old mail.
Alternatives: write the triage stub and move it to `Triage/_done/` at once, as for mail that the classifier calls `info`; skip the triage stub only in the Gmail sync; use a second, longer age limit for the triage stub.
Reason: a catch-up of a long Gmail history once wrote 583 triage stubs for mail that was 3 to 11 months old, and the morning and evening cron jobs then listed them. A triage stub for old mail had no ingress task, so no worker filed it. An archived stub for each old thread would add thousands of files that nobody reads, and the mail mirror already records the thread. One check in the shared function covers the Gmail sync and the Nylas sync, and one age limit keeps the classifier and the triage stub in agreement.

**2026-11: Single-container mode runs the image with no Docker.**
Decision: when `JOSHU_DATA_ROOT` is set, the stack container runs as the only container of a box, on a host that has no Docker, one persistent disk, and no public IP address (for example an Agent37 sandbox). Before any service starts, `scripts/lib/data-root.sh` turns each path that Compose keeps in a named volume, and `/etc/joshu` and `/root/.hindsight`, into a link to a folder under the data root. A folder that does not exist yet gets the content that the image has at that path, the same way Docker fills an empty named volume, and a folder that exists stays as it is. The stack container then runs Caddy on plain HTTP port 8080, `cloudflared` when `CLOUDFLARE_TUNNEL_TOKEN` is set, the voice service when `JOSHU_VOICE_MODE=realtime_s2s`, and the instance agent when a control plane is configured. Each of the four runs in a restart loop of the start script. Caddy and `cloudflared` start right after the env files load, and the voice service and the instance agent start right after the box-secrets file loads. None of the four waits for the Joshu API, so the box answers from outside and takes a call while Hermes and the MCP servers start. A first version started the voice service and the instance agent after Hermes was up, and calls then failed for about 3 minutes after each start. The health check probes port 8080 and the ready endpoint of `cloudflared` instead of port 443. The instance agent runs the commands that need no Docker as on a Compose host. It runs `restart`, `rotate_secrets`, and `set_aroz_password` with a restart of the box in place: the start script, which is process 1, stops every process under it on SIGUSR1 and starts itself again ([`instance-agent-protocol.md`](../vps-sandbox/instance-agent-protocol.md), section "Restart of the box in place"). It answers `update`, `rollback`, and `deprovision` with error `unsupported_in_single_container_mode`. The `diagnostics` command works with no Docker: the agent runs its read-only probe directly, lists the service processes, and reads the service logs from files. The start script writes those files, `<data root>/logs/<service>.log`, with a UTC timestamp on each line, because a host with no Docker keeps no logs across a rebuild. `GET /api/instance/version` holds `runtime` (`single-container` or `compose`), so a fleet script can update a box in single-container mode by a rebuild of its sandbox and not by a release update of the instance agent. Without `JOSHU_DATA_ROOT`, the box starts as before. In this mode the start script also removes the model lines that the control plane wrote from `instance.env`, before any service reads the file, because no release update runs on such a box ([`hermes-integration.md`](../hermes-integration.md#the-hermes-model-of-a-box)).
Alternatives: move each path with its own variable (`HERMES_HOME`, `GBRAIN_HOME`, and so on); mount the persistent disk at `/root`; route the paths in the Cloudflare Tunnel config instead of a Caddy inside the image; use the custom domains of the sandbox host; run a process manager such as supervisord; leave the instance agent out and reach the box only through the API of the sandbox host.
Reason: about 74 places in the code use `/root/.hermes` as a fixed path, and `/etc/joshu/instance.env` is fixed in the start script and the health check, so links keep every path correct with no change to the code that reads it. A mount at `/root` hides bun and gbrain, which the image keeps in `/root/.bun`. The config file sits on the persistent disk because a sandbox host can take far fewer environment variables than `instance.env` holds (Agent37 takes 64, and a box has more than 150). With Caddy in the image, the tunnel needs one rule to port 8080, and the routes stay in `render-caddyfile.sh` for both modes. A Cloudflare Tunnel keeps the box hostname under the domain of the operator, which the custom domains of Agent37 can't do. The start script already supervises its other services with loops, so a second tool for four processes adds nothing. The instance agent in the image keeps the admin desktop login, the owner emails, and the heartbeat working on a sandbox with no new control plane code. The hotfix overlay is off in this mode, because a rebuild keeps the data root, and an overlay there would survive an upgrade.

**2026-11: Single-container mode is the one supported runtime, and Docker Compose is deprecated.**
Decision: a box runs the sandbox image as its only container, in single-container mode, for the fleet and for self-hosters. The self-host guide ([`self-host.md`](../self-host.md)) shows one `docker run` command, which works the same on a sandbox host, under Docker or Podman, and on a container platform with one persistent disk. The box serves plain HTTP on port 8080, and TLS for the box hostname comes from a Cloudflare Tunnel or from a reverse proxy that the operator runs in front of `127.0.0.1:8080`. The release that makes this choice keeps the Compose runtime working and marks it deprecated. A later release removes it once the control plane creates new boxes on sandboxes, no box runs on a Compose host, and one public release has carried the deprecation notice. Job `smoke-single-container` of workflow `joshu-oss-image` starts each public image with the command of the guide and an empty data root, and it fails when `/joshu/api/instance/version` on port 8080 does not answer with `runtime` `single-container` within 15 minutes.
Alternatives: keep Compose and single-container mode as two supported runtimes; install the box with no container, from systemd units and an install script on the host; run Caddy with Let's Encrypt on port 443 inside the container; require a Cloudflare Tunnel; remove Compose in the same release; test the full health report of the public image instead of the version route.
Reason: on 2026-11-21 every fleet box moved to a sandbox in single-container mode, so Compose was the path that nobody ran each day, and each change to the start script, the health check, and the instance agent had to keep two paths working. A host with Docker runs one container as easily as four, so a self-hoster loses nothing. The image build installs and patches Hermes, the Python environments, Chromium, ArozOS, Bun, gbrain, Postgres, and Caddy, and an install with no container would repeat each step for each host operating system and drift from the image. A sandbox has no public IP address, so Let's Encrypt can't check it, and a reverse proxy of the operator works on any machine with no new code, while the tunnel covers hosts with no public IP address and operators who don't run a proxy. A release of notice gives self-hosters time to move their volumes, and the control plane still created boxes on Compose hosts when the choice was made. A box with no model keys reports failed components in its health report, but the version route answers as soon as the start script, the data root links, Caddy, and the Joshu API work, so the test needs no keys.

**2026-11: The health report checks features, and a failed feature check never changes `healthy`.**
Decision: the health report at `/joshu/api/instance/health` has a component `capabilities` with one feature check for each feature that the box must have: `web_search`, `hindsight_recall`, `hindsight_saves`, and `content_router` (`src/featureChecks.ts`). Each feature check has a config part, which reads only the config and the environment of the box and runs on each health request, and a live part, which calls a service. A timer runs the live parts 5 minutes after the Joshu API starts and then every 6 hours, and a health request reads the stored results. `hindsight_recall` runs one recall with a fixed query, so the embedding and the reranker of Hindsight both run. `hindsight_saves` reads the list of save operations of Hindsight and fails when the latest finished save failed. The component never changes `healthy`, `readyForUpdate`, or the HTTP status, and its `reason` names each failed feature check.
Alternatives: a stricter probe in each existing component, for example a recall in the probe of `hindsight`; a Hermes cron job or a GitHub workflow that tests the features; a test save to Hindsight instead of the list of save operations; a failed feature check that makes the box unhealthy.
Reason: each existing probe only checks that a service answers, so a box with a missing Exa key or a Hindsight that failed every save still reported healthy. The compose health check, the instance agent, and the update path read the health report often, so a live call in a probe would slow each of them and cost money on each request; one cached component keeps a health request as cheap as before. A Hermes cron job depends on the model and the gateway, which are among the things that break, and a GitHub workflow needs access to each box. A test save writes into the memory of the owner and costs an LLM call, while the list of save operations shows the failures of the saves that the work of the owner made. A release update often fixes a broken feature, so a broken feature must not block the update. The instance agent sends each component in its heartbeat, and the daily failure digest of the control plane already lists each component that is not ok with its `reason`, so the feature checks reach the operators with no change to the agent or the control plane.

**2026-11: A box that does not answer its health route is not healthy.**
Decision: after a release update, a rollback, a secret change, a restart in place, or a restart of the stack container, the instance agent polls the health route of the Joshu API (`waitUntilReady`), and the rule `postUpdateHealth` decides from each reply whether the stack is up (both in `packages/instance-agent/src/healthWait.ts`). The reply carries the field `reachable`. While the health route gives no answer with a release that the agent can read, the rule returns "not ready", before each other check. After a secret change the agent recreates the voice service also when the wait failed.
Alternatives: let the health fetch throw when the route does not answer; drop the placeholder that the agent uses for a missing reply; require `healthy: true` in the reply.
Reason: the agent fills in a placeholder for a missing reply, so that the wait continues while the stack container starts. The placeholder has the release that the agent started with and no components, and the rule read a missing component as a component with no fault. A release update still waited, because the agent that waits started with the pins of the old release. A secret change and a restart in place expect that same release, so the agent acknowledged them as succeeded some seconds after the restart, while the box was down, and it would have done the same for a box that never came back. A restart on a Compose host had no wait at all. A thrown error ended an update at the first poll in an earlier release, and the heartbeat also needs the placeholder. `healthy: true` is stricter than the rule: a box whose Hermes still starts is accepted within a grace period.

**2026-11: The release models also win over the Hermes `.env` and after an upgrade over SSH.**
Decision: at each start, in each mode, the start script removes the control plane model lines from the Hermes `.env` (`$HERMES_HOME/.env`) before it loads the file. The upgrade over SSH (`scripts/lib/upgrade-box-remote.sh`) removes the control plane model lines from `instance.env` before it writes the release pins, and only warns when that step fails. Both run `scripts/drop-control-plane-models.mjs`, with the rule that a release update uses, so another value stays as a deliberate override.
Alternatives: stop loading the Hermes `.env` in the start script; unset `JOSHU_HERMES_MODEL` after the load; let the instance agent clean the Hermes `.env` in a release update.
Reason: the start script loads the Hermes `.env` into the environment of the whole box, for the keys that the Safety app and Hermes keep there. An old operator script had written the model into that file on one box, and the cleanup of a release update reads only `instance.env`, so that box kept an old model through the update. An unset after the load would also remove a deliberate override. The Hermes `.env` is in a volume that the instance agent does not mount, and the start script runs in each mode. The upgrade over SSH takes the place of a release update, so it must run the cleanup that a release update runs; without it, a box that was upgraded over SSH kept its old Hermes model and its old Hindsight model. The step comes before the pins and only warns, so a failed cleanup never leaves a box with new pins and old containers.

**2026-12: A slow box does not restart the gateway, and an automatic restart waits for running turns.**
Decision: the MCP supervisor (`src/mcpSupervisor.ts`) is the only loop that starts the connectors MCP and the Composio MCP guard again. It starts a server at once when nothing listens on the port, and after three failed health checks in a row when the server gives no good answer. A connectors MCP that only waits for a slow Joshu API is not a fault. Both servers report their PID in `/health`, and the gateway reloads only when the PID changed. Before each automatic restart, the Joshu API asks the gateway through the control socket of Hermes (verb `active-work`) how many turns it runs, and waits while a turn runs, for up to 10 minutes. The Joshu API gives the gateway 180 seconds to start. It replaces the gateway earlier only when the process ended, or when Hermes reports that its start is finished (verb `status`) and nothing listens on the api_server port.
Alternatives: keep the extra health loops of the start script with the same new rule; only raise the timeout of the health check; reload the gateway after each recovery; count the running turns in the jChat relay, or read them from `gateway_state.json`; a longer fixed limit for the start of the gateway.
Reason: Hermes reads the tool list of an MCP server when the gateway starts, so a new server process needs a reload, but a slow answer of the same process changes nothing. Two loops treated one slow answer as a dead server and reloaded the gateway each time, and the reload stopped answers that the owner waited for. The start script and the Joshu API would also have to keep the same rule in two languages. A very long timeout hides a server that hangs. Telegram and Slack turns do not pass through the jChat relay, and the number in `gateway_state.json` can be old, while the control socket counts the turns of every channel at the time of the question. The Joshu API also stopped a gateway that had no health answer after 45 seconds. On a slow box each stop started the wait again, so chat stayed down for minutes, and a longer fixed limit would keep chat down for the whole limit when the bind of the port failed.

**2026-12: A new gateway starts only after the old process ended.**
Decision: when the Joshu API stops the gateway, it waits until the old process ends (`waitForGatewayExit` in `src/hermesApi.ts`). While `gateway.pid` still names the old process, Hermes drains a turn or saves its sessions, and the Joshu API waits up to 250 seconds. After Hermes removed `gateway.pid`, the process gets 10 more seconds, and then SIGKILL. The Joshu API checks the command line of the PID first. Callers that stop the gateway at the same time share one stop, and each start waits for that stop. When a failed backup before a Hermes upgrade blocks the start, the start request fails at once and names the reason.
Alternatives: wait only for the api_server port, as before; start the gateway again when Hermes refuses the start; remove the host record of Hermes, as its message proposes; use one fixed limit for the whole stop; forget the old process at the start of the stop.
Reason: Hermes closes its port and removes `gateway.pid` before its process ends. A slow pass of the Kanban dispatcher can keep the process for a minute after that, and `hermes gateway stop` reports success after 10 seconds. In that minute, Hermes refuses each new gateway with "Refusing --replace", because nothing proves that the old process belongs to the same box, so a second start does not help. Without the host record, two gateways could run on one Hermes home. `gateway.pid` tells whether Hermes still has something to save, which one fixed limit cannot tell. A caller that came during a stop took the old process for the running gateway and started nothing, and then each caller waited 180 seconds. Two starts at the same time would be the result if the Joshu API forgot the old process too early.

**2026-12: A box start reloads the gateway one time.**
Decision: the start script asks the Joshu API one time for a gateway with the full tool list, after the MCP servers are ready. The last config step of the start reloads the gateway only when the checksum of `config.yaml` and the Hermes `.env` changed (`reload_hermes_gateway_if_config_changed` in `scripts/lib/hermes-gateway.sh`). The check of the skills denylist reloads it only when the count is known and below 50.
Alternatives: remove the last config step; let the Joshu API ignore a second request with `after_mcp_boot=1`.
Reason: each start stopped a healthy gateway two more times, and the chat was down for that time. An old Joshu API can rewrite the config, and the last step repairs that. The script that updates the skills and an operator use the same request to load a new config, so the Joshu API must not ignore it. The denylist check got no number, because the system Python has no YAML package, and it took that for an empty denylist.

**2026-12: A self-hosted box does not name the hosted service in its messages.**
Decision: on a self-hosted box, the answer to a HELP text has no support address, the email signature has no signup link, and the Chat with files page has no footer. Each place asks `isStandaloneSelfHost` in `src/boxSecrets/resolve.ts`. The rule for the signature is in `src/email/joshuEmailSignature.ts`.
Alternatives: settings for the support contact and the footer link of the operator; a check of `JOSHU_STANDALONE` alone; the rule for the signature in the package `@joshu/email-signature`.
Reason: people who got a message from a self-hosted box could ask Joshu for help with a box that Joshu does not run. Nobody asked for the settings, and each value would need a check before it goes into a page or an email. A self-hosted box needs no `JOSHU_STANDALONE` setting, so a check of that setting alone would miss some boxes. The control plane uses the package `@joshu/email-signature` too, and the package cannot know the kind of box.

**2026-12: The Composio session follows the account that the owner connected.**
Decision: a box has a default auth config for some apps. When no active account of an app is under the default auth config, the Joshu API sends the auth config of the account that the owner connected last to the Composio session (`sessionAuthConfigs` in `src/composioAuthConfigs.ts`). OneNote and Slackbot always get the default auth config. [`hermes-chat-arozos-app.md`](../hermes-chat-arozos-app.md) has the full rules.
Alternatives: always send the default auth config and ask the owner to connect the app again; send no auth configs; correct the default auth config of each box by hand.
Reason: with an auth config in the session, Composio uses only the accounts under that auth config, so a default auth config hid an account that the owner had connected, and the companion said that the app is not connected. The owner did nothing wrong and should not have to connect again. With no auth config in the session, a new login would not use the OAuth app that the operator chose. A correction by hand breaks again when the default changes.

**2026-12: The built-in connectors of Hermes are off.**
Decision: on each config sync, Joshu writes `tools.connectors.enabled: false` and `nous.guest: false` to the Hermes config (`syncHermesBuiltinConnectorsOff` in `src/hermesApi.ts`). The Composio MCP guard is the only way from Hermes to the apps of the owner.
Alternatives: a rule in HERMES.md or in the skills to use the Composio tools; connect the built-in connectors to the accounts of the owner; write only `tools.connectors.enabled`.
Reason: Hermes brings tools with names such as `connectors__googledrive__UPLOAD_FILE`, and they run through the tool gateway of Nous. The accounts that the owner connected are in Composio, so these tools answered that a connected app is not connected, and the companion asked the owner to connect it again. Their calls also skip the hard blocks and the owner approval of the Composio MCP guard. A rule in text does not stop a tool that the model can see. A second account for each app would be a second login for the owner. `nous.guest: false` also stops Hermes from making an anonymous Nous account on the box, and Hermes ignores one that it made before.

**2026-12: The Composio MCP guard adds a note to a sign-in link.**
Decision: when a tool result has a Composio sign-in link, the Composio MCP guard adds a note (`withSignInLinkNote` in `scripts/composio-mcp-guard-proxy.mjs`). The note tells that the link expires, and that a message the owner reads later must name the Connectors app on the Joshu desktop.
Alternatives: a rule in HERMES.md; a rule in the skills of the brief; remove the link from the result.
Reason: the morning brief sent a link that was dead when the owner read the email. A Hermes cron job does not load HERMES.md, and an owner can make other jobs that use no Joshu skill. Each caller gets the link through the guard, so the note reaches all of them. In a live chat the link is the fastest way to connect, so it stays in the result.

## Limits and failure modes

- **One owner, one host.** A box does not serve more than one owner. Teams of companions (Multiplayer) connect separate boxes over HTTPS; see [`teams.md`](../teams.md).
- **The Joshu API is a single point of failure.** It starts the Hermes gateway and supervises the MCP servers. On a Compose host, the compose health check calls `/joshu/api/instance/health`, and Docker restarts the stack container when the container exits (`restart: unless-stopped`); a health check that fails does not restart the container by itself. The MCP supervisor starts an MCP server again when it stopped or fails three health checks in a row, and the gateway reloads when the connectors MCP or the Composio MCP guard runs as a new process.
- **A server that hangs comes back later than a server that stopped.** The MCP supervisor needs three failed health checks, so a connectors MCP that hangs comes back after about 100 seconds. With `JOSHU_MCP_SUPERVISOR=false`, nothing starts the MCP servers again.
- **A restart takes as long as the drain of the gateway.** When the gateway stops while a turn runs, Hermes first drains the turn, up to `agent.restart_drain_timeout` of its config. Chat waits for that time, at most 250 seconds, because a second gateway cannot run beside the first one.
- **Mail mirrors can be late.** A mirror can be up to 10 minutes old, and the first connection does not copy old mail (Day 0 copies the last 30 days once). The companion falls back to a live search when the mirror misses.
- **Mail that reaches the box late is not triaged.** After an outage of more than 36 hours, the mail sync mirrors the mail of the outage but writes no triage stub and no ingress task for it. Raise `JOSHU_EA_SCHEDULING_MAX_AGE_HOURS` for the catch-up when that mail needs filing.
- **Localhost is not a trust boundary.** Caddy sends public requests to `127.0.0.1`, so the Joshu API cannot trust the source address. Routes that only the box may call use `isDirectLocalhostRequest`, and browser routes check same-origin headers and cookies. [`box-api-edge-security.md`](../vps-sandbox/box-api-edge-security.md) lists the gates and the remaining risk.
- **The action guard needs an owner mobile.** Without a configured owner mobile and Twilio texting, tier 2 cannot ask the owner. While the action guard is on, the guarded writes then do not run, and the companion tells the owner why.
- **Hermes upgrades can break a patch.** Each patch script checks the code that it edits. After a pin change, run the checks in [`hermes-integration.md`](../hermes-integration.md) before a release.
- **A stdout write can stop the gateway.** The Joshu API reads the output of the gateway. A Hermes plugin that writes much text to stdout can fill the pipe and stop each turn, so plugins log with Python `logging`; see [`.hermes/plugins/README.md`](../../.hermes/plugins/README.md).
- **Single-container mode has no release update from the box.** The instance agent can't pull an image without Docker, so the operator updates a box in single-container mode by a rebuild of the sandbox from the new image, which keeps only the data root. The deploy script does this in the canary stage and in the fleet stage. A sandbox in single-container mode can't go back to a release that does not know `JOSHU_DATA_ROOT`.
- **A broken feature does not make the box unhealthy.** `healthy` tells only whether the services of the box answer. Component `capabilities` of the health report tells whether web search, Hindsight recall, Hindsight saves, and the content router work, and a live feature check can be up to 6 hours old (field `checkedAt`). Right after a start, the live feature checks show `pending` for 5 minutes.
- **The phone page depends on the upstream page.** When a new ArozOS pin renames a function of `mobile.html` that `aroz-phone.js` needs, the phone gets the upstream page without the Joshu dock, name, and order, and the browser console has a warning. `npm run test:arozos-phone` fails on such a pin. The phone page has no notifications, and a tablet always gets the computer desktop.
- **HTML Viewer shows one file.** A page that loads a style sheet or an image from the folder next to it shows without them. A page can load fonts and scripts from the internet, so its server can learn that the owner opened the page. An open window does not show a newer version of the file.
- **Models and SaaS are outside the box.** The box needs the model providers, Composio, Nylas, and Twilio. When one of them fails, the matching feature fails; the rest of the box keeps working.

## Code map

| Area | Path |
|---|---|
| Data root and single-container mode | `scripts/lib/data-root.sh`, `deploy/scripts/vps-start.sh` |
| Caddy routes | `deploy/scripts/render-caddyfile.sh` |
| Public app service and app sandbox | `packages/public-app-service/`, `deploy/scripts/public-app-sandbox.sh`, `src/publicApps/` |
| Compose stack (deprecated) | `deploy/docker-compose.yml` |
| Public image build and its start test | `.github/workflows/joshu-oss-image.yml` |
| Start order of the stack container | `deploy/scripts/vps-start.sh` |
| Image build and pins | `deploy/Dockerfile`, `deploy/RELEASE.json` |
| Joshu API entry point | `src/server.ts` |
| Hermes gateway start and configuration | `src/hermesApi.ts`, `src/hermesSkillsConfig.ts` |
| MCP supervisor | `src/mcpSupervisor.ts` |
| Connectors MCP | `scripts/joshu-connectors-mcp-http-server.mjs` |
| Composio MCP guard | `scripts/composio-mcp-guard-proxy.mjs` |
| Mail and calendar sync | `src/connectors/`, `src/nylas/` |
| Executive assistant mail flow | `src/ea/` |
| Kanban bridge | `src/hermesKanbanBridge.ts`, `scripts/hermes-kanban-bridge.py` |
| Call presence, callbacks, and the code of the retired realtime goals | `src/realtimeGoals/` |
| Owner projects: tasks, projects, project block | `src/ownerTasks/`, `scripts/lib/owner-projects-mcp.mjs` |
| Owner outbox and owner message record | `src/ownerChannel/outbox/`, `src/ownerChannel/messageRecord.ts` |
| Plugin of owner channels (`joshu_sms`, `joshu_email`, `joshu_inbox`, hooks) | `.hermes/plugins/joshu-owner-projects/` |
| Safety tiers | `src/mcpToolPolicy.ts`, `src/actionGuard/`, `src/ownerChannel/` |
| SMS and phone webhooks | `src/twilioSmsGateway.ts`, `src/twilioPhoneGateway.ts`, `src/voiceGate.ts` |
| Voice service | `packages/voice-realtime/` |
| App registry, invoke API, GUI actions | `src/appRegistry.ts`, `src/appInvokeApi.ts`, `src/appGuiActionApi.ts`, `src/agUiApi.ts` |
| App packages | `packages/platform-data/`, `packages/app-agent/`, `packages/app-sdk/` |
| Apps | `apps/`, `arozos/subservice/` |
| ArozOS source and patches | `vendor/arozos/`, `patches/arozos/` |
| Phone page of the desktop | `arozos/web-overlays-vanilla/aroz-phone*.js`, `aroz-vanilla-phone.css`, `aroz-phone-files.css`, `scripts/apply_arozos_joshu_theme.py`, `scripts/check-phone-layout.mjs` |
| jChat device file | `src/jchat/devices.ts`, `packages/jchat/src/surface.ts` |
| Hermes patches | `scripts/apply-hermes-patches.sh`, `scripts/patch-hermes-*.py` |
| Factory skills and allowlist | `integrations/hermes/skills/`, `integrations/hermes/skills-enabled.yaml` |
| Hermes plugins | `.hermes/plugins/` |
| Hindsight recall for apps | `src/hindsightRecallApi.ts` |
| Tests | `npm run test:platform-architecture` and the `test:*` scripts in `package.json` |
