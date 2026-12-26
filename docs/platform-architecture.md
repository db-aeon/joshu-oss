# Joshu platform architecture

Single entry point for how Joshu apps, agents, and shared data fit together.

**New here?** Start with the narrative guide: [**Joshu app architecture — gentle introduction**](joshu-app-architecture-intro.md) (skills → GUI + voice pathways, diagrams). This page is the compact reference.

**Status:** Phases 1–4 shipped in the box stack (June 2026). New apps should follow this model; legacy REST/MCP routes remain under the hood.

## Three layers

```text
┌─────────────────────────────────────────────────────────────┐
│  App layer (per app)                                        │
│  joshu.app.json · Vite UI · optional app SKILL.md · actions │
└───────────────────────────┬─────────────────────────────────┘
                            │
┌───────────────────────────▼─────────────────────────────────┐
│  Platform data plane (shared)                                 │
│  connections · mail/calendar mirrors · files (gbrain) · memory│
└───────────────────────────┬─────────────────────────────────┘
                            │
┌───────────────────────────▼─────────────────────────────────┐
│  Runtime adapters (hidden from app devs)                    │
│  POST /api/apps/:id/invoke · POST /api/ag-ui/run · MCP codegen│
└───────────────────────────────────────────────────────────────┘
```

| Layer | You build | You do not learn |
|-------|-----------|------------------|
| App | UI + manifest + optional skill | Raw MCP ports, connector path layout |
| Platform data | `@joshu/platform-data` calls | `:8794` gbrain, `:8795` connectors MCP |
| Runtime | — (box provides) | Hermes gateway internals |

**Design rules**

- Platform owns connections, cache, and index. **Connectors** app = OAuth admin only.
- **Cache before live** — use `tier: cache | live | sync` in platform-data; skills say *when*, SDK says *how*.
- **One handler, many wires** — manifest `agent.actions` → invoke API → same code as MCP tools.
- **Skills = procedure, platform = mechanics** — `joshu-mail` / `joshu-brain` stay shared; app skills cover UX-only flows.

## Domains

