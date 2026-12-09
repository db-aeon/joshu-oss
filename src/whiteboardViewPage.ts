/**
 * The whiteboard view: a page that shows one whiteboard and its media cards on a phone, without
 * the desktop apps (change media-studio-board, D11).
 *
 * `GET /whiteboard?path=<whiteboard>&open=<media card id>` serves the page from the build of
 * `apps/excalidraw`. The page gets its data from the media routes under `/api/excalidraw/`, which
 * check the desktop session themselves. A browser with no desktop session goes to the sign-in
 * page of the desktop and comes back to the same whiteboard link.
 */
import express, { type Request, type Response, type Router } from "express";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { CwmBackendError } from "./excalidraw/errors.js";
import { resolveCwmBoardPaths } from "./excalidraw/paths.js";
import { verifyArozosDesktopPageSession } from "./httpLocalhost.js";
import { resolveJoshuFilesPaths } from "./joshuFilesPaths.js";

/** The id of a media card, as the box gives it. */
const MEDIA_CARD_ID = /^obj-\d{4,}$/;
const PAGE_FILE = "view.html";

export interface WhiteboardViewRouteDeps {
  readonly projectRoot: string;
  /** The public base path of the Joshu API, for example `/joshu`. */
  readonly publicBasePath: string;
  /** The folder with the build of `apps/excalidraw`. Default: `<project root>/dist/excalidraw`. */
  readonly pageDir?: string;
  /** The files root of the owner. Tests pass their own. */
  readonly filesRoot?: () => string | null;
  readonly allowRequest?: (req: Request) => boolean | Promise<boolean>;
}

/** The address of the whiteboard view of one whiteboard, as a path on the box. */
export function whiteboardViewPath(publicBasePath: string, boardPath: string, open?: string): string {
  const query = new URLSearchParams({ path: boardPath, ...(open ? { open } : {}) });
  return `${publicBasePath.replace(/\/+$/, "")}/whiteboard?${query.toString()}`;
}

/** The whiteboard link: the address of the whiteboard view on the address of the box. */
export function whiteboardLink(boxOrigin: string, publicBasePath: string, boardPath: string, open?: string): string {
  return `${boxOrigin.replace(/\/+$/, "")}${whiteboardViewPath(publicBasePath, boardPath, open)}`;
}

/**
 * The return address for the sign-in page of the desktop, or an empty string when the address is
 * not a whiteboard view of this box. The sign-in page has the same check, so that it never sends
 * a browser to another site.
 */
export function safeWhiteboardReturnPath(raw: string, publicBasePath: string): string {
  const page = `${publicBasePath.replace(/\/+$/, "")}/whiteboard`;
  if (!raw.startsWith(`${page}?`)) return "";
  if (raw.startsWith("//") || raw.includes("\\") || /[\r\n]/.test(raw)) return "";
  return raw;
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** A small page with one message, for a whiteboard that does not exist. It shows no file. */
function messagePage(title: string, message: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#fbfaf7;color:#141413;font:15px/1.45 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:420px;padding:24px}
h1{margin:0 0 8px;font-size:18px;font-weight:600}
p{margin:0;color:#3a3936}
</style>
</head>
<body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></main></body>
</html>
`;
}

function queryText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function registerWhiteboardViewRoutes(router: Router, deps: WhiteboardViewRouteDeps): void {
  const base = deps.publicBasePath.replace(/\/+$/, "");
  const pageDir = deps.pageDir ?? path.resolve(deps.projectRoot, "dist", "excalidraw");
  const allowed = deps.allowRequest ?? verifyArozosDesktopPageSession;
  const filesRoot = deps.filesRoot ?? (() => resolveJoshuFilesPaths(deps.projectRoot)?.filesRoot ?? null);

  // The script and style files of the page. They hold no content of the owner, so they need no session.
  router.use(
    "/whiteboard/assets",
    express.static(path.join(pageDir, "assets"), { index: false, immutable: true, maxAge: "30d", fallthrough: false }),
  );

  let cachedPage: { readonly mtimeMs: number; readonly html: string } | null = null;
  const pageHtml = (): string | null => {
    const file = path.join(pageDir, PAGE_FILE);
    if (!existsSync(file)) return null;
    const mtimeMs = statSync(file).mtimeMs;
    if (cachedPage?.mtimeMs !== mtimeMs) {
      // The build names its files relative to the page. The base address makes them resolve under
      // `/whiteboard/assets/`, also when the address of the page has no slash at its end.
      const html = readFileSync(file, "utf8").replace(/<head>/i, `<head>\n    <base href="${base}/whiteboard/" />`);
      cachedPage = { mtimeMs, html };
    }
    return cachedPage.html;
  };

  router.get("/whiteboard", (req: Request, res: Response) => {
    void (async () => {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Robots-Tag", "noindex");
      res.setHeader("Referrer-Policy", "no-referrer");
      const boardPath = queryText(req.query.path);
      const openRaw = queryText(req.query.open);
      const open = MEDIA_CARD_ID.test(openRaw) ? openRaw : undefined;

      if (!(await allowed(req))) {
        // The return address is built from the checked parts, and not from the address of the request.
        const target = safeWhiteboardReturnPath(whiteboardViewPath(base, boardPath, open), base);
        res.redirect(302, `/login.html?redirect=${encodeURIComponent(target || `${base}/`)}`);
        return;
      }

      const missing = (): void => {
        res
          .status(404)
          .type("html")
          .send(
            messagePage(
              "This whiteboard does not exist",
              "The whiteboard was deleted, renamed, or moved. Ask your companion for a new link.",
            ),
          );
      };
      const root = filesRoot();
      if (!boardPath || !root) {
        missing();
        return;
      }
      try {
        const paths = resolveCwmBoardPaths(root, boardPath);
        if (!existsSync(paths.boardPath) || !statSync(paths.boardPath).isFile()) {
          missing();
          return;
        }
      } catch (error) {
        // A path outside the files of the owner, or a file that is not a whiteboard.
        if (error instanceof CwmBackendError) {
          missing();
          return;
        }
        throw error;
      }

      const html = pageHtml();
      if (!html) {
        res.status(503).type("html").send(messagePage("The whiteboard view is not ready", "Try again in a minute."));
        return;
      }
      res.status(200).type("html").send(html);
    })().catch((error) => {
      console.warn("[whiteboard-view] request failed:", error);
      if (!res.headersSent) {
        res.status(500).type("html").send(messagePage("The whiteboard view failed", "Try again in a minute."));
      }
    });
  });
}
