# VPS Runtime Topology

How the Joshu box stack runs on a host: the processes, paths, variables, and boot order. A box runs in single-container mode: the sandbox image is the only container, the owner data is under the data root, and the stack container also runs Caddy on port 8080, `cloudflared`, the voice service, and the instance agent. Docker Compose is deprecated. The supported way to run a box is single-container mode, as [`self-host.md`](../self-host.md) tells, and a later release removes Docker Compose. A box on a Compose host keeps working until then. The tables below name the Compose service and the Compose volume of each part for a box on a Compose host.

## Process topology

| Component | VPS Compose service | Notes |
| --- | --- | --- |
| Shared browser: local Chromium on Xvfb `:99` + Chromium supervisor (`/opt/browser/supervisor.mjs`; CDP `127.0.0.1:9222`, health `127.0.0.1:9377`) | `joshu-stack` | Started by `vps-start.sh` from `/opt/browser/entrypoint.sh`. With `JOSHU_CLOUD_BROWSER=1` the shared browser is Browser Use Cloud and local Chromium stays off |
| Joshu `node dist/server.js` on `127.0.0.1:8788` | `joshu-stack` | `PUBLIC_BASE_PATH=/joshu`; not exposed directly |
| ArozOS binary on `0.0.0.0:8787` | `joshu-stack` | Public desktop; Caddy sends `/joshu/*` to Joshu and other paths to ArozOS |
| Hindsight API (`:8888`) + local Postgres | `joshu-stack` | **Use durable volume** for Postgres data |
| Hermes gateway (child of Joshu, `api_server` on `:8642`) | `joshu-stack` | Started by Joshu (`HERMES_API_AUTO_START`) |
| Twilio WSS on Joshu upgrade handler | `joshu-stack` + `voice-realtime` | OpenAI Realtime or Gemini Live S2S on `:8792` (profile `voice-rt`) |
| Office editor: ONLYOFFICE docservice on `127.0.0.1:8000`, its converter, and its nginx on `127.0.0.1:8793` | `joshu-stack` (single-container mode only) | Started by `vps-start.sh` with `scripts/lib/office-editor.sh`, without supervisord. Caddy serves it under `/onlyoffice/`. `JOSHU_OFFICE_EDITOR=0` turns it off. See [`office-arozos-app.md`](../office-arozos-app.md) |
| Public app service: `node dist/index.js` of `packages/public-app-service`, public app gate on `127.0.0.1:8799` | `joshu-stack` (single-container mode only) | Started by `vps-start.sh` (`single_container_public_apps`) in a restart loop, with an environment of a few variables only. It starts each public app in an app sandbox with `deploy/scripts/public-app-sandbox.sh`. Caddy sends each request for a public app address to the gate. See [`../technical-reference/public-apps.md`](../technical-reference/public-apps.md) |
| — | `caddy` | TLS + routing for `customer.example.com` |
| — | `instance-agent` | Control-plane heartbeats and updates (profile `fleet`) |

## Path mapping

| Image path | VPS path (Compose volume) |
| --- | --- |
| `/opt/joshu` | `/opt/joshu` (image) |
| `/opt/hermes-agent` | `/opt/hermes-agent` (image) |
| `/opt/arozos-template` | `/opt/arozos-template` (image seed) |
| `/var/lib/arozos` | volume `joshu_arozos` |
| `/var/lib/arozos/joshu-state` | Joshu state folder (`JOSHU_STATE_DIR`) in the ArozOS volume: team rooms and memberships, proactive state, browser handoffs, SMS sessions, metered provider keys |
| `/root/.hermes` | volume `joshu_hermes` (persistent; **not** developer `~/.hermes`) |
| `/opt/joshu/.hermes/plugins` | Repo project plugins in image (`COPY .hermes`) |
| `/opt/joshu/integrations/hermes/skills-enabled.yaml` | Product skill allowlist (Joshu computes `skills.disabled` into `/root/.hermes/config.yaml` at gateway sync) |
| `/home/hindsight/.hindsight` | volume `joshu_hindsight_home` |
| `/home/hindsight/.cache/huggingface` | volume `joshu_hindsight_cache` |
| `/var/lib/postgresql/hindsight` (Postgres data dir) | volume `joshu_postgres` (**persistent**) |
| `/root/.gbrain` | volume `joshu_gbrain` (**persistent**, file-brain PGLite index) |
| `/var/lib/joshu-voice` | volume `joshu_voice_clips` (voice container only) |

In single-container mode (`JOSHU_DATA_ROOT` set, a host with no Docker), the same image paths, plus `/etc/joshu` and `/root/.hindsight`, are links to folders under the data root, and the stack container also runs Caddy on `:8080`, `cloudflared`, the voice service, and the instance agent. The list of folders is in `scripts/lib/data-root.sh`; the self-host steps are in [`self-host.md`](../self-host.md), section "Run a box".

