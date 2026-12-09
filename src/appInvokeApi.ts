/**
 * POST /joshu/api/apps/:appId/invoke — unified app action entry (GUI, cron, MCP, AG-UI tools).
 */

import type { NextFunction, Request, Response, Router } from "express";
import {
  getAppActionHandler,
  getAppManifest,
  loadAppManifests,
  registerAppAction,
  type JoshuAppManifest,
} from "./appRegistry.js";
import { registerManifestInvokeHandlers } from "./appInvokeRegistry.js";
import { verifyArozosDesktopSession } from "./httpLocalhost.js";
import { resolveJoshuPublicApiBase } from "./ownerChannel/publicUrl.js";
import { whiteboardViewPath } from "./whiteboardViewPage.js";

function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

async function joshuJson<T>(apiBase: string, pathname: string, init?: RequestInit): Promise<T> {
  const url = `${apiBase.replace(/\/+$/, "")}${pathname.startsWith("/") ? pathname : `/${pathname}`}`;
  const res = await fetch(url, init);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(
      body && typeof body === "object" && "error" in body
        ? String((body as { error: unknown }).error)
        : `Request failed: ${res.status}`,
    );
  }
  return body as T;
}

export function registerBuiltInAppActions(apiBase: string): void {
  registerAppAction("jmail", "connectorsStatus", async () =>
    joshuJson(apiBase, "/connectors/status", { cache: "no-store" }),
  );

  registerAppAction("jmail", "syncMirror", async (args) => {
    const provider = readString(args.provider) || "nylas";
    return joshuJson(apiBase, `/connectors/mail/${provider}/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        limit: Number(args.limit) || 100,
        days: Number(args.days) || 7,
        ifEmpty: args.ifEmpty === true,
        connectedAccountId: readString(args.connectedAccountId) || undefined,
      }),
    });
  });

  registerAppAction("schedules", "listCronJobs", async () =>
    joshuJson(apiBase, "/cron/jobs", { cache: "no-store" }),
  );

  // jWhiteboard: what the companion does with a whiteboard when no window is open. Each action
  // calls a route of src/excalidrawMediaApi.ts on localhost.
  const post = (pathname: string, payload: Record<string, unknown>): Promise<unknown> =>
    joshuJson(apiBase, pathname, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  const whiteboardPath = (args: Record<string, unknown>): string =>
    encodeURIComponent(readString(args.path));
  // The companion sends the whiteboard link to the owner, also before a whiteboard has a media
  // card, for example with a storyboard. So each answer about one whiteboard carries the link.
  const withWhiteboardLink = async (answer: Promise<unknown>): Promise<unknown> => {
    const result = await answer;
    const boardPath = readString((result as { path?: unknown } | null)?.path);
    if (!boardPath) return result;
    return { ...(result as Record<string, unknown>), whiteboardLink: `${resolveJoshuPublicApiBase()}${whiteboardViewPath("", boardPath)}` };
  };

  registerAppAction("excalidraw", "listBoards", async () =>
    joshuJson(apiBase, "/excalidraw/boards", { cache: "no-store" }),
  );
  registerAppAction("excalidraw", "listMedia", async (args) =>
    withWhiteboardLink(joshuJson(apiBase, `/excalidraw/media?path=${whiteboardPath(args)}`, { cache: "no-store" })),
  );
  registerAppAction("excalidraw", "createBoard", async (args) =>
    withWhiteboardLink(post("/excalidraw/boards", { name: args.name, path: args.path })),
  );
  registerAppAction("excalidraw", "addMedia", async (args) =>
    post("/excalidraw/media", {
      path: args.path,
      file: args.file,
      description: args.description,
      mediaKind: args.mediaKind,
      role: args.role,
      sceneId: args.sceneId,
    }),
  );
  registerAppAction("excalidraw", "describeMedia", async (args) =>
    post("/excalidraw/media/describe", { path: args.path, id: args.id, description: args.description }),
  );
  registerAppAction("excalidraw", "setStoryboard", async (args) =>
    withWhiteboardLink(post("/excalidraw/storyboard", { path: args.path, scenes: args.scenes, status: args.status })),
  );
}

export interface AppInvokeRouteDeps {
  /** The owner check of both routes. Tests pass their own. */
  readonly allowRequest?: (req: Request) => boolean | Promise<boolean>;
}

export function registerAppInvokeRoutes(
  router: Router,
  projectRoot: string,
  apiBase: string,
  deps: AppInvokeRouteDeps = {},
): void {
  registerBuiltInAppActions(apiBase);
  // An action runs its route on localhost, where each owner check passes. So the caller of an
  // action must be the owner or the box itself. Without this check, anyone who can reach the
  // box could run each action of each app.
  const allowed = deps.allowRequest ?? verifyArozosDesktopSession;
  const refuse = (res: Response): void => {
    res.status(401).json({ error: "desktop_session_required" });
  };
  router.use("/api/apps", (req: Request, res: Response, next: NextFunction) => {
    void Promise.resolve(allowed(req))
      .then((ok) => (ok ? next() : refuse(res)))
      .catch(() => refuse(res));
  });
  const boxOrigin = process.env.JOSHU_BOX_ORIGIN?.trim() || "http://127.0.0.1:8788";
  let manifestHandlersReady: Promise<number> | null = null;
  const ensureManifestHandlers = () => {
    if (!manifestHandlersReady) {
      manifestHandlersReady = registerManifestInvokeHandlers(projectRoot, boxOrigin);
    }
    return manifestHandlersReady;
  };
  void ensureManifestHandlers().catch((err) => {
    console.warn("[app-invoke] manifest proxy registration failed:", err);
  });

  router.get("/api/apps", async (_req: Request, res: Response) => {
    await loadAppManifests(projectRoot);
    const apps = [...(await loadAppManifests(projectRoot)).values()].map((m: JoshuAppManifest) => ({
      id: m.id,
      name: m.name,
      version: m.version,
      apiPrefix: m.apiPrefix,
      data: m.data,
      agent: m.agent
        ? { skill: m.agent.skill, usesSkills: m.agent.usesSkills, headless: m.agent.headless, actions: m.agent.actions }
        : undefined,
    }));
    res.json({ apps });
  });

  router.post("/api/apps/:appId/invoke", async (req: Request, res: Response) => {
    const appId = readString(req.params.appId);
    const action = readString((req.body as { action?: unknown })?.action);
    const args = ((req.body as { args?: unknown })?.args ?? {}) as Record<string, unknown>;

    if (!appId || !action) {
      return res.status(400).json({ error: "appId and action are required" });
    }

    await ensureManifestHandlers();
    await loadAppManifests(projectRoot);
    if (!getAppManifest(appId)) {
      return res.status(404).json({ error: `Unknown app: ${appId}` });
    }

    const handler = getAppActionHandler(appId, action);
    if (!handler) {
      return res.status(404).json({ error: `Unknown action ${action} for app ${appId}` });
    }

    try {
      const body = (req.body ?? {}) as {
        action?: unknown;
        args?: unknown;
        hermesSessionKey?: unknown;
        hermesSessionId?: unknown;
      };
      const sessionKey =
        readString(req.headers["x-hermes-session-key"]) || readString(body.hermesSessionKey);
      const sessionId =
        readString(req.headers["x-hermes-session-id"]) || readString(body.hermesSessionId);
      const enrichedArgs = {
        ...args,
        ...(sessionKey ? { hermesSessionKey: sessionKey } : {}),
        ...(sessionId ? { hermesSessionId: sessionId } : {}),
      };
      const result = await handler(enrichedArgs);
      res.json({ ok: true, appId, action, result });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : String(err),
        appId,
        action,
      });
    }
  });
}
