import type { Request, Response, Router } from "express";
import fs from "node:fs";
import path from "node:path";
import { verifyArozosDesktopSession } from "./httpLocalhost.js";
import { locateDesktopPath, type DesktopItem } from "./desktopPathLookup.js";
import { resolveJoshuFilesPaths } from "./joshuFilesPaths.js";


/** Resolve a user path under a root; reject traversal. */
export function resolveUnderRoot(rootDir: string, relativePath: string): string | null {
  const cleaned = relativePath.replace(/^\/+/, "").replace(/\\/g, "/");
  if (!cleaned || cleaned.includes("..")) return null;
  const abs = path.resolve(rootDir, cleaned);
  const root = path.resolve(rootDir);
  if (!abs.startsWith(`${root}${path.sep}`) && abs !== root) return null;
  return abs;
}

export type PathRoot = "files" | "desktop";

function resolveReadWriteTarget(
  paths: NonNullable<ReturnType<typeof resolveJoshuFilesPaths>>,
  rel: string,
  root: PathRoot,
): { abs: string; rel: string; root: PathRoot } | null {
  const base = root === "desktop" ? paths.desktopRoot : paths.filesRoot;
  const abs = resolveUnderRoot(base, rel);
  if (!abs) return null;
  return { abs, rel: rel.replace(/^\/+/, "").replace(/\\/g, "/"), root };
}

function contentTypeFor(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case ".md":
      return "text/markdown; charset=utf-8";
    case ".json":
    case ".excalidraw":
      return "application/json; charset=utf-8";
    case ".html":
      return "text/html; charset=utf-8";
    default:
      return "application/octet-stream";
  }
}

/** Allow ArozOS subservices (e.g. jWhiteboard on :8787) to call Joshu files API on :8788. */
function setFilesApiCors(req: Request, res: Response): void {
  const origin = req.headers.origin;
  if (!origin) return;
  try {
    const { hostname } = new URL(origin);
    if (hostname === "127.0.0.1" || hostname === "localhost") {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type");
      res.setHeader("Vary", "Origin");
    }
  } catch {
    /* ignore bad Origin */
  }
}

export function parseRoot(raw: unknown): PathRoot {
  return raw === "desktop" ? "desktop" : "files";
}

/** The most names that one request of `files/locate` can ask about, and the longest name. */
const LOCATE_MAX_NAMES = 200;
const LOCATE_MAX_LENGTH = 1024;

export interface FilesRouteDeps {
  /** The owner check of the files routes. Tests pass their own. */
  readonly allowRequest?: (req: Request) => boolean | Promise<boolean>;
}

/**
 * The files routes read and write each file of the owner, so each request needs a desktop
 * session that ArozOS confirms, or a direct localhost request (Hermes, the plugins, and the
 * Joshu API itself). Headers and a cookie alone are not enough: anyone can send them (issue #360).
 */
