# Joshu documentation (open source)

Docs for **self-hosting** the Joshu box stack, building ArozOS apps, and integrating Hermes.

## Desktop apps

| Desktop label | Doc |
|---------------|-----|
| **jWeb** | [`hitl-camofox-notes.md`](hitl-camofox-notes.md) |
| **jChat** | [`hermes-chat-arozos-app.md`](hermes-chat-arozos-app.md) |
| **jMail** | [`jmail-arozos-app.md`](jmail-arozos-app.md) |
| **Connectors** | [`connectors-arozos-app.md`](connectors-arozos-app.md) |
| **Safety** | [`safety-settings-arozos-app.md`](safety-settings-arozos-app.md) |
| **Memory** | [`hermes-integration.md`](hermes-integration.md#hindsight-memory) |
| **File Brain** | [`file-brain.md`](file-brain.md) |
| **jWhiteboard** | [`jwhiteboard-user-guide.md`](jwhiteboard-user-guide.md) · [`jwhiteboard-developer-guide.md`](jwhiteboard-developer-guide.md) · [`excalidraw-sandbox.md`](excalidraw-sandbox.md) · [`technical-reference/whiteboard-media.md`](technical-reference/whiteboard-media.md) |
| **jNotes** | [`jnotes-arozos-app.md`](jnotes-arozos-app.md) |
| **Schedules** | [`schedules-arozos-app.md`](schedules-arozos-app.md) |
| **Welcome** | [`welcome-onboarding.md`](welcome-onboarding.md) |
| **jTerm** | [`jterm-arozos-app.md`](jterm-arozos-app.md) |
| **Telephone** | [`telephone-arozos-app.md`](telephone-arozos-app.md) — box number, owner mobile, think passphrase |
| **Office** | [`office-arozos-app.md`](office-arozos-app.md) — opens and edits Word, Excel, PowerPoint, CSV, and Markdown files |
| **Multiplayer** | [`teams.md`](teams.md#the-multiplayer-app) — teams of companions: a group chat of the team with team cards |
| **Research** | [`research-arozos-app.md`](research-arozos-app.md) · [`technical-reference/research-reports.md`](technical-reference/research-reports.md) — Research reports and recurring reports |

Shortcut format: [`arozos-desktop-shortcuts.md`](arozos-desktop-shortcuts.md).

## Start here

| Topic | Doc |
|-------|-----|
| Self-host (one container, single-container mode) | [`self-host.md`](self-host.md) |
| **User manual** (a guide for the owner of a self-hosted box: what to say to your companion and what it sends back) | [`user-manual/README.md`](user-manual/README.md) |
| **Technical reference** (how each subsystem works and why: architecture, theory of operation, design decisions) | [`technical-reference/README.md`](technical-reference/README.md) |
| **System overview** (how a box is built end to end and why the main boundaries exist; read first) | [`technical-reference/system-overview.md`](technical-reference/system-overview.md) |
| **Slack chat** (Connect Slack, the Slack app of a box, tokens, first direct message; how and why) | [`technical-reference/slack-chat.md`](technical-reference/slack-chat.md) |
| **Shared browser and worker browsers** (jWeb and the handoff page, live view, active page, Browser Use tab strip, one browser for each worker; how and why) | [`technical-reference/shared-browser.md`](technical-reference/shared-browser.md) |
| **Saved logins** (the vault of Hermes, the save question of the handoff page, the logins screen of jWeb, the import from Chrome, the fill with `browser_vault`; how and why) | [`technical-reference/saved-logins.md`](technical-reference/saved-logins.md) |
| **Public apps** (the app sandbox, the public app service with its gate and its outbound proxy, the public app registry, the owner prompt that puts a public app online, the public app address; how and why) | [`technical-reference/public-apps.md`](technical-reference/public-apps.md) |
| **Owner projects** (projects and tasks across every channel: the project block, tasks as goal-mode Kanban tasks, the owner inbox, the owner outbox, the migration and rollback; how and why) | [`technical-reference/owner-projects.md`](technical-reference/owner-projects.md) |
| **Voice agent tools** (native async tool path, the delivery claim guard and the work claim guard; how and why) | [`technical-reference/voice-agent-tools.md`](technical-reference/voice-agent-tools.md) |
| **Public docs** (self-host and hosted-only blocks of the user's manual, the OSS export, and the export for www.joshu.me; how and why) | [`technical-reference/public-docs.md`](technical-reference/public-docs.md) |
| **Kanban boards** (every board, task kind, and file pointer; the Hermes dispatcher and the Joshu patches; with diagrams) | [`kanban/README.md`](kanban/README.md) |
| **Releases** | [GitHub Releases](https://github.com/db-aeon/joshu-oss/releases) |
| Box state / factory reset | [`box-state.md`](box-state.md) |
| Local dev install | [`local-installation.md`](local-installation.md) |
| Hermes integration (skills, gateway, env) | [`hermes-integration.md`](hermes-integration.md) |
| Connectors (mail, calendar, MCP) | [`connectors.md`](connectors.md) |
| **Metered providers** (fal.ai and Data Bodega, the content router; self-host: paste your own key) | [`technical-reference/metered-providers.md`](technical-reference/metered-providers.md) · [`connectors-arozos-app.md`](connectors-arozos-app.md) |
| File index + search (gbrain) | [`file-brain.md`](file-brain.md) |
| Chat with shared files | [`share-chat.md`](share-chat.md) |
| **Runtime assets** (HTML/PNG the API reads — must land in `dist/`) | [`runtime-assets.md`](runtime-assets.md) |
| Agent write safety | [`agent-safety.md`](agent-safety.md) |
| **Realtime goals** (retired; owner projects replace them. The call presence and the callbacks still run) | [`technical-reference/realtime-goals-theory-of-operation.md`](technical-reference/realtime-goals-theory-of-operation.md) · [`realtime-goals.md`](realtime-goals.md) |
| **Multiplayer teams** (companions of different owners in a team: team room, team stand-up, team cards, Multiplayer app) | [`teams.md`](teams.md) |
| Safety desktop app | [`safety-settings-arozos-app.md`](safety-settings-arozos-app.md) |
| Nylas agent inbox | [`nylas-agent-mailbox.md`](nylas-agent-mailbox.md) |
| **Executive assistant (GTD)** | [`executive-assistant.md`](executive-assistant.md) |
| App SDK + `joshu.app.json` | [`app-sdk.md`](app-sdk.md) |
| **Joshu app architecture (gentle intro)** — skills → GUI + voice | [`joshu-app-architecture-intro.md`](joshu-app-architecture-intro.md) |
| **Voice (S2S, think vs speak, instant ack, browser voice)** | [`vps-sandbox/voice-realtime.md`](vps-sandbox/voice-realtime.md) · [`vps-sandbox/voice-think-speak.md`](vps-sandbox/voice-think-speak.md) · [`vps-sandbox/web-voice.md`](vps-sandbox/web-voice.md) |
| **Twilio phone (self-host PSTN)** | [`vps-sandbox/twilio-self-host.md`](vps-sandbox/twilio-self-host.md) · [`telephone-arozos-app.md`](telephone-arozos-app.md) |
| Platform architecture + `@joshu/platform-data` | [`platform-architecture.md`](platform-architecture.md) · [`platform-data.md`](platform-data.md) |
| jWhiteboard user guide (how to run a session) | [`jwhiteboard-user-guide.md`](jwhiteboard-user-guide.md) |
| jWhiteboard developer guide (architecture, code map, runtime, debugging) | [`jwhiteboard-developer-guide.md`](jwhiteboard-developer-guide.md) |
| Curatorial Whiteboard model (CWM, authority, pointer, sidecars) | [`curatorial-whiteboard.md`](curatorial-whiteboard.md) |
| Unit tests (`npm test`) and what CI runs | [`local-installation.md` — Unit tests](local-installation.md#unit-tests) |
| Platform smoke test | `npm run test:platform-architecture` |
| App store / sideload / publishers | [`APP_STORE.md`](APP_STORE.md) |
| Third-party licenses | [`THIRD_PARTY.md`](THIRD_PARTY.md) |
| VPS / Docker architecture | [`vps-sandbox/README.md`](vps-sandbox/README.md) |
| Vanilla ArozOS theme | [`design/README.md`](design/README.md) |
| UX principles (rules for what the owner sees, hears, or has to do) | [`design/ux-principles.md`](design/ux-principles.md) |

## Managed hosting

Joshu-managed boxes with zero-touch provisioning use a **proprietary control plane** (`hello.joshu.me`). Self-hosters do not need it — see [`self-host.md`](self-host.md).

## Mail recall (agents)

Hermes skills define tool order:

1. **`mcp__gbrain__query`** over indexed `connectors/mail/` mirrors
2. **`mcp__joshu_connectors__connectors_sync_now`** to refresh mirrors
3. **Composio Gmail** as live API fallback

Details: [`connectors.md`](connectors.md), [`file-brain.md`](file-brain.md#connector-mail-and-calendar-gbrain).
