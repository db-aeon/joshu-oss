/**
 * Routes of the logins screen of jWeb (change saved-logins, spec saved-logins).
 *
 * Only the owner changes the saved logins (design decision 10): each route needs the desktop
 * session of the owner and refuses a call from the box itself, so a tool of the companion cannot
 * reach it. No route returns a password, also not to the owner.
 *
 * Do not log a request body of these routes: it holds passwords.
 */
import express, { type NextFunction, type Request, type Response, type Router } from "express";

import { isDirectLocalhostRequest, verifyArozosDesktopSession } from "./httpLocalhost.js";
import {
  SavedLoginsError,
  listSavedLogins,
  loginOriginFromAddress,
  removeSavedLogin,
  saveLogins,
  type LoginToSave,
  type SaveLoginResult,
  type SavedLogin,
} from "./savedLogins.js";
import {
  IMPORT_MAX_BYTES,
  PasswordsFileError,
  createImportStore,
  parseChromePasswordsFile,
  type ImportStore,
} from "./savedLoginsImport.js";

/**
 * True for a request of the owner at the desktop: a desktop session that ArozOS accepts, and no
 * direct call on localhost. The other desktop routes take a direct localhost call, because tools
 * of the box use them. These routes do not, because the companion must not change a saved login.
 */
export async function ownerDesktopRequest(req: Request): Promise<boolean> {
  if (isDirectLocalhostRequest(req)) return false;
  return verifyArozosDesktopSession(req);
}

export type SavedLoginsRouteDeps = {
  ownerRequest?: (req: Request) => Promise<boolean>;
  list?: () => Promise<SavedLogin[]>;
  save?: (logins: LoginToSave[]) => Promise<SaveLoginResult[]>;
  remove?: (id: string) => Promise<boolean>;
  imports?: ImportStore;
};

function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function sameLogin(saved: SavedLogin, origin: string, username: string): boolean {
  return saved.website === origin && saved.username === username;
}

function vaultFailure(res: Response, err: unknown): void {
  const code = err instanceof SavedLoginsError ? err.code : "vault_error";
  // The message of a SavedLoginsError holds no password (src/savedLogins.ts).
  console.warn(`[saved-logins] ${code}: ${(err as Error).message}`);
  res.status(code === "vault_unavailable" ? 503 : 502).json({ error: code });
}

export function registerSavedLoginsRoutes(router: Router, deps: SavedLoginsRouteDeps = {}): void {
  const ownerRequest = deps.ownerRequest ?? ownerDesktopRequest;
  const list = deps.list ?? (() => listSavedLogins());
  const save = deps.save ?? ((logins: LoginToSave[]) => saveLogins(logins));
  const remove = deps.remove ?? ((id: string) => removeSavedLogin(id));
  const imports = deps.imports ?? createImportStore();

  const ownerOnly = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (!(await ownerRequest(req))) {
      res.status(401).json({ error: "owner_session_required" });
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    next();
  };

  /** The saved logins: website and username of each. */
  router.get("/api/logins", ownerOnly, async (_req: Request, res: Response) => {
    try {
      res.json({ ok: true, logins: await list() });
    } catch (err) {
      vaultFailure(res, err);
    }
  });

  /** The owner adds a login in the logins screen. The address always gets the scheme `https`. */
  router.post("/api/logins", ownerOnly, async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const origin = loginOriginFromAddress(readString(body.address));
    const username = readString(body.username);
    const password = typeof body.password === "string" ? body.password : "";
    if (!origin) {
      res.status(400).json({ error: "invalid_address" });
      return;
    }
    if (!username || !password) {
      res.status(400).json({ error: "username_and_password_required" });
      return;
    }
    try {
      const [result] = await save([{ origin, username, password }]);
      if (!result || !result.ok) {
        res.status(502).json({ error: "not_saved" });
        return;
      }
      res.json({ ok: true, login: result.login, replaced: result.replaced });
    } catch (err) {
      vaultFailure(res, err);
    }
  });

  /**
   * The owner picks the passwords file of Chrome. The body is the text of the file. The answer
   * lists the website and the username of each row, and the token of the import.
   */
  router.post(
    "/api/logins/import/upload",
    ownerOnly,
    express.text({ type: () => true, limit: IMPORT_MAX_BYTES }),
    async (req: Request, res: Response) => {
      const text = typeof req.body === "string" ? req.body : "";
      if (!text.trim()) {
        res.status(400).json({ error: "empty_file" });
        return;
      }
      let parsed;
      try {
        parsed = parseChromePasswordsFile(text);
      } catch (err) {
        if (err instanceof PasswordsFileError) {
          res.status(400).json({ error: err.code });
          return;
        }
        throw err;
      }
      let saved: SavedLogin[];
      try {
        saved = await list();
      } catch (err) {
        vaultFailure(res, err);
        return;
      }
      const token = imports.put(parsed.rows);
      res.json({
        ok: true,
        token,
        skipped: parsed.skipped,
        rows: parsed.rows.map((row, index) => ({
          index,
          website: row.origin,
          username: row.username,
          saved: saved.some((login) => sameLogin(login, row.origin, row.username)),
        })),
      });
    },
    // A file over the limit, or a body that the parser cannot read.
    (err: unknown, _req: Request, res: Response, next: NextFunction) => {
      const status = (err as { status?: number; statusCode?: number })?.status;
      if (status === 413) {
        res.status(413).json({ error: "file_too_large", maxBytes: IMPORT_MAX_BYTES });
        return;
      }
      if (status === 400 || status === 415) {
        res.status(400).json({ error: "not_a_passwords_file" });
        return;
      }
      next(err);
    },
  );

  /** Saves the ticked rows of the file and drops each other row. The token works one time. */
  router.post("/api/logins/import", ownerOnly, async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rows = imports.take(readString(body.token));
    if (!rows) {
      res.status(410).json({ error: "import_expired" });
      return;
    }
    const ticked = new Set(
      (Array.isArray(body.indexes) ? body.indexes : []).filter(
        (value): value is number => Number.isInteger(value) && (value as number) >= 0 && (value as number) < rows.length,
      ),
    );
    const picked = [...ticked].sort((a, b) => a - b).map((index) => rows[index]!);
    try {
      const results = picked.length > 0 ? await save(picked.map((row) => ({ ...row }))) : [];
      const savedCount = results.filter((result) => result.ok).length;
      res.json({ ok: true, saved: savedCount, failed: results.length - savedCount });
    } catch (err) {
      vaultFailure(res, err);
    } finally {
      // The server keeps no row of the file, ticked or not.
      for (const row of rows) row.password = "";
    }
  });

  /** The owner closed the list without an import: the server drops the rows at once. */
  router.post("/api/logins/import/cancel", ownerOnly, (req: Request, res: Response) => {
    imports.drop(readString((req.body as Record<string, unknown> | undefined)?.token));
    res.json({ ok: true });
  });

  /** The owner removes a saved login. */
  router.delete("/api/logins/:id", ownerOnly, async (req: Request, res: Response) => {
    try {
      const removed = await remove(readString(req.params.id));
      if (!removed) {
        res.status(404).json({ error: "login_not_found" });
        return;
      }
      res.json({ ok: true });
    } catch (err) {
      vaultFailure(res, err);
    }
  });
}