| Domain | Store | App SDK | Implementation detail |
|--------|-------|---------|------------------------|
| Connections | Composio + Nylas registry | `connections.status()` | [`connectors.md`](connectors.md) |
| Mail / calendar | Mirror markdown + live APIs | `mail.*`, `calendar.*` | [`connectors.md`](connectors.md) |
| Files | gbrain index | `files.query()`, `files.getPage()` | [`file-brain.md`](file-brain.md) |
| Memory | Hindsight bank | `memory.status()`, `memory.recall()`, `memory.graph()` | [`hermes-integration.md`](hermes-integration.md#hindsight-memory) |

## Packages

| Package | Path | Role |
|---------|------|------|
| `@joshu/platform-data` | [`packages/platform-data/`](../packages/platform-data/) | Browser/Node client for platform data plane |
| `@joshu/jchat` | [`packages/jchat/`](../packages/jchat/) | The chat of jChat, which the Office panel uses too. Use it for a new chat panel in an app: [jChat](technical-reference/jchat.md) |
| `@joshu/app-agent` | [`packages/app-agent/`](../packages/app-agent/) | CopilotKit headless app chat + GUI tools — [developer guide](app-agent.md#developer-guide--add-an-agent-to-your-app) |
| `@joshu/app-sdk` | [`packages/app-sdk/`](../packages/app-sdk/) | Manifest validation CLI (`joshu-app validate`) |
| `@joshu/design-system` | [`packages/design-system/`](../packages/design-system/) | In-app UI tokens (separate from ArozOS shell) |

Build: `npm run build` (root) builds platform packages including `@joshu/app-agent`. Smoke test: `npm run test:platform-architecture`.

## App developer checklist

1. Build UI in `apps/<name>/` with `@joshu/design-system`.
2. Add `joshu.app.json` with `data.uses[]` and optional `agent` block — see [`app-sdk.md`](app-sdk.md).
3. Use **`@joshu/platform-data`** for all domain I/O (reference: [`jmail-arozos-app.md`](jmail-arozos-app.md)).
4. Declare platform skills in `agent.usesSkills` (e.g. `joshu-mail`); bundle app-specific skills under `skills/` for sideload.
5. Optional headless actions → `agent.actions` → `POST /joshu/api/apps/:id/invoke`.
6. Optional **embedded agent chat** → follow the [**embedded app cookbook**](app-agent.md#embedded-app-cookbook-any-domain--not-mail-specific): `agent.guiActions[]`, `getGuiSnapshot()` with `activeView` + `listPreview`, `<app>-gui` skill, [`@joshu/app-agent`](app-agent.md#developer-guide--add-an-agent-to-your-app). Reference: [jMail](jmail-arozos-app.md#agent-chat-panel).

Validate manifests:

```bash
node packages/app-sdk/dist/cli.js validate arozos/subservice/my-app/joshu.app.json
```

### Vite alias pattern

Point `@joshu/platform-data` and (if using embedded chat) `@joshu/app-agent` at package source during dev (see [`apps/jmail/vite.config.ts`](../apps/jmail/vite.config.ts)):

```typescript
resolve: {
  alias: {
    "@joshu/platform-data": path.resolve(appRoot, "../../packages/platform-data/src/index.ts"),
    "@joshu/app-agent": path.resolve(appRoot, "../../packages/app-agent/src/index.ts"),
  },
},
```

Wrap the client in one module per app (e.g. [`apps/jmail/src/joshuData.ts`](../apps/jmail/src/joshuData.ts)):

```typescript
import { createJoshuPlatformData } from "@joshu/platform-data";
export const platform = createJoshuPlatformData({ apiBase: "/joshu/api" });
```

## Platform skills vs app skills

| Kind | Examples | Location |
|------|----------|----------|
| Platform | `joshu-mail`, `joshu-brain`, EA suite | `integrations/hermes/skills/` |
| App | `my-app-compose` (optional) | Bundle `skills/` → `$HERMES_HOME/skills/apps/<id>/` |

**Install:** [`scripts/install-joshu-app.sh`](../scripts/install-joshu-app.sh) copies bundle skills and registers `agent.skill` in `.joshu/app-skills.json`.

**At each start:** [`src/appSkillsSync.ts`](../src/appSkillsSync.ts) copies the skills of every app to `$HERMES_HOME/skills/apps/<id>/`. It looks in the same folders as the manifest registry: the project, then the image (`AROZ_TEMPLATE`), then the data root (`AROZ_DATA`). The first folder that has the app wins, so an older copy in the data root cannot replace the skill of the release. There is one copy of each app skill, because Hermes does not load a skill by name when two copies of it differ.

**Allowlist merge:** [`src/hermesSkillsConfig.ts`](../src/hermesSkillsConfig.ts) merges manifest skill names + registry into the effective Hermes allowlist at gateway sync. See [`hermes-integration.md`](hermes-integration.md#disabled-skills-product-denylist).

Platform skills (`joshu-mail`, `joshu-brain`) were slimmed to reference platform-data / invoke — workflow and escalation stay in the SKILL.md files.

## App invoke API

Unified entry for GUI hooks, cron, MCP tools, and future AG-UI tool wiring.

| Route | Purpose |
|-------|---------|
| `GET /joshu/api/apps` | List manifests (`id`, `data`, `agent`) |
| `POST /joshu/api/apps/:appId/invoke` | Run a declared action |

Both routes need a desktop session or a direct localhost request. See [Box API edge security](vps-sandbox/box-api-edge-security.md).

Request body:

```json
{ "action": "syncMirror", "args": { "provider": "nylas", "ifEmpty": true } }
```

Response:

```json
{ "ok": true, "appId": "jmail", "action": "syncMirror", "result": { "threadsWritten": 42 } }
```

**Server modules**

| File | Role |
|------|------|
| [`src/appRegistry.ts`](../src/appRegistry.ts) | Load `arozos/subservice/*/joshu.app.json`; action handler registry |
| [`src/appInvokeApi.ts`](../src/appInvokeApi.ts) | HTTP routes + built-in handlers |
| [`src/appSkillsRegistry.ts`](../src/appSkillsRegistry.ts) | `.joshu/app-skills.json` for sideloaded app skills |

**Built-in handlers (pilot)**

| App | Action | Handler |
|-----|--------|---------|
| `jmail` | `connectorsStatus` | `GET /connectors/status` |
| `jmail` | `syncMirror` | `POST /connectors/mail/{provider}/sync` |
| `schedules` | `listCronJobs` | `GET /cron/jobs` |
| `excalidraw` | `listBoards`, `createBoard` | `GET` and `POST /excalidraw/boards` |
| `excalidraw` | `listMedia`, `addMedia`, `describeMedia` | `GET /excalidraw/media`, `POST /excalidraw/media`, `POST /excalidraw/media/describe` |
| `excalidraw` | `setStoryboard` | `POST /excalidraw/storyboard` |

The six actions of `excalidraw` are in [`technical-reference/whiteboard-media.md`](technical-reference/whiteboard-media.md).

Register new handlers in `registerBuiltInAppActions()` or extend the registry at install time (future).

**MCP codegen:** emit tool stubs from manifest actions:

```bash
node scripts/generate-app-mcp-tools.mjs
```

Output JSON maps each `agent.actions[]` entry to `POST /joshu/api/apps/:id/invoke`.

## AG-UI interop

Thin adapter — **no CopilotKit runtime on the box**. App UIs use [`@joshu/app-agent`](app-agent.md) (CopilotKit headless + `HttpAgent`) pointing at Joshu AG-UI.

**Developer guide:** [app-agent.md — Add an agent to your app](app-agent.md#developer-guide--add-an-agent-to-your-app)

| Endpoint | Purpose |
|----------|---------|
| `GET /joshu/api/ag-ui/info` | Agent discovery (`hermes-default`) + manifest `guiActions` |
| `POST /joshu/api/ag-ui/run` | SSE stream of AG-UI BaseEvents |
| `DELETE /joshu/api/ag-ui/session?threadId=` | Clear Hermes transcript for a chat thread (localhost) |

**Supported events:** `RUN_STARTED`, `RUN_FINISHED`, `RUN_ERROR`, `TEXT_MESSAGE_*`, `TOOL_CALL_*`, `CUSTOM` (`desktop_action`, `app_action`). The chat panel of `@joshu/app-agent` shows `RUN_ERROR` as the reply.

**GUI action pipeline** (same idea as `desktop_open` → `desktop_action`):

```text
Hermes app_gui_action → POST /app-gui-actions/enqueue
  → AG-UI drain (session key joshu-app:{appId}:{threadId})
  → CUSTOM app_action + synthesized TOOL_CALL
  → @joshu/app-agent handler → guiRef
```

| Module | Role |
|--------|------|
| [`.hermes/plugins/joshu-app-gui/`](../.hermes/plugins/joshu-app-gui/) | Hermes tool + enqueue hook |
| [`src/appGuiActionApi.ts`](../src/appGuiActionApi.ts) | Queue + validation against manifest |
| [`src/agUiApi.ts`](../src/agUiApi.ts) | SSE adapter |
| [`packages/app-agent/`](../packages/app-agent/) | Browser handlers + chat panel |

### Hermes session id and failed runs of an embedded chat

The embedded chat of an app sends a thread id `<appId>:<scope>:chat:<rev>` to `POST /joshu/api/ag-ui/run`, and the scope can hold a path, e.g., the open file of jNotes. Hermes uses the session id as a file name, so it answers 400 when the session id holds `/`, `\`, `..`, a drive prefix, or control characters, or has more than 256 characters.

Design decisions (2026-10-29):

1. The Joshu API encodes the thread id with `toHermesSessionId` (`src/agUiAppContext.ts`) only when Hermes would reject it. The function percent-encodes the characters that Hermes rejects and cuts a long id to a prefix plus a hash. We did not encode in the browser, because each client of the AG-UI route would then need the rule, and the Joshu API is the one place that talks to Hermes. We did not encode or hash every thread id, because each chat that worked before would get a new Hermes session and lose its history.
2. The Hermes session id is the only place that uses the encoded id. The session key `joshu-app:{appId}:{threadId}`, the GUI action queue, and the realtime goal session key keep the thread id, because Hermes allows `/` in a session key. `DELETE /joshu/api/ag-ui/session` encodes the thread id the same way.
3. The chat panel (`JChatCopilotThread`) shows a failed run as the reply. A `RUN_ERROR` event does not make `copilotkit.runAgent` throw, so the panel subscribes to `onRunErrorEvent` and `onRunFailed` of the agent and keeps the reason in React state. We did not add the error to the messages of the agent, because CopilotKit would then send the error text to Hermes as an assistant turn. The Joshu API logs `[ag-ui] run failed` and sends only the message of the Hermes error (`describeRunError`).

Voice uses a separate Realtime wire — see [`vps-sandbox/web-voice.md`](vps-sandbox/web-voice.md).

## Memory recall (apps)

Apps can search Hindsight semantically without MCP:

| Client | Route |
|--------|-------|
| `platform.memory.recall({ q, limit })` | `GET /joshu/api/hindsight/recall` |

Server: [`src/hindsightRecallApi.ts`](../src/hindsightRecallApi.ts).

## Reference apps

| App | Platform-data | Manifest v2 | Invoke actions |
|-----|---------------|-------------|----------------|
| **jMail** | Full migration — [`jmail-arozos-app.md`](jmail-arozos-app.md) | `data.uses: mail, connections` | `connectorsStatus`, `syncMirror` |
| **Schedules** | UI still uses `/cron/*` REST | `data.uses: connections` | `listCronJobs` (headless pilot) |

## Testing

```bash
npm run test:platform-architecture
```

Covers tier URL routing, manifest validation, app registry load, and optional live `GET /api/apps` when Joshu is on `:8788`.

## Non-goals (current)

- A2UI generative UI trees
- CopilotKit **runtime** as a box dependency (app-layer `@joshu/app-agent` is supported)
- Replacing existing REST/MCP/gbrain routes — consolidation is at the **developer boundary**

## OSS snapshot

Public docs: run [`scripts/prepare-oss-snapshot.sh`](../scripts/prepare-oss-snapshot.sh) after editing this file, [`platform-data.md`](platform-data.md), and [`app-sdk.md`](app-sdk.md).

## Related

- [`joshu-app-architecture-intro.md`](joshu-app-architecture-intro.md) — gentle intro for app developers (GUI + voice)
- [`platform-data.md`](platform-data.md) — SDK reference
- [`app-agent.md`](app-agent.md) — CopilotKit app chat SDK
- [`app-sdk.md`](app-sdk.md) — manifest v2, sideload, build pipeline
- [`connectors.md`](connectors.md) — mail/calendar implementation
- [`file-brain.md`](file-brain.md) — gbrain implementation
- [`design/README.md`](design/README.md) — ArozOS shell theme (separate from platform-data)