The data root also holds `public-apps/`, with one folder for each public app (`app/`, `data/`, `run/`, and `secrets.env`), and `public-apps-deleted/`, where the folder of a deleted public app stays for 7 days. Both folders are outside the Owner Desktop. The public app registry, the status file of the public app service, and the visitor counts are in `public-apps/` of the Joshu state folder.

## Environment variables

| Variable | VPS recommendation |
| --- | --- |
| `HOST` | `127.0.0.1` (Joshu behind Caddy/ArozOS) |
| `PORT` | `8788` |
| `PUBLIC_BASE_PATH` | `/joshu` |
| `PUBLIC_AROZ_PORT` | `8787` (internal); Caddy publishes `443` |
| `CAMOFOX_AUTO_RESTART` | `false` (`vps-start.sh` default; no Docker restart of a browser container on the box) |
| `CAMOFOX_URL` | `http://127.0.0.1:9377` — health URL of the Chromium supervisor (the name is older than local Chromium) |
| `BROWSER_CDP_URL` | `http://127.0.0.1:9222` when the shared browser is local Chromium |
| `VNC_RESOLUTION` | `1024x768` — Xvfb screen size for local Chromium |
| `JOSHU_HINDSIGHT_ENABLED` | `true` with external embeddings on CPU VPS |
| `HINDSIGHT_API_DATABASE_URL` | local Postgres; **must** use volume-backed data dir |
| `HERMES_HOME` | `/root/.hermes` (volume `joshu_hermes`) |
| `JOSHU_DATA_ROOT` | Unset on a Compose host. Set to the persistent disk (for example `/data`) to start in single-container mode |
| `CLOUDFLARE_TUNNEL_TOKEN` | Single-container mode only: the token of the Cloudflare Tunnel of the box hostname |
| `JOSHU_PUBLIC_APPS_DOMAIN` | Unset on a box with a control plane. On a self-hosted box, the apps domain: a public app gets the address `https://<app name>.<apps domain>` |
| `JOSHU_PUBLIC_APP_GATE_PORT` | `8799` (default), the loopback port of the public app gate |
| `JOSHU_PUBLIC_APP_MEMORY_MB` | `512` (default), the memory share of one public app in megabytes |
| `JOSHU_PUBLIC_APPS_ROOT` | Unset: the folders of the public apps are in `<data root>/public-apps/` |
| `JOSHU_STATE_DIR` | `/var/lib/arozos/joshu-state` (set in the sandbox image). Without it, Joshu keeps its state in `<projectRoot>/.joshu`, which is in the writable layer of the container on a box |
| `JOSHU_OWNER_PROJECTS_STATE_DIR` | Unset: the task files, the project names, and the owner message record are in `owner-projects/` of the Joshu state folder |
| `TWILIO_*` | Injected per customer via instance-agent / env file |

## Boot sequence

Order is preserved in `deploy/scripts/vps-start.sh`:

1. Load secrets / `$HERMES_HOME/.env`
2. Start the shared browser: local Chromium (`/opt/browser/entrypoint.sh`) → wait `:9377/health`; skipped when `JOSHU_CLOUD_BROWSER=1`
3. Start Hindsight Postgres (if local) → Hindsight API
4. Start Joshu → wait `/joshu/api/status`
5. Bootstrap ArozOS data from template (first boot) + refresh subservices
6. Start ArozOS (under `supervisord` or separate container in Compose)
7. Instance-agent registers with control plane (VPS-only)

In single-container mode, Caddy, `cloudflared`, the office editor, the voice service, the public app service, and the instance agent start in step 1, right after the env files and the box-secrets file load. They do not wait for the Joshu API. The start script also writes the output of the stack and of each of these processes to `<data root>/logs/<service>.log`, with a UTC timestamp on each line, because a host with no Docker has no `docker logs`. A file over 20 MB moves to `<service>.log.1`. Before it loads the instance config, the start script adds the office editor secret `JOSHU_OFFICE_JWT_SECRET` to it when the key is missing, so the Joshu API and the office editor read the same secret.

In single-container mode the start script is process 1 of the container, and it can restart the box in place: on SIGUSR1 it stops every process under it and starts itself again with the environment that the container started with. The instance agent uses it for `restart`, `rotate_secrets`, and `set_aroz_password`, because it has no Docker to recreate a container. See [`instance-agent-protocol.md`](instance-agent-protocol.md), section "Restart of the box in place".

## PID files

