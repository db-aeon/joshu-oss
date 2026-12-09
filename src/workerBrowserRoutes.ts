/**
 * Routes of the worker browsers (change worker-browsers, spec shared-browser).
 *
 * The `pre_tool_call` hook and the browser provider of the Hermes plugin `joshu-runtime-guard`
 * call the localhost routes. jWeb calls the route of the browser list with the desktop session
 * of the owner.
 */
import type { Request, Response, Router } from "express";

import type { CloudBrowserRestartNotice } from "./cloudBrowser.js";
import { isDirectLocalhostRequest } from "./httpLocalhost.js";
import {
  WorkerBrowserError,
  ensureWorkerBrowser,
  listWorkerBrowsers,
  stopWorkerBrowser,
  workerBrowserRelayUrl,
  workerIdentity,
  type BrowserCaller,
} from "./workerBrowsers.js";

function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** The caller of a browser call, from the body that the hook of Hermes sends. */
export function browserCallerFromBody(body: unknown): BrowserCaller {
  const record = (body ?? {}) as Record<string, unknown>;
  return {
    hermesTaskId: readString(record.hermesTaskId),
    hermesSessionId: readString(record.hermesSessionId),
    kanbanTaskId: readString(record.kanbanTaskId),
    kanbanBoard: readString(record.kanbanBoard),
  };
}

export type BrowserEnsureDeps = {
  /** True when the shared browser is a Browser Use Cloud session. */
  cloud: boolean;
  /** Wakes the shared browser. Returns the address of its CDP relay and the generation of the relay. */
  ensureShared: () => Promise<{ cdpUrl: string; generation?: number | string }>;
  /** The restart notice of one browser, one time. "" is the shared browser. */
  takeNotice: (browser: string) => CloudBrowserRestartNotice | null;
};

/**
 * The answer of `POST /api/browser/ensure`. The field `session` is the session name that Joshu
 * sets for the browser call: "" for a conversation with the owner (the shared browser), and the
 * name of the worker browser for a worker and for a run of a Hermes cron job. The route also
 * makes sure that the browser runs, so the browser provider of Hermes only reads an address that
 * is ready: Hermes starts a browser inside the stack container when a provider fails.
 */
export async function browserEnsureAnswer(
  caller: BrowserCaller,
  deps: BrowserEnsureDeps,
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!deps.cloud) return { status: 200, body: { ok: true, backend: "local", cdpUrl: "" } };
  const identity = workerIdentity(caller);
  if (identity) {
    try {
      const ready = await ensureWorkerBrowser(identity);
      const restarted = deps.takeNotice(identity.name);
      return {
        status: 200,
        body: {
          ok: true,
          backend: "cloud",
          session: ready.name,
          generation: ready.generation,
          ...(restarted ? { restarted } : {}),
        },
      };
    } catch (err) {
      const code = err instanceof WorkerBrowserError ? err.code : "browser_unavailable";
      console.warn(`[worker-browser] ensure of ${identity.name} failed (${code}): ${(err as Error).message}`);
      return {
        status: code === "browser_busy" ? 409 : 502,
        body: { ok: false, backend: "cloud", session: identity.name, error: code },
      };
    }
  }
  try {
    const shared = await deps.ensureShared();
    // One-time notice after an idle stop: the hook returns it as error browser_restarted, so the
    // companion does not blame the website.
    const restarted = deps.takeNotice("");
    return {
      status: 200,
      body: {
        ok: true,
        backend: "cloud",
        session: "",
        cdpUrl: shared.cdpUrl,
        ...(shared.generation !== undefined ? { generation: shared.generation } : {}),
        ...(restarted ? { restarted } : {}),
      },
    };
  } catch (err) {
    console.warn(`[cloud-browser] ensure for Hermes failed: ${(err as Error).message}`);
    return { status: 502, body: { ok: false, backend: "cloud", session: "", error: "browser_unavailable" } };
  }
}

/**
 * The end of a run of Hermes. Joshu stops the worker browser of a run of a Hermes cron job. A
 * Kanban worker keeps its browser, because the Kanban task decides, and a conversation with the
 * owner has no worker browser. Returns the name of the stopped browser, or "".
 */
export async function browserRunEnded(caller: BrowserCaller): Promise<string> {
  const identity = workerIdentity(caller);
  if (!identity || identity.kind !== "cron") return "";
  return (await stopWorkerBrowser(identity.name, "run_ended")) ? identity.name : "";
}

export function registerWorkerBrowserRoutes(
  router: Router,
  deps: {
    cloud: () => boolean;
    /** Address of the CDP relay of the shared browser. */
    sharedRelayUrl: () => string;
    verifyDesktopSession: (req: Request) => Promise<boolean>;
  },
): void {
  const localhostOnly = (req: Request, res: Response): boolean => {
    if (isDirectLocalhostRequest(req)) return true;
    res.status(403).json({ error: "localhost-only" });
    return false;
  };

  /**
   * The browser provider of Hermes reads the address of a browser here. No `name` is the shared
   * browser. The address is a CDP relay on localhost: the Browser Use address stays in the server.
   */
  router.get("/api/browser/address", (req: Request, res: Response) => {
    if (!localhostOnly(req, res)) return;
    res.setHeader("Cache-Control", "no-store");
    const name = readString(req.query.name);
    const cdpUrl = !deps.cloud() ? "" : name ? workerBrowserRelayUrl(name) : deps.sharedRelayUrl();
    if (!cdpUrl) {
      res.status(404).json({ ok: false, error: "browser_not_running" });
      return;
    }
    res.json({ ok: true, name, cdpUrl });
  });

  /**
   * Hermes closed the session of a worker browser (`close_session` of the browser provider): no
   * call used it for `browser.inactivity_timeout`, or the Hermes process ended. Joshu stops the
   * browser, unless a browser handoff of that browser is pending.
   */
  router.post("/api/browser/close", async (req: Request, res: Response) => {
    if (!localhostOnly(req, res)) return;
    const name = readString((req.body as Record<string, unknown> | undefined)?.name);
    const stopped = name ? await stopWorkerBrowser(name, "closed") : false;
    res.json({ ok: true, stopped });
  });

  /** Hook `on_session_end` of Hermes: a run ended. */
  router.post("/api/browser/run-ended", async (req: Request, res: Response) => {
    if (!localhostOnly(req, res)) return;
    const stopped = deps.cloud() ? await browserRunEnded(browserCallerFromBody(req.body)) : "";
    res.json({ ok: true, stopped: Boolean(stopped) });
  });

  /** The browser list of jWeb: one row for each worker browser. Desktop session of the owner only. */
  router.get("/api/browser/workers", async (req: Request, res: Response) => {
    if (!(await deps.verifyDesktopSession(req))) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true, browsers: deps.cloud() ? await listWorkerBrowsers() : [] });
  });
}
