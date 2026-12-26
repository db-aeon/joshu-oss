# Technical reference

The technical reference tells developers how Joshu works and why it works that way. It is for each person who reads or changes the code of Joshu, including the contributors to the open-source repository. Each technical reference document covers one subsystem. The document tells the problem that the subsystem solves, how the parts of the subsystem fit together, what happens at run time, and the reason for each important design decision.

The technical reference is not a user guide. A user guide tells owners how to use Joshu, and the technical reference tells developers how Joshu is built.

## How to read the technical reference

If Joshu is new to you, read [the system overview](system-overview.md) first. It shows how a box is built from end to end (the desktop, the Joshu API, Hermes, Kanban workers, connectors, memory, voice, and the Docker stack), and why the main boundaries exist. Then read [the gentle introduction to the app architecture](../joshu-app-architecture-intro.md) and [the platform architecture](../platform-architecture.md), which show the three layers of the app platform (apps, the platform data plane, and the runtime) and how a request moves between them. Then read the document of the subsystem that you want to change.

## Documents in this folder

Each new technical reference document goes in this folder. The technical reference documents that are older than this folder are in other folders of `docs/` and are listed in the next section. Such a document moves to this folder when a change rewrites most of the document.

| Subsystem | Document | What you learn |
|---|---|---|
| Whole box | [`system-overview.md`](system-overview.md) | How a box is built from end to end, how a chat turn, a realtime message, mail, and a write move through it, how the desktop serves a phone, and why the main boundaries exist (Hermes as an upstream project, mail mirrors, safety tiers, the release image, the phone page). |
| Slack chat | [`slack-chat.md`](slack-chat.md) | How Connect Slack makes the Slack app of a box and gets its tokens with fixed code in the shared browser, how the first direct message waits for the gateway restart, and why Slack chat reads like a direct message with a coworker. |
| Shared browser | [`shared-browser.md`](shared-browser.md) | How the owner sees and controls the shared browser in jWeb and on the handoff page, how each worker gets its own worker browser on Browser Use Cloud and how jWeb lists the worker browsers, how the live view follows a sign-in popup, why jWeb shows the tab strip of Browser Use, how long a Browser Use Cloud session stays up for a browser handoff, and what the browser tools tell a worker about a bot check. |
| Saved logins | [`saved-logins.md`](saved-logins.md) | How the box keeps the username and the password of the owner for a website in the vault of Hermes, how the owner saves a login on the browser handoff page or in the logins screen of jWeb, how the import of the Chrome passwords file works, how the companion signs in with the tool `browser_vault` and never gets the password, and who can read the vault. |
| Voice agent tools | [`voice-agent-tools.md`](voice-agent-tools.md) | How the voice agent calls tools on the native async tool path, and how the voice service checks its claims that something was sent or that work is running. |
| Owner projects | [`owner-projects.md`](owner-projects.md) | How a message of the owner on each channel becomes one companion turn on the Hermes gateway, how each turn gets the project block, how work becomes a goal-mode Kanban task on a project board, how the result or the one question comes back through the owner inbox and the owner outbox, the gateway settings, the channel choice, the format of owner SMS text, and the migration from realtime goals with its rollback. |
| Realtime goals | [`realtime-goals-theory-of-operation.md`](realtime-goals-theory-of-operation.md) | A short pointer to `owner-projects.md`. No box runs realtime goals any more, and the next release removes the rest of their code. |
| Research reports | [`research-reports.md`](research-reports.md) | How Joshu makes verified Research reports and recurring topic alerts with the You.com API and the content router: the route and shape caches, the quote and number checks, topic definitions and keyword expansion, stories as memory and themes as synthesis, the self-contained PDF and its delivery on each channel, the eight steps of a report, one run of a recurring alert, and the trade-offs. |
| Metered providers | [`metered-providers.md`](metered-providers.md) | How the box uses fal.ai and Data Bodega with the agent token or the key of the owner, when Hermes has the toolset of each provider, how one router call goes from Hermes through the local relay to the control plane, how the companion reads a link to a social post, how the Hermes media tools and the tool `media_make` use Data Bodega (plugin `joshu-media`), and what the social sources of Research reports do when the usage wallet is empty. |
| jChat | [`jchat.md`](jchat.md) | How the jChat window reaches the Hermes gateway socket through the jChat relay, which browser operations the relay allows, how a turn carries the Joshu context in `api_text`, how files, stop, edit, and questions work, how the Office panel uses the same chat (`packages/jchat`), and why the window is built on assistant-ui and Streamdown. |
| Owner prompts | [`owner-prompts.md`](owner-prompts.md) | How the box asks the owner for an OK: the owner prompt store and its states, which commands the command reviewer decides, how the box describes a step in plain words, how a Hermes approval prompt goes through the approval transport of Joshu, how the latency class of the channel of the request decides where the owner sees it, how a reply resolves an owner prompt by its number, and why only paths that the companion cannot reach resolve one. |
| Office editor | [`office-editor.md`](office-editor.md) | How ONLYOFFICE Docs Community runs inside the box container without supervisord, how the Office app opens a file with a signed editor config, how the box makes a new file and renames an open one, how the save callback replaces the file on loopback, how CSV and Markdown keep their type, and how the companion renders files with the office convert command `soffice`. |
| Whiteboard media | [`whiteboard-media.md`](whiteboard-media.md) | How a whiteboard of jWhiteboard holds pictures, videos, and audio files as media cards: the media folder, why only the box makes a media card, the routes and their owner check, the upload of a file of the owner, the storyboard, and the server actions for work with no window open. |
| Public docs | [`public-docs.md`](public-docs.md) | How one text of each manual chapter serves hosted and self-hosted owners with self-host and hosted-only blocks, and how the OSS export and the export for www.joshu.me keep private text out. |
| Skill harness | [`skill-harness.md`](skill-harness.md) | How a skill with a harness flag runs in the skill harness pi with one session for each skill run, how a stop for the owner and the answer of the owner move through the same session, how the step checks test the session log before a skill run is done, and why pi runs with a small environment. |
| Public apps | [`public-apps.md`](public-apps.md) | How the box serves an app of the companion to visitors at its own public app address: the app sandbox built from namespaces, the public app gate with the app passcode and the request limit, the outbound proxy, the public app registry, why only the owner puts a public app online, and where the public app address comes from. |

