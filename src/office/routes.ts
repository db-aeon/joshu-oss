/**
 * Office routes of the Joshu API (changes office-editor and office-new-files). Caddy sends every /joshu/* request
 * here without a login check, so each route checks its caller:
 * - GET /api/office/config, GET /api/office/files, POST /api/office/new, and POST
 *   /api/office/rename: a desktop session (the Office app) or a direct localhost request.
 * - GET /api/office/file and POST /api/office/callback: a direct localhost request (the office
 *   editor in the same container) with a link token that the office editor secret signs.
 * The routes of the Office panel are in panelRoutes.ts.
 */

import type { Request, Response, Router } from "express";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseRoot, resolveUnderRoot } from "../filesApi.js";
import { isDirectLocalhostRequest, verifyArozosDesktopSession } from "../httpLocalhost.js";
import { resolveJoshuFilesPaths } from "../joshuFilesPaths.js";
import { resolveJoshuIdentity } from "../joshuIdentity.js";
import type { JChatSessionIndex } from "../jchat/sessionIndex.js";
import { joshuStateDir } from "../joshuStateDir.js";
import { resolveOwnerTimezone } from "../ownerLocalTime.js";
import { isOfficeFileKind, OfficeFileList } from "./fileList.js";
import { cleanFileName, isNewFileKind, makeNewFile, NEW_FILE_KINDS, OfficeNewFiles, renameFile } from "./newFiles.js";
import {
  buildEditorConfig,
  documentKey,
  handleSaveCallback,
  hasOfficePanel,
  officeFileType,
  officeSecret,
  sendTitle,
  verifyCallbackBody,
  verifyLink,
  type OfficeTarget,
} from "./officeEditor.js";
import { registerOfficePanelRoutes } from "./panelRoutes.js";
import { OfficeSessions } from "./sessions.js";
import { OfficeSuggestionStore } from "./suggestions.js";
import { OfficeUseLog } from "./use.js";

export interface OfficeRouteOptions {
  projectRoot: string;
  /** Loopback base of the Joshu API, for example http://127.0.0.1:8788/joshu. */
  localApiBase: string;
  /**
   * Takes a direct localhost request as the owner on the routes of the Office panel. Only for
   * tests and local development: on a box, the companion can send localhost requests, and only
   * the owner decides on a suggestion.
   */
  trustLocalhost?: boolean;
  /** The jChat sessions, so that the chat of a file follows a rename in Office. */
  chats?: Pick<JChatSessionIndex, "renameFile" | "releaseFile">;
  /** Shorter waits for tests. */
  panelTimes?: { ask: number; reconnect: number; watch: number };
}

/** The address that the browser of the owner uses, for links that the office editor loads in the browser. */
function publicOrigin(req: Request): string {
  const host = String(req.headers.host ?? "localhost");
  const name = host.split(":")[0];
  return `${name === "localhost" || name === "127.0.0.1" ? "http" : "https"}://${host}`;
}

function rootDir(projectRoot: string, target: OfficeTarget): string | null {
  const paths = resolveJoshuFilesPaths(projectRoot);
  if (!paths) return null;
  const base = target.root === "desktop" ? paths.desktopRoot : paths.filesRoot;
  return resolveUnderRoot(base, target.path);
}

/** The target that a request names. */
function targetOf(source: Record<string, unknown>): OfficeTarget {
  return { root: parseRoot(source.root), path: String(source.path ?? "").replace(/^\/+/, "").replace(/\\/g, "/") };
}

/** The id of the Office app in joshu.app.json, and its scope for the chats of a file (OfficePanel.tsx). */
const OFFICE_APP_ID = "office-app";
const chatScope = (target: OfficeTarget): string => `${target.root}:${target.path}`;

function secretOr503(res: Response): Uint8Array | null {
  const secret = officeSecret();
  if (!secret) res.status(503).json({ error: "office_editor_off" });
  return secret;
}

