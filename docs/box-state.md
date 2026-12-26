# Box state (self-host)

Joshu boxes have **factory** defaults (repo seeds) and **personal** state (files, Hermes memory, connectors). Self-hosters manage both via the CLI or the HTTP API. The Box State page (**Settings → About → Joshu** in ArozOS) shows the status and the snapshots, makes a snapshot, and runs the soft apply.

Managed fleet snapshot wiring (GCS namespaces, control plane env) lives in the private **`joshu`** and **`joshu-control-plane`** repositories — not in this OSS tree.

## CLI

```bash
npm run box -- status
npm run box -- factory-apply          # soft — seed missing templates only
npm run box -- factory-reset --mode hard --confirm
```

## Hard factory reset

Clears personal Desktop files, Hermes user config (`~/.hermes/skills/`, `cron/`, sessions), Hindsight memories, gbrain index contents, and **Composio OAuth connections** (cloud-side disconnect so mail mirrors do not re-sync).

**Does not clear:** product secrets in `.env` / `instance.env`, repo factory seeds, or GCS backups (restore explicitly with `box restore`).

Also available:

- `POST /joshu/api/box/factory-reset` with `{ "mode": "hard", "confirm": true }`, only from the box itself (see the next section)

## Restore and hard reset on a box

The Box State page has no restore and no hard reset. The box image has no `npm run box`, so call the routes from a command line in the container of the box, for example in jTerm:

```bash
# Restore a snapshot. The id is in the list on the Box State page.
curl -sS -X POST http://127.0.0.1:8788/joshu/api/box/restore \
  -H 'Content-Type: application/json' -d '{"snapshotId":"<snapshot-id>"}'

# Hard factory reset. It deletes the personal state of the box.
curl -sS -X POST http://127.0.0.1:8788/joshu/api/box/factory-reset \
  -H 'Content-Type: application/json' -d '{"mode":"hard","confirm":true}'
```

A restore replaces the files and the memory of the box with the files and the memory of the snapshot. Some services can need a restart after it.

The snapshots of a box are in `/opt/joshu/.local/snapshots`, unless `JOSHU_SNAPSHOT_DIR` names another folder. That folder is in the container, so an update to a newer image removes them. Copy an archive to another place before an update if you need it later.

After hard reset, start a **new jChat** session. Companion persona (`SOUL.md`) is reset to factory defaults from [`factory/manifest.yaml`](../factory/manifest.yaml) unless you set identity fields in `/etc/joshu/instance.env` — see [`self-host.md`](self-host.md).

### Manual connector disconnect (without full reset)

```bash
npx tsx scripts/box-wipe-connectors.ts
```

Requires `COMPOSIO_API_KEY` in the running stack environment.

## Related docs

- [`connectors.md`](connectors.md#hard-factory-reset) — Composio + mail mirrors
- [`welcome-onboarding.md`](welcome-onboarding.md) — Welcome app after reset
- [`file-brain.md`](file-brain.md) — gbrain re-init after wipe
- [`hermes-integration.md`](hermes-integration.md) — Hermes config split

Implementation: [`packages/box-state/`](../packages/box-state/).