## Technical reference documents in other folders

| Subsystem | Document | What you learn |
|---|---|---|
| Platform and apps | [`platform-architecture.md`](../platform-architecture.md) | The three layers, the domains, the packages, and the app invoke API. |
| Platform and apps | [`joshu-app-architecture-intro.md`](../joshu-app-architecture-intro.md) | How the companion reaches an app through skills, the app GUI, and voice, with diagrams. |
| Platform and apps | [`platform-data.md`](../platform-data.md) | The TypeScript client that apps use to read mail, calendar, and files. |
| Hermes | [`hermes-integration.md`](../hermes-integration.md) | Why Joshu customizes Hermes with skills, plugins, and environment variables instead of a fork, and where each customization goes. Also how large Hermes memory is, which sessions read it, and where the companion saves an owner rule, and which sessions the box deletes from the session history. |
| Box access | [`box-api-edge-security.md`](../vps-sandbox/box-api-edge-security.md) | Which routes of the box API a request from the internet can reach, which need a desktop session or a direct localhost request, how an admin desktop login signs in as the owner with a one-time link, and why the first account of a box must be the owner user. |
| Instance agent | [`instance-agent-protocol.md`](../vps-sandbox/instance-agent-protocol.md) | How the instance agent gets signed commands from the control plane, which commands it runs, and what each command returns. |
| Realtime goals | [`realtime-goals.md`](../realtime-goals.md) | The acknowledgment, the follow-up questions, and the results on the channel of the request, as boxes worked before owner projects. The parts that still run are the call presence and the callbacks. |
| Safety | [`agent-safety.md`](../agent-safety.md) | The three tiers that control the writes of the companion, and how the owner approves a write. |
| Mail and calendar | [`connectors.md`](../connectors.md) | How the connector apps copy mail and calendar into Markdown files, index the files, and give the companion a small set of actions. |
| Files and search | [`file-brain.md`](../file-brain.md) | How gbrain indexes the Desktop files and answers hybrid search. |
| Kanban engine | [`kanban/hermes-kanban-engine.md`](../kanban/hermes-kanban-engine.md) | How Hermes runs Kanban workers on a box, which Joshu patches change Hermes Kanban, and when Joshu stops the worker of a task. |
| Mail workers | [`kanban/mail-and-project-boards.md`](../kanban/mail-and-project-boards.md) | How one email becomes an ingress task and a track, which skills the mail workers preload and why, and how a project over the project size limit gets a split task. |
| Setup board | [`kanban/onboarding-board.md`](../kanban/onboarding-board.md) | Which setup steps a box tracks, the check that closes each step, and how the owner hears about open steps. |
| Proactive nudges | [`kanban/cross-board-readers.md`](../kanban/cross-board-readers.md) | How the hourly proactive tick picks one open question of a task, when it composes and sends a nudge, and how owner replies reach the Kanban task. |
| Teams | [`teams.md`](../teams.md) | How the companions of different owners work together in a team stand-up. |
| Whiteboard | [`jwhiteboard-developer-guide.md`](../jwhiteboard-developer-guide.md) | How the UI, the semantic model, storage, the embedded agent, and voice of jWhiteboard fit together. |
| Whiteboard | [`curatorial-whiteboard.md`](../curatorial-whiteboard.md) | The semantic and review layer beside an Excalidraw board, and its authority rules. |
| Desktop apps | [`arozos-desktop-shortcuts.md`](../arozos-desktop-shortcuts.md) | Where the names of the desktop apps live, the format of a `.shortcut` file, which stock ArozOS apps the box hides and why Code Studio stays, and how retired desktop apps leave the box. |
| Desktop look and icons | [`design/README.md`](../design/README.md) | How the theme script restyles the ArozOS desktop, how the Tango icons of the apps and the file types are built from the library in the repository, why the PDF icon is drawn by Joshu, and why the repository is the only source of icons. |
| Box stack | [`vps-sandbox/README.md`](../vps-sandbox/README.md) | The Docker stack of a box on a VPS or a local host. |
| Build | [`runtime-assets.md`](../runtime-assets.md) | Why the files that the API reads at run time must be copied to `dist/`. |
| Repositories | [`oss-fleet-sync.md`](../oss-fleet-sync.md) | How the public repository and the fleet repository stay aligned. |

## What a technical reference document has

Each technical reference document has these sections, in this order. A short document can join two sections, but it must keep the content of each.

1. **Purpose**: what the subsystem does, in two or three sentences.
2. **Motivation**: the problem that the subsystem solves, and the constraints that shaped the design (for example cost, privacy, or a limit of an upstream project).
3. **Architecture**: the components, the boundary of each component, the data that each component owns, and how the components connect. This section has an Archify diagram of the subsystem, exported as SVG and embedded, with the source of the diagram in `diagrams/`. A Mermaid diagram can add a second view.
4. **Theory of operation**: what happens at run time, step by step, and the mental model that a developer needs to predict the behavior of the subsystem.
5. **Design decisions**: one entry for each important decision, with the date, the decision, the alternatives that were considered, and the reason that the decision won. When a later decision replaces an entry, keep the entry and write which entry replaces it.
6. **Limits and failure modes**: what the subsystem does not do, what can go wrong, and how the subsystem recovers.
7. **Code map**: the main files, the entry points, the configuration, and the tests.

Write about the current design. The design decisions section is the only place for history; release notes and GitHub issues hold the rest.