export function registerOfficeRoutes(router: Router, opts: OfficeRouteOptions): void {
  const stateDir = joshuStateDir(opts.projectRoot);
  const sessions = new OfficeSessions(stateDir);
  const suggestions = new OfficeSuggestionStore(stateDir);
  const use = new OfficeUseLog(stateDir);
  const fileList = new OfficeFileList();
  const newFiles = new OfficeNewFiles(stateDir, (at) => new Intl.DateTimeFormat("en-CA", { timeZone: resolveOwnerTimezone(opts.projectRoot) }).format(at));
  const hub = registerOfficePanelRoutes(router, {
    ...opts,
    sessions,
    suggestions,
    use,
    resolveTarget: (target) => rootDir(opts.projectRoot, target),
  });

  router.get("/api/office/config", async (req: Request, res: Response) => {
    if (!(await verifyArozosDesktopSession(req))) {
      res.status(401).json({ error: "desktop_session_required" });
      return;
    }
    const secret = secretOr503(res);
    if (!secret) return;
    const target = targetOf(req.query);
    const abs = rootDir(opts.projectRoot, target);
    if (!abs) {
      res.status(400).json({ error: "invalid_path" });
      return;
    }
    if (!officeFileType(abs)) {
      res.status(400).json({ error: "unsupported_file_type" });
      return;
    }
    const outdated = typeof req.query.outdated === "string" ? req.query.outdated : "";
    if (outdated) await sessions.outdated(outdated);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(abs);
      if (!stat.isFile()) throw new Error("not a file");
    } catch {
      res.status(404).json({ error: "not_found" });
      return;
    }
    const type = req.query.type === "mobile" ? "mobile" : "desktop";
    const identity = resolveJoshuIdentity(opts.projectRoot);
    const fresh = documentKey(target, stat);
    // The office editor does not take a refused key again, also when the file did not change since.
    const key = sessions.open(abs, fresh === outdated ? `${fresh}-${randomBytes(4).toString("hex")}` : fresh);
    const config = await buildEditorConfig(secret, {
      target,
      key,
      ownerName: identity.owner.displayName,
      localApiBase: opts.localApiBase,
      publicOrigin: publicOrigin(req),
      type,
    });
    use.add("opened", officeFileType(abs)!);
    if (newFiles.reopened(abs)) use.add("reopened", officeFileType(abs)!);
    res.setHeader("Cache-Control", "no-store");
    res.json({ config, key, panel: hasOfficePanel(abs, type), companionName: identity.name });
  });

  // The file list of the Office start page: ?q=<text of the name>&kind=<kind>&offset=<files that the app has>.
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
    res.json(
      await fileList.page(paths.desktopRoot, paths.joshuFilesDirName, {
        search: typeof req.query.q === "string" ? req.query.q : "",
        kind: isOfficeFileKind(req.query.kind) ? req.query.kind : undefined,
        offset: Math.max(0, Number.parseInt(String(req.query.offset ?? ""), 10) || 0),
      }),
    );
  });

  // A new file: a copy of the blank file on the owner Desktop. The Office app then opens it.
  router.post("/api/office/new", async (req: Request, res: Response) => {
    if (!(await verifyArozosDesktopSession(req))) {
      res.status(401).json({ error: "desktop_session_required" });
      return;
    }
    // Without the office editor, the owner could not open the file.
    if (!secretOr503(res)) return;
    const { kind } = (req.body ?? {}) as Record<string, unknown>;
    if (!isNewFileKind(kind)) {
      res.status(400).json({ error: "invalid_kind" });
      return;
    }
    const paths = resolveJoshuFilesPaths(opts.projectRoot);
    if (!paths) {
      res.status(503).json({ error: "files_unavailable" });
      return;
    }
    try {
      const abs = makeNewFile(paths.desktopRoot, kind);
      const target: OfficeTarget = { root: "desktop", path: path.basename(abs) };
      suggestions.start(abs);
      opts.chats?.releaseFile(OFFICE_APP_ID, chatScope(target));
      newFiles.add(abs);
      fileList.clear();
      use.add("created", NEW_FILE_KINDS[kind].type);
      res.json(target);
    } catch (err) {
      console.warn(`[office] new file failed: ${err instanceof Error ? err.message : String(err)}`);
      res.status(500).json({ error: "new_file_failed" });
    }
  });

  // A new name for an open file. `title` is false when the open windows still show the old name.
  router.post("/api/office/rename", async (req: Request, res: Response) => {
    if (!(await verifyArozosDesktopSession(req))) {
      res.status(401).json({ error: "desktop_session_required" });
      return;
    }
    const secret = secretOr503(res);
    if (!secret) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const target = targetOf(body);
    const from = rootDir(opts.projectRoot, target);
    if (!from || !officeFileType(from)) {
      res.status(400).json({ error: "invalid_path" });
      return;
    }
    const name = cleanFileName(typeof body.name === "string" ? body.name : "", path.extname(from));
    if (!name) {
      res.status(400).json({ error: "invalid_name" });
      return;
    }
    const key = typeof body.key === "string" ? body.key : "";
    let next: OfficeTarget;
    try {
      // No await from here to the last record: a save in between would bring the old name back.
      const to = renameFile(from, name);
      next = { root: target.root, path: path.posix.join(path.posix.dirname(target.path), path.basename(to)) };
      if (to !== from) {
        const chat = { scope: chatScope(next), label: path.basename(to) };
        const records = [
          () => sessions.rename(from, to),
          () => hub.rename(from, to),
          () => suggestions.rename(from, to),
          () => opts.chats?.renameFile(OFFICE_APP_ID, chatScope(target), chat),
          () => newFiles.move(from, to),
        ];
        // The file has its new name now, so a record that fails must not stop the others.
        for (const follow of records) {
          try {
            follow();
          } catch (err) {
            console.warn(`[office] a record did not follow the rename: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        fileList.clear();
      }
    } catch (err) {
      const gone = (err as NodeJS.ErrnoException).code === "ENOENT";
      console.warn(`[office] rename failed: ${err instanceof Error ? err.message : String(err)}`);
      res.status(gone ? 404 : 500).json({ error: gone ? "not_found" : "rename_failed" });
      return;
    }
    res.json({ ...next, title: await sendTitle({ fetch, secret }, key, path.posix.basename(next.path)) });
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
      const key = typeof callback.key === "string" ? callback.key : "";
      const saved = await handleSaveCallback({ fetch, secret }, abs, callback, sessions);
      if (saved) suggestions.saved(saved);
      // After the save: while it runs, a new open must still join this session.
      sessions.noteStatus(key, Number(callback.status));
      res.json({ error: 0 });
    } catch (err) {
      console.warn(`[office] save of ${target?.path} failed: ${err instanceof Error ? err.message : String(err)}`);
      res.json({ error: 1 });
    }
  });
}
