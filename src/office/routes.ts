/**
 * Office routes of the Joshu API (change office-editor). Caddy sends every /joshu/* request
 * here without a login check, so each route checks its caller:
 * - GET /api/office/config and GET /api/office/files: a desktop session (the Office app) or a
 *   direct localhost request.
 * - GET /api/office/file and POST /api/office/callback: a direct localhost request (the office
 *   editor in the same container) with a link token that the office editor secret signs.
 */

import type { Request, Response, Router } from "express";
import fs from "node:fs";
import { parseRoot, resolveUnderRoot } from "../filesApi.js";
import { isDirectLocalhostRequest, verifyArozosDesktopSession } from "../httpLocalhost.js";
import { resolveJoshuFilesPaths } from "../joshuFilesPaths.js";
import { resolveJoshuIdentity } from "../joshuIdentity.js";
import { listOfficeFiles } from "./fileList.js";
import {
  buildEditorConfig,
  handleSaveCallback,
  officeFileType,
  officeSecret,
  verifyCallbackBody,
  verifyLink,
  type OfficeTarget,
} from "./officeEditor.js";

export interface OfficeRouteOptions {
  projectRoot: string;
  /** Loopback base of the Joshu API, for example http://127.0.0.1:8788/joshu. */
  localApiBase: string;
}

function rootDir(projectRoot: string, target: OfficeTarget): string | null {
  const paths = resolveJoshuFilesPaths(projectRoot);
  if (!paths) return null;
  const base = target.root === "desktop" ? paths.desktopRoot : paths.filesRoot;
  return resolveUnderRoot(base, target.path);
}

function secretOr503(res: Response): Uint8Array | null {
  const secret = officeSecret();
  if (!secret) res.status(503).json({ error: "office_editor_off" });
  return secret;
}

export function registerOfficeRoutes(router: Router, opts: OfficeRouteOptions): void {
  router.get("/api/office/config", async (req: Request, res: Response) => {
    if (!(await verifyArozosDesktopSession(req))) {
      res.status(401).json({ error: "desktop_session_required" });
      return;
    }
    const secret = secretOr503(res);
    if (!secret) return;
    const target: OfficeTarget = {
      root: parseRoot(req.query.root),
      path: String(req.query.path ?? "").replace(/^\/+/, "").replace(/\\/g, "/"),
    };
    const abs = rootDir(opts.projectRoot, target);
    if (!abs) {
      res.status(400).json({ error: "invalid_path" });
      return;
    }
    if (!officeFileType(abs)) {
      res.status(400).json({ error: "unsupported_file_type" });
      return;
    }
    let stat: fs.Stats;
    try {
      stat = fs.statSync(abs);
      if (!stat.isFile()) throw new Error("not a file");
    } catch {
      res.status(404).json({ error: "not_found" });
      return;
    }
    const config = await buildEditorConfig(secret, {
      target,
      stat,
      ownerName: resolveJoshuIdentity(opts.projectRoot).owner.displayName,
      localApiBase: opts.localApiBase,
      type: req.query.type === "mobile" ? "mobile" : "desktop",
    });
    res.setHeader("Cache-Control", "no-store");
    res.json({ config });
  });

  // The file list of the Office app when the owner opens it without a file.
  router.get("/api/office/files", async (req: Request, res: Response) => {
    if (!(await verifyArozosDesktopSession(req))) {
      res.status(401).json({ error: "desktop_session_required" });
      return;
    }
    if (!secretOr503(res)) return;
    const paths = resolveJoshuFilesPaths(opts.projectRoot);
    if (!paths) {
      res.status(503).json({ error: "files_unavailable" });
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.json(listOfficeFiles(paths.desktopRoot, paths.joshuFilesDirName));
  });

  router.get("/api/office/file", async (req: Request, res: Response) => {
    const secret = officeSecret();
    const target =
      secret && isDirectLocalhostRequest(req) ? await verifyLink(secret, "file", String(req.query.t ?? "")) : null;
    const abs = target ? rootDir(opts.projectRoot, target) : null;
    if (!abs || !officeFileType(abs)) {
      res.status(403).json({ error: "forbidden" });
      return;
    }
    res.sendFile(abs, { dotfiles: "allow", headers: { "Cache-Control": "no-store" } }, (err) => {
      if (err && !res.headersSent) res.status(404).json({ error: "not_found" });
    });
  });

  router.post("/api/office/callback", async (req: Request, res: Response) => {
    const secret = officeSecret();
    const target =
      secret && isDirectLocalhostRequest(req) ? await verifyLink(secret, "callback", String(req.query.t ?? "")) : null;
    const abs = target ? rootDir(opts.projectRoot, target) : null;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const callback = secret && abs ? await verifyCallbackBody(secret, body, req.headers.authorization) : null;
    if (!secret || !abs || !callback) {
      res.status(403).json({ error: 1 });
      return;
    }
    try {
      await handleSaveCallback({ fetch, secret }, abs, callback);
      res.json({ error: 0 });
    } catch (err) {
      console.warn(`[office] save of ${target?.path} failed: ${err instanceof Error ? err.message : String(err)}`);
      res.json({ error: 1 });
    }
  });
}
