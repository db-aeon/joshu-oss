import type { Request, Response, Router } from "express";
import {
  createSnapshot,
  factoryApplySoft,
  factoryWipePersonal,
  getBoxStatus,
  listSnapshots,
  restoreSnapshot,
  resolveBoxPaths,
  runHardResetPostSteps,
  runHardResetPreflight,
  stopGbrainStack,
  writeDefaultIdentity,
  type BoxPaths,
  type SnapshotManifest,
} from "@joshu/box-state";
import { boxStateGate } from "./boxStateAccess.js";
import { isDirectLocalhostRequest } from "./httpLocalhost.js";

function isBoxMutatingAllowed(req: Request): boolean {
  return isDirectLocalhostRequest(req);
}

/**
 * The status that the Box State page shows. It names each field on purpose: the full status of
 * `getBoxStatus` holds the address of the Hindsight database with its password.
 */
function boxStatusAnswer(paths: BoxPaths) {
  const { releaseVersion, storage } = getBoxStatus(paths);
  return {
    releaseVersion,
    user: paths.arozUser,
    storage: { mode: storage.mode },
    paths: {
      desktop: paths.desktopRoot,
      files: paths.filesRoot,
      gbrain: paths.gbrainHome,
      snapshots: paths.snapshotDir,
    },
  };
}

/**
 * One snapshot as the Box State page shows it. A shared snapshot can come from the box of another
 * owner, so the answer leaves out the owner email and the storage address of the manifest.
 */
function snapshotAnswer(manifest: SnapshotManifest) {
  return {
    snapshotId: manifest.snapshotId,
    label: manifest.label,
    createdAt: manifest.createdAt,
    releaseVersion: manifest.releaseVersion,
    storageBackend: manifest.storageBackend,
    storageBoxId: manifest.storageBoxId,
    memoryIncluded: manifest.memoryIncluded,
    bytes: manifest.components?.find((component) => component.name === "archive")?.bytes,
  };
}

export function registerBoxStateRoutes(
  router: Router,
  deps?: { onHardResetComplete?: () => void | Promise<void>; allowRequest?: (req: Request) => Promise<boolean> },
): void {
  const ownerGate = boxStateGate(deps?.allowRequest);

  router.get("/api/box/status", ownerGate, (_req: Request, res: Response) => {
    try {
      res.json(boxStatusAnswer(resolveBoxPaths(process.cwd())));
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.get("/api/box/snapshots", ownerGate, async (_req: Request, res: Response) => {
    try {
      const paths = resolveBoxPaths(process.cwd());
      const snapshots = await listSnapshots(paths);
      res.json({ snapshots: snapshots.map(snapshotAnswer) });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.post("/api/box/snap", ownerGate, async (req: Request, res: Response) => {
    const shared = Boolean(req.body?.shared);
    // Every box can read a shared snapshot, so only a command on the box makes one.
    if (shared && !isDirectLocalhostRequest(req)) {
      res.status(403).json({ error: "a shared snapshot is localhost-only" });
      return;
    }
    try {
      const paths = resolveBoxPaths(process.cwd());
      const label = typeof req.body?.label === "string" ? req.body.label : undefined;
      const includeGbrain = Boolean(req.body?.includeGbrain);
      const { manifest } = await createSnapshot(paths, { label, includeGbrain, shared });
      res.json(snapshotAnswer(manifest));
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.post("/api/box/restore", async (req: Request, res: Response) => {
    if (!isBoxMutatingAllowed(req)) {
      res.status(403).json({ error: "box restore is localhost-only" });
      return;
    }
    const snapshotId = typeof req.body?.snapshotId === "string" ? req.body.snapshotId : "";
    if (!snapshotId) {
      res.status(400).json({ error: "snapshotId required" });
      return;
    }
    try {
      const paths = resolveBoxPaths(process.cwd());
      const sourceBoxId =
        typeof req.body?.sourceBoxId === "string" ? req.body.sourceBoxId : undefined;
      await restoreSnapshot(paths, snapshotId, { sourceBoxId });
      factoryApplySoft(paths);
      res.json({ ok: true, snapshotId });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.post("/api/box/factory-apply", ownerGate, (_req: Request, res: Response) => {
    try {
      const paths = resolveBoxPaths(process.cwd());
      const result = factoryApplySoft(paths);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.post("/api/box/factory-reset", async (req: Request, res: Response) => {
    if (!isBoxMutatingAllowed(req)) {
      res.status(403).json({ error: "box factory-reset is localhost-only" });
      return;
    }
    const mode = req.body?.mode === "hard" ? "hard" : "soft";
    if (mode === "hard" && req.body?.confirm !== true) {
      res.status(400).json({ error: "hard factory-reset requires confirm: true" });
      return;
    }
    try {
      const paths = resolveBoxPaths(process.cwd());
      let removed: string[] = [];
      let preflight: Awaited<ReturnType<typeof runHardResetPreflight>> | undefined;
      let postReset: Awaited<ReturnType<typeof runHardResetPostSteps>> | undefined;
      if (mode === "hard") {
        preflight = await runHardResetPreflight(paths);
        if (!preflight.ok && !preflight.skipped) {
          throw new Error(
            `Composio disconnect failed: ${preflight.error ?? preflight.errors?.join("; ") ?? "unknown"}`,
          );
        }
        const stopped = await stopGbrainStack(process.cwd(), paths.gbrainHome);
        if (!stopped.ok) {
          throw new Error(stopped.error ?? "failed to stop gbrain before factory wipe");
        }
        removed = factoryWipePersonal(paths, paths.factoryManifest);
        writeDefaultIdentity(paths, paths.factoryManifest);
        postReset = await runHardResetPostSteps(paths);
        if (!postReset.desktop.ok) {
          throw new Error(postReset.desktop.error ?? "failed to restore factory desktop shortcuts");
        }
      }
      const applied = factoryApplySoft(paths);
      if (mode === "hard" && deps?.onHardResetComplete) {
        void Promise.resolve(deps.onHardResetComplete()).catch((err: unknown) => {
          console.warn(
            `[box-state] Hermes resync after hard reset failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      }
      res.json({ ok: true, mode, removed, preflight, postReset, ...applied });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });
}