export function registerFilesRoutes(router: Router, deps: FilesRouteDeps = {}): void {
  const allowed = deps.allowRequest ?? verifyArozosDesktopSession;
  router.options("/api/files/context", (req, res) => {
    setFilesApiCors(req, res);
    res.status(204).end();
  });
  router.options("/api/files/read", (req, res) => {
    setFilesApiCors(req, res);
    res.status(204).end();
  });
  router.options("/api/files/write", (req, res) => {
    setFilesApiCors(req, res);
    res.status(204).end();
  });

  router.get("/api/files/context", async (req, res) => {
    setFilesApiCors(req, res);
    if (!(await allowed(req))) {
      res.status(403).json({ error: "files/context is desktop-session-only" });
      return;
    }
    const paths = resolveJoshuFilesPaths(process.cwd());
    if (!paths) {
      res.status(503).json({ error: "joshu files paths unavailable" });
      return;
    }
    res.json({
      filesRoot: paths.filesRoot,
      desktopRoot: paths.desktopRoot,
      arozUser: paths.arozUser,
      joshuFilesDirName: paths.joshuFilesDirName,
      arozPathPrefix: `user:/Desktop/${paths.joshuFilesDirName}`,
      arozDesktopPrefix: "user:/Desktop",
      linkScheme: "joshu://",
    });
  });

  /**
   * Desktop links of jChat (change jchat-desktop-links): which of these names, as the companion wrote
   * them, are folders, files, or apps of the owner. A name that is not there is not in the answer.
   */
  router.post("/api/files/locate", async (req: Request, res: Response) => {
    if (!(await allowed(req))) {
      res.status(403).json({ error: "files/locate is desktop-session-only" });
      return;
    }
    const paths = resolveJoshuFilesPaths(process.cwd());
    if (!paths) {
      res.status(503).json({ error: "joshu files paths unavailable" });
      return;
    }
    const names = (req.body as { names?: unknown } | undefined)?.names;
    if (!Array.isArray(names) || names.length > LOCATE_MAX_NAMES) {
      res.status(400).json({ error: `body.names must be a list of at most ${LOCATE_MAX_NAMES} names` });
      return;
    }
    const found: Array<{ name: string; item: DesktopItem }> = [];
    for (const name of names) {
      if (typeof name !== "string" || name.length > LOCATE_MAX_LENGTH) continue;
      const item = locateDesktopPath(paths, name);
      if (item) found.push({ name, item });
    }
    res.json({ found });
  });

  router.get("/api/files/read", async (req: Request, res: Response) => {
    setFilesApiCors(req, res);
    if (!(await allowed(req))) {
      res.status(403).json({ error: "files/read is desktop-session-only" });
      return;
    }

    const paths = resolveJoshuFilesPaths(process.cwd());
    if (!paths) {
      res.status(503).json({ error: "joshu files paths unavailable" });
      return;
    }

    const rel = typeof req.query.path === "string" ? req.query.path.trim() : "";
    if (!rel) {
      res.status(400).json({ error: "query path required" });
      return;
    }

    const root = parseRoot(req.query.root);
    const target = resolveReadWriteTarget(paths, rel, root);
    if (!target) {
      res.status(400).json({ error: "invalid path" });
      return;
    }

    if (!fs.existsSync(target.abs) || !fs.statSync(target.abs).isFile()) {
      res.status(404).json({ error: "file not found", path: target.rel, root: target.root });
      return;
    }

    const buf = fs.readFileSync(target.abs);
    res.setHeader("Content-Type", contentTypeFor(target.abs));
    // A browser that opens an HTML file here runs its scripts without the desktop session, as ArozOS does at /media/.
    res.setHeader("Content-Security-Policy", "sandbox allow-scripts");
    res.setHeader("X-Joshu-Files-Path", target.rel);
    res.setHeader("X-Joshu-Files-Root", target.root);
    res.send(buf);
  });

  /**
   * Write UTF-8 text under joshu's files (default) or the ArozOS Desktop tree.
   * Used by jNotes (Milkdown) so agents and the UI can persist markdown without
   * going through ArozOS AGI filelib.
   */
  router.post("/api/files/write", async (req: Request, res: Response) => {
    setFilesApiCors(req, res);
    if (!(await allowed(req))) {
      res.status(403).json({ error: "files/write is desktop-session-only" });
      return;
    }

    const paths = resolveJoshuFilesPaths(process.cwd());
    if (!paths) {
      res.status(503).json({ error: "joshu files paths unavailable" });
      return;
    }

    const body = (req.body ?? {}) as { path?: unknown; content?: unknown; root?: unknown };
    const rel = typeof body.path === "string" ? body.path.trim() : "";
    if (!rel) {
      res.status(400).json({ error: "body.path required" });
      return;
    }
    if (typeof body.content !== "string") {
      res.status(400).json({ error: "body.content string required" });
      return;
    }

    const root = parseRoot(body.root);
    const target = resolveReadWriteTarget(paths, rel, root);
    if (!target) {
      res.status(400).json({ error: "invalid path" });
      return;
    }

    // Only allow writing text-ish documents from the markdown editor path.
    const ext = path.extname(target.abs).toLowerCase();
    if (![".md", ".markdown", ".txt", ".mdx"].includes(ext)) {
      res.status(400).json({ error: "files/write only allows .md/.markdown/.txt/.mdx" });
      return;
    }

    try {
      fs.mkdirSync(path.dirname(target.abs), { recursive: true });
      fs.writeFileSync(target.abs, body.content, "utf8");
      res.json({ ok: true, path: target.rel, root: target.root, bytes: Buffer.byteLength(body.content, "utf8") });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : "write failed",
        path: target.rel,
        root: target.root,
      });
    }
  });
}