Several services in the stack container have a PID file, which holds the process ID of the service: the gbrain MCP HTTP server (`/root/.gbrain/gbrain-mcp-http.pid`), gbrain `sync --watch` (`/root/.gbrain/gbrain-sync.pid`), the Hermes dashboard (`/root/.hermes/hermes-dashboard.pid`), the Hermes gateway (`/root/.hermes/gateway.pid`, JSON written by Hermes), the connectors MCP, the Composio MCP guard, and the fal MCP relay (`/root/.joshu/*.pid`). The start scripts and `scripts/stop-gbrain.sh` read a PID file to stop an old copy of the service before they start a new one.

The folders `/root/.gbrain` and `/root/.hermes` are persistent volumes, so their PID files stay after a restart of the stack container. After the restart, the processes start again from low PIDs, and the PID in an old PID file often belongs to a different service. In October 2026, `stop-gbrain.sh` read an old `gbrain-mcp-http.pid` whose PID belonged to `hindsight-api`, and stopped Hindsight. No script restarts Hindsight, so the memory of the box was down until an operator restarted it.

How the scripts stop the process of a PID file:

1. First, the script reads the command line of the PID (`/proc/<pid>/cmdline`, or `ps` on macOS) and checks that it contains the expected command of the service, for example `gbrain-mcp-http-server` or `hermes*gateway run`.
2. Second, if the command line matches, the script sends SIGTERM, waits, checks the command line again, and sends SIGKILL only if the same process still runs.
3. Third, if the command line does not match, the script sends no signal. It writes the PID and the command line to the log ("removing only the PID file") and removes the PID file. The script also does not treat the service as "already running".

Code: `stop_pid_file_process` and `pid_runs_command` in [`scripts/lib/pid-file.sh`](../../scripts/lib/pid-file.sh), and `pidRunsCommand` in [`src/pidFile.ts`](../../src/pidFile.ts), which the Joshu API uses before it sends a signal to the Hermes gateway. Tests: `npm run test:pid-file-kill-check` and `npm run test:gateway-stop-wait`.

Design decisions (2026-10):

- Check the command line, and match a part of it that is unique to the service. Rejected: compare the start time of the process with the modification time of the PID file, because the check is harder to read and a clock change or a copied volume makes it wrong. Rejected: stop the service only with `pkill -f`, because on a local development machine more than one stack can run, and `pkill -f` would stop the services of the other stack.
- Use one shell function for all scripts, so each script waits, rechecks, and logs in the same way. Each script sources the library from its own folder, so a script from the hotfix overlay uses the library of the same boot scripts folder.
- `stop-gbrain.sh` only removes `gbrain-embed.pid` and sends no signal, because no script writes that PID file now, and the PID in an old file can belong to any process.
- The Joshu API uses the same check in TypeScript before it sends SIGTERM or SIGKILL to the PID of the Hermes gateway, because `gateway.pid` is on a persistent volume too. It sends SIGKILL only when the process outlives its stop; see the decision "A new gateway starts only after the old process ended" in [`system-overview.md`](../technical-reference/system-overview.md#design-decisions).

## Image build

`deploy/Dockerfile` stages:

- Base: `debian:trixie-slim` (`ARG BASE_IMAGE`) + apt packages (ffmpeg, Postgres, `chromium`, `xvfb`, fonts); Go in the builder stage for the ArozOS build
- Hermes: pinned `hermesRef` / `HERMES_AGENT_REF` from [`deploy/RELEASE.json`](../../deploy/RELEASE.json), venv, image extras parity
- ArozOS: build from `vendor/arozos` → `/opt/arozos-template`
- Joshu: `npm run build:deploy` (includes `copy-runtime-assets.mjs` → `dist/`), app bundles → template subservices
- Shared browser: `browser/chromium/` (supervisor, entrypoint, local proxy) → `/opt/browser/`
- Skill harness: pi at the version of `deploy/pi/package.json` → `/opt/pi/` (plugin `joshu-skill-harness`)

Build locally:

```bash
npm run vps:predeploy
npm run vps:build-image
```

## Health endpoints

| Check | URL |
| --- | --- |
| Joshu status | `http://127.0.0.1:8788/joshu/api/status` |
| Instance deep health | `http://127.0.0.1:8788/joshu/api/instance/health` |
| Twilio readiness | `http://127.0.0.1:8788/joshu/api/twilio/health` |
| ArozOS | `http://127.0.0.1:8787/` (login page) |
| Shared browser (local Chromium supervisor) | `http://127.0.0.1:9377/health` |
| Instance agent | `http://127.0.0.1:8790/health` |

## Box without a container

A box with no container, installed on the host with systemd services, is not supported. The image build installs and patches Hermes, the Python environments, Chromium, ArozOS, Bun, gbrain, Postgres, and Caddy, and an install script on the host would have to repeat each step for each operating system. [`system-overview.md`](../technical-reference/system-overview.md) gives the reasons in its design decisions.
