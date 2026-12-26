/**
 * Routes of the public apps (change public-apps, design.md, D6 and D7).
 *
 * The routes of the companion tools are loopback only and need the internal service key:
 *
 *   POST   /api/public-apps                          make a public app in preview
 *   GET    /api/public-apps                          the status of each public app
 *   GET    /api/public-apps/:name                    the status of one public app
 *   POST   /api/public-apps/:name/restart            restart it, and say whether it answers
 *   POST   /api/public-apps/:name/preview-link       make a preview link for one day
 *   POST   /api/public-apps/:name/publish            ask the owner to put it online
 *   GET    /api/public-apps/:name/publish/:id/wait   wait for the answer of the owner
 *   POST   /api/public-apps/:name/offline            take it offline
 *   POST   /api/public-apps/:name/title              change the name that the owner sees
 *   DELETE /api/public-apps/:name                    delete it
 *
 * None of them sets the state online. The publish route opens an owner prompt, and only the answer
 * of the owner changes the state (src/publicApps/publish.ts).
 *
 * The routes of the desktop app Apps need a desktop session. Each change needs the signed-in owner,
 * also on localhost, so a shell command of the companion cannot put a public app online. Each change
 * also needs a page of the desktop itself: a page of a public app is on the same site as the desktop,
 * and the browser of the owner would send the desktop cookie with a request from it.
 *
 *   GET    /api/public-apps-owner                       the list
 *   POST   /api/public-apps-owner/:name/title           change the name that the owner sees
 *   POST   /api/public-apps-owner/:name/icon            change the icon
 *   GET    /api/public-apps-owner/:name/preview         Open preview: make a preview link and go to it
 *   POST   /api/public-apps-owner/:name/online          Put online, the first time with who gets in
 *   POST   /api/public-apps-owner/:name/access          change who gets in
 *   POST   /api/public-apps-owner/:name/new-passcode    New passcode: one that the owner typed, or one that the box makes
 *   POST   /api/public-apps-owner/:name/offline         Take offline
 *   POST   /api/public-apps-owner/:name/desktop         Add to desktop
 *   DELETE /api/public-apps-owner/:name/desktop         Remove from desktop
 *   DELETE /api/public-apps-owner/:name                 Delete
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";

import express, { type NextFunction, type Request, type Response, type Router } from "express";
import {
  SANDBOX_VIEW,
  accessWords,
  appPaths,
  appShouldRun,
  appTitle,
  deletedAppsRoot,
  livePreviewLinks,
  outputLogFile,
  publicAppsRoot,
  readServiceStatus,
  statusFile,
  type AppStatus,
  type PublicApp,
  type PublicAppAccess,
  type RegistryFile,
  type ServiceStatus,
} from "@joshu/public-app-service";

import { isInternalServiceRequest, verifyArozosDesktopSession, verifySignedInDesktopOwner } from "../httpLocalhost.js";
import { resolveJoshuFilesPaths } from "../joshuFilesPaths.js";
import { joshuStateDir } from "../joshuStateDir.js";
import { sendOwnerPromptSms, type OwnerPromptSmsResult } from "../ownerPrompts/sms.js";
import type { JChatSessionIndex } from "../jchat/sessionIndex.js";
import { ownerPromptStore, type OwnerPromptStore } from "../ownerPrompts/store.js";
import { addressSource, type AddressSource } from "./addresses.js";
import { DesktopShortcuts } from "./desktopShortcut.js";
import { PublishFlow, type PublishOutcome } from "./publish.js";
import { notFound, publicAppRegistry, type PublicAppRegistry, type RegistryFailure, type RegistryResult } from "./registry.js";

/** The longest single wait of the publish routes. The tool waits again until the owner prompt ends. */
export const WAIT_STEP_MS = 25_000;
/** How long the restart route waits for the public app to answer. */
export const RESTART_WAIT_MS = 30_000;
/** How long the folder of a deleted public app stays. */
export const DELETED_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const SWEEP_EVERY_MS = 6 * 60 * 60 * 1000;
const OUTPUT_LINES = 40;

export type PublicAppRouteOptions = {
  projectRoot?: string;
  apiKey: string;
  isJChatSession: (sessionId: string) => boolean;
  /** The chats of the desktop app Apps: each public app keeps its own. */
  chats?: Pick<JChatSessionIndex, "appFile" | "setAppFile" | "relabelFile" | "releaseFile">;
  registry?: PublicAppRegistry;
  store?: OwnerPromptStore;
  addresses?: AddressSource;
  /** The folder that holds the folder of each public app. Default: from the settings of the box. */
  appsRoot?: string;
  /** The Owner Desktop, or null when the box has none. Default: from the settings of the box. */
  desktopRoot?: () => string | null;
  sendSms?: (text: string) => Promise<OwnerPromptSmsResult>;
  /** The status of the public app service. Tests replace it. */
  serviceStatus?: () => ServiceStatus | null;
  /** The checks of the routes of the desktop app Apps. Tests replace them. */
  verifyDesktopSession?: (req: Request) => Promise<boolean>;
  verifyOwner?: (req: Request) => Promise<boolean>;
  waitStepMs?: number;
  restartWaitMs?: number;
  promptMs?: number;
  now?: () => number;
};

/** The id of the desktop app Apps (arozos/subservice/public-apps/joshu.app.json). */
export const APPS_WINDOW_ID = "public-apps";
/** The scope of a chat in the desktop app Apps about an app that does not exist yet (apps/public-apps/src/ChatPanel.tsx). */
export const NEW_APP_SCOPE = "new app";

const STATUS_OF: Record<RegistryFailure, number> = {
  bad_name: 400,
  bad_title: 400,
  bad_passcode: 400,
  bad_icon: 400,
  name_in_use: 409,
  not_found: 404,
  online_limit: 409,
  no_access_setting: 409,
  no_passcode: 409,
  already_online: 409,
};

const START_RULES = [
  `Write the web server in the code folder, with a file joshu-app.json that holds the start command, for example {"start": "node server.js"}. The start command runs in the code folder.`,
  "The web server listens on 127.0.0.1 at the port of the variable PORT.",
  `The app keeps its data in the folder of the variable DATA_DIR (${SANDBOX_VIEW.data}). Only that folder and the code folder can be written, and only the data folder is meant for data.`,
  "The app reaches other services over HTTP and HTTPS only, through the proxy of the variables HTTP_PROXY and HTTPS_PROXY. It cannot reach the box, the files of the owner, or the connected accounts.",
  "A key that the app needs goes into the secrets file as a line KEY=value. The app reads it as a variable.",
  "After each change of a file, call the restart tool.",
];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The name of the kept folder of a deleted public app: the public app name and the time of the delete. */
function deletedFolderName(name: string, at: number): string {
  return `${name}-${new Date(at).toISOString().replace(/[:.]/g, "-")}`;
}

/** The time of the delete from the name of a kept folder, or null. */
function deletedAt(folder: string): number | null {
  const match = /-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/.exec(folder);
  if (!match) return null;
  const at = Date.parse(`${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`);
  return Number.isFinite(at) ? at : null;
}

function nameOf(req: Request): string {
  return String(req.params.name ?? "").trim().toLowerCase();
}

function bodyOf(req: Request): Record<string, unknown> {
  return req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
}

function text(value: unknown, max = 500): string {
  return typeof value === "string" ? value.slice(0, max) : "";
}

export type PublicAppsHandle = {
  publish: PublishFlow;
  /** Ask the control plane again to remove the hostname of each deleted public app (spec public-app-addresses). */
  repeatOpenDeletes: () => Promise<void>;
  /** Remove the folders of public apps that were deleted more than 7 days ago. */
  sweepDeleted: () => Promise<string[]>;
  /** Start the listener of the owner prompt store, the repeat of open deletes, and the sweep. */
  start: () => void;
  stop: () => void;
};

export function registerPublicAppRoutes(router: Router, opts: PublicAppRouteOptions): PublicAppsHandle {
  const now = opts.now ?? Date.now;
  const stateDir = () => joshuStateDir(opts.projectRoot);
  const registry = opts.registry ?? publicAppRegistry(opts.projectRoot);
  const store = opts.store ?? ownerPromptStore(opts.projectRoot);
  const addresses = () => opts.addresses ?? addressSource();
  const appsRoot = () => opts.appsRoot ?? publicAppsRoot(process.env, stateDir());
  const serviceStatus = opts.serviceStatus ?? (() => readServiceStatus(statusFile(stateDir())));
  const waitStep = opts.waitStepMs ?? WAIT_STEP_MS;
  const restartWait = opts.restartWaitMs ?? RESTART_WAIT_MS;
  const json = express.json({ limit: "64kb" });
  const shortcuts = new DesktopShortcuts(registry, opts.desktopRoot ?? (() => resolveJoshuFilesPaths(opts.projectRoot)?.desktopRoot ?? null));
  /** Work on the desktop shortcut that follows another change. A failure is in the log, and the other change stays. */
  const shortcutFollows = (work: Promise<void>): Promise<void> => work.catch((error) => console.warn(`[public-apps] desktop shortcut not changed: ${(error as Error).message}`));

  const publish = new PublishFlow({
    store,
    registry,
    isJChatSession: opts.isJChatSession,
    sendSms: opts.sendSms ?? ((message) => sendOwnerPromptSms(message, opts.projectRoot)),
    onOnline: (name) => shortcutFollows(shortcuts.followState(name)),
    ...(opts.promptMs ? { promptMs: opts.promptMs } : {}),
    now,
  });

  const outputTail = async (name: string): Promise<string[]> => {
    try {
      const lines = (await readFile(outputLogFile(stateDir(), name), "utf8")).split("\n").filter(Boolean);
      return lines.slice(-OUTPUT_LINES);
    } catch {
      return [];
    }
  };

  /** A public app as a tool result and as a row of the desktop app Apps. No hash and no user number leave the box code. */
  const view = (app: PublicApp, status: ServiceStatus | null): Record<string, unknown> => {
    const live: AppStatus | undefined = status?.apps[app.name];
    const paths = appPaths(appsRoot(), app.name);
    const links = livePreviewLinks(app, now());
    return {
      name: app.name,
      title: appTitle(app),
      icon: app.icon ?? null,
      /** False while the companion still writes the first version. */
      has_code: existsSync(path.join(paths.code, "joshu-app.json")),
      address: `https://${app.hostname}`,
      state: app.state,
      who_gets_in: app.access ? accessWords(app.access) : null,
      access: app.access ?? null,
      has_passcode: app.access === "passcode" && Boolean(app.passcode),
      running: live?.running ?? false,
      answering: live?.answering ?? false,
      failing: live?.failing ?? false,
      visitors_today: live?.visitorsToday ?? 0,
      ...(live?.memoryMb !== undefined ? { memory_mb: live.memoryMb } : {}),
      ...(live?.lastExit ? { last_stop: live.lastExit } : {}),
      ...(links.length ? { preview_link_ends_at: links.map((l) => l.expiresAt).sort().at(-1) } : {}),
      folder: paths.dir,
      code_folder: paths.code,
      data_folder: paths.data,
      secrets_file: paths.secrets,
    };
  };

  /** The view, and whether the public app has a shortcut on the desktop now. */
  const viewWithShortcut = async (app: PublicApp): Promise<Record<string, unknown>> => ({ ...view(app, serviceStatus()), on_desktop: (await shortcuts.hostnames()).has(app.hostname) });

  const hostProblem = (status: ServiceStatus | null): string | null => {
    if (!status) return "The public app service of this box does not run, so the box cannot run a public app now. The health report of the box has the reason.";
    if (!status.host.ok) return `This box cannot run a public app in an app sandbox, so it runs none. ${status.host.reason ?? ""}`.trim();
    return null;
  };

  /**
   * Wait until the public app service ran restart request `nonce` of `name` and the public app
   * answers, or until it is clear that it does not.
   */
  const waitForAnswer = async (name: string, nonce: number, maxMs: number): Promise<{ answers: boolean; status: AppStatus | undefined }> => {
    const end = Date.now() + maxMs;
    let live: AppStatus | undefined;
    for (;;) {
      live = serviceStatus()?.apps[name];
      if (live && live.restartNonce === nonce) {
        if (live.answering) return { answers: true, status: live };
        if (live.failing) return { answers: false, status: live };
      }
      if (Date.now() >= end) return { answers: false, status: live };
      await sleep(Math.min(250, Math.max(10, maxMs / 20)));
    }
  };

  const internal = (req: Request, res: Response): boolean => {
    if (isInternalServiceRequest(req, opts.apiKey)) return true;
    res.status(403).json({ ok: false, error: "internal service authentication required" });
    return false;
  };

  const refuse = (res: Response, failure: { reason: RegistryFailure; message: string }): void => {
    res.status(STATUS_OF[failure.reason]).json({ ok: false, reason: failure.reason, error: failure.message });
  };

  const handled =
    (handler: (req: Request, res: Response) => Promise<void>) =>
    (req: Request, res: Response): void => {
      handler(req, res).catch((error) => {
        console.warn(`[public-apps] ${req.method} ${req.path} failed: ${(error as Error).message}`);
        if (!res.headersSent) res.status(500).json({ ok: false, error: "The box could not finish the request." });
      });
    };

  // ---- routes of the companion tools ----

  router.post(
    "/api/public-apps",
    json,
    handled(async (req, res) => {
      if (!internal(req, res)) return;
      const body = bodyOf(req);
      const name = text(body.name, 100).trim().toLowerCase();
      const title = text(body.title) || undefined;
      const host = hostProblem(serviceStatus());
      if (host) {
        res.status(503).json({ ok: false, reason: "host_cannot_run_public_apps", error: host });
        return;
      }
      const problem = await registry.nameProblem(name);
      if (problem) {
        refuse(res, problem);
        return;
      }
      // The address first: without it the box makes no folder, no Linux user, and no entry.
      const source = addresses();
      const claim = await source.claim(name);
      if (!claim.ok) {
        res.status(claim.reason === "name_refused" || claim.reason === "not_available" ? 409 : 503).json({ ok: false, reason: claim.reason, error: claim.message });
        return;
      }
      const made = await registry.create(name, claim.hostname, title);
      if (!made.ok) {
        await source.release(name);
        refuse(res, made);
        return;
      }
      const paths = appPaths(appsRoot(), name);
      // The public app service gives the folder to the Linux user of the public app at each start.
      for (const dir of [paths.code, paths.data, paths.run]) await mkdir(dir, { recursive: true });
      // The chat that made the public app in the desktop app Apps is from now on the chat of this public app.
      const sessionId = text(body.session_id, 200);
      const chat = sessionId ? opts.chats?.appFile(sessionId) : undefined;
      if (chat?.id === APPS_WINDOW_ID && chat.scope === NEW_APP_SCOPE) {
        opts.chats?.setAppFile(sessionId, { id: APPS_WINDOW_ID, scope: name, label: appTitle(made.app) });
      }
      res.json({ ok: true, app: view(made.app, serviceStatus()), rules: START_RULES });
    }),
  );

  router.get(
    "/api/public-apps",
    handled(async (req, res) => {
      if (!internal(req, res)) return;
      const status = serviceStatus();
      const state = await registry.read();
      res.json({ ok: true, apps: state.apps.map((app) => view(app, status)), ...(hostProblem(status) ? { problem: hostProblem(status) } : {}) });
    }),
  );

  router.get(
    "/api/public-apps/:name",
    handled(async (req, res) => {
      if (!internal(req, res)) return;
      const app = await registry.get(nameOf(req));
      if (!app) {
        res.status(404).json({ ok: false, reason: "not_found", error: `The box has no public app with the name "${nameOf(req)}".` });
        return;
      }
      const status = serviceStatus();
      res.json({ ok: true, app: view(app, status), ...(hostProblem(status) ? { problem: hostProblem(status) } : {}) });
    }),
  );

  router.post(
    "/api/public-apps/:name/restart",
    json,
    handled(async (req, res) => {
      if (!internal(req, res)) return;
      const result = await registry.requestRestart(nameOf(req));
      if (!result.ok) {
        refuse(res, result);
        return;
      }
      const { app } = result;
      const host = hostProblem(serviceStatus());
      if (host) {
        res.status(503).json({ ok: false, reason: "host_cannot_run_public_apps", error: host });
        return;
      }
      if (!appShouldRun(app, now())) {
        res.json({
          ok: true,
          answers: false,
          running: false,
          note:
            app.state === "offline"
              ? "The public app is offline, so the box does not run it. Make a preview link to run it for the owner."
              : "The public app is in preview and no preview link is live, so the box does not run it. Make a preview link to run it.",
          app: view(app, serviceStatus()),
        });
        return;
      }
      const waited = await waitForAnswer(app.name, app.restartNonce, restartWait);
      res.json({
        ok: true,
        answers: waited.answers,
        ...(waited.answers ? {} : { output: await outputTail(app.name), note: "The public app does not answer on its port. The output has the last lines of the start command." }),
        app: view(app, serviceStatus()),
      });
    }),
  );

  router.post(
    "/api/public-apps/:name/preview-link",
    json,
    handled(async (req, res) => {
      if (!internal(req, res)) return;
      const host = hostProblem(serviceStatus());
      if (host) {
        res.status(503).json({ ok: false, reason: "host_cannot_run_public_apps", error: host });
        return;
      }
      const result = await registry.addPreviewLink(nameOf(req));
      if (!result.ok) {
        refuse(res, result);
        return;
      }
      const waited = await waitForAnswer(result.app.name, result.app.restartNonce, restartWait);
      res.json({
        ok: true,
        preview_link: `https://${result.app.hostname}/?__joshu_preview=${result.token}`,
        ends_at: result.expiresAt,
        answers: waited.answers,
        ...(waited.answers ? {} : { output: await outputTail(result.app.name), note: "The public app does not answer yet. Fix it and call the restart tool before you send the preview link." }),
      });
    }),
  );

  const publishResult = (res: Response, name: string, promptId: number, outcome: PublishOutcome): void => {
    switch (outcome.state) {
      case "open":
        res.json({ ok: true, online: false, waiting_for_owner: true, prompt_id: promptId, ends_at: outcome.expiresAt });
        return;
      case "online":
        res.json({
          ok: true,
          online: true,
          address: `https://${outcome.app.hostname}`,
          who_gets_in: outcome.app.access ? accessWords(outcome.app.access) : null,
          ...(outcome.passcode
            ? { passcode: outcome.passcode, note: "Send the owner the address and the passcode in one message. The box shows the passcode this one time." }
            : outcome.app.access === "passcode"
              ? { note: "The app passcode did not change, and the box does not show it again. The owner can make a new one in the desktop app Apps." }
              : {}),
        });
        return;
      case "not_online":
        res.json({ ok: true, online: false, waiting_for_owner: false, reason: outcome.why, note: outcome.message });
        return;
      case "unknown":
        res.status(404).json({ ok: false, reason: "not_found", error: `No request to put "${name}" online has this number.` });
    }
  };

  router.post(
    "/api/public-apps/:name/publish",
    json,
    handled(async (req, res) => {
      if (!internal(req, res)) return;
      const body = bodyOf(req);
      const name = nameOf(req);
      const started = await publish.request({ name, access: body.access, sessionKey: text(body.session_key), sessionId: text(body.session_id, 200) });
      if (!started.ok) {
        res.status(started.status).json({ ok: false, reason: started.reason, error: started.message });
        return;
      }
      if (started.online) {
        publishResult(res, name, 0, { state: "online", app: started.app, ...(started.passcode ? { passcode: started.passcode } : {}) });
        return;
      }
      publishResult(res, name, started.promptId, await publish.outcome(name, started.promptId, waitStep));
    }),
  );

  router.get(
    "/api/public-apps/:name/publish/:id/wait",
    handled(async (req, res) => {
      if (!internal(req, res)) return;
      const id = Number.parseInt(String(req.params.id ?? ""), 10);
      const asked = Number(req.query.max_ms);
      const maxMs = Number.isFinite(asked) && asked >= 0 ? Math.min(asked, waitStep) : waitStep;
      publishResult(res, nameOf(req), id, Number.isInteger(id) ? await publish.outcome(nameOf(req), id, maxMs) : { state: "unknown" });
    }),
  );

  const takeOffline = async (name: string, res: Response): Promise<void> => {
    const result = await registry.setOffline(name);
    if (!result.ok) {
      refuse(res, result);
      return;
    }
    await shortcutFollows(shortcuts.followState(name));
    res.json({ ok: true, app: await viewWithShortcut(result.app) });
  };

  router.post(
    "/api/public-apps/:name/offline",
    json,
    handled(async (req, res) => {
      if (!internal(req, res)) return;
      await takeOffline(nameOf(req), res);
    }),
  );

  const renameApp = async (req: Request, res: Response): Promise<void> => {
    const result = await registry.setTitle(nameOf(req), bodyOf(req).title);
    if (!result.ok) {
      refuse(res, result);
      return;
    }
    opts.chats?.relabelFile(APPS_WINDOW_ID, result.app.name, appTitle(result.app));
    await shortcutFollows(shortcuts.update(result.app.name, "title"));
    res.json({ ok: true, app: await viewWithShortcut(result.app) });
  };

  router.post(
    "/api/public-apps/:name/title",
    json,
    handled(async (req, res) => {
      if (!internal(req, res)) return;
      await renameApp(req, res);
    }),
  );

  const deleteApp = async (name: string, res: Response): Promise<void> => {
    const source = addresses();
    // The registry first: from now on the public app gate answers the hostname with "This app is not available".
    const removed = await registry.remove(name, source.kind === "control_plane");
    if (!removed.ok) {
      refuse(res, removed);
      return;
    }
    publish.forget(name);
    await shortcutFollows(shortcuts.remove(removed.app));
    // A later app with the same name starts with a chat of its own.
    opts.chats?.releaseFile(APPS_WINDOW_ID, name);
    const open = await store.list((p) => p.kind === "public_app_publish" && p.state === "open" && p.publicApp?.name === name);
    for (const prompt of open) await store.cancel(prompt.id, "producer_stopped");

    const paths = appPaths(appsRoot(), name);
    const kept = path.join(deletedAppsRoot(appsRoot()), deletedFolderName(name, now()));
    let keptFolder: string | null = null;
    try {
      await mkdir(path.dirname(kept), { recursive: true, mode: 0o700 });
      await rename(paths.dir, kept);
      keptFolder = kept;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn(`[public-apps] could not move the folder of "${name}": ${(error as Error).message}`);
    }
    const released = await source.release(name);
    if (released.ok) await registry.confirmDelete(name);
    else console.warn(`[public-apps] hostname of "${name}" not removed yet (${released.message}); the box asks again at its next start`);
    res.json({ ok: true, deleted: name, ...(keptFolder ? { folder_kept_for_7_days: keptFolder } : {}) });
  };

  router.delete(
    "/api/public-apps/:name",
    handled(async (req, res) => {
      if (!internal(req, res)) return;
      await deleteApp(nameOf(req), res);
    }),
  );

  // ---- routes of the desktop app Apps ----

  const verifyDesktopSession = opts.verifyDesktopSession ?? verifyArozosDesktopSession;
  const verifyOwner = opts.verifyOwner ?? verifySignedInDesktopOwner;
  const OWNER_API = "/api/public-apps-owner";

  router.use(OWNER_API, (req: Request, res: Response, next: NextFunction) => {
    void (async () => {
      if (!(await verifyDesktopSession(req))) {
        res.status(401).json({ error: "desktop_session_required" });
        return;
      }
      // Each request but the list changes something, also the GET of Open preview.
      if (req.path !== "/" || (req.method !== "GET" && req.method !== "HEAD")) {
        // verifyOwner takes "same-site" too, and a page of a public app is on the site of the desktop.
        const from = String(req.headers["sec-fetch-site"] ?? "same-origin").trim().toLowerCase();
        // No exception for localhost: a shell command of the companion is a localhost request.
        if (from !== "same-origin" || !(await verifyOwner(req))) {
          res.status(403).json({ error: "Only the owner can change a public app here, in the desktop app Apps." });
          return;
        }
      }
      next();
    })().catch(() => res.status(500).json({ error: "The box could not check the desktop session." }));
  });

  /** Who gets in from the body of a request, or undefined. */
  const accessOf = (req: Request): PublicAppAccess | undefined => {
    const { access } = bodyOf(req);
    return access === "anyone" || access === "passcode" ? access : undefined;
  };

  /** The answer of a change that can make a new app passcode. The answer has the app passcode this one time. */
  const answerChange = async (res: Response, result: RegistryResult<{ app: PublicApp; passcode?: string }>): Promise<void> => {
    if (!result.ok) {
      refuse(res, result);
      return;
    }
    // The owner has the newest setting on the screen, so an older app passcode must not reach a tool result.
    publish.forget(result.app.name);
    res.json({ ok: true, app: await viewWithShortcut(result.app), ...(result.passcode ? { passcode: result.passcode } : {}) });
  };

  router.get(
    OWNER_API,
    handled(async (_req, res) => {
      const status = serviceStatus();
      const [state, onDesktop]: [RegistryFile, Set<string>] = await Promise.all([registry.read(), shortcuts.hostnames()]);
      res.json({ ok: true, apps: state.apps.map((app) => ({ ...view(app, status), on_desktop: onDesktop.has(app.hostname) })), ...(hostProblem(status) ? { problem: hostProblem(status) } : {}) });
    }),
  );

  router.post(`${OWNER_API}/:name/title`, json, handled(renameApp));

  router.post(
    `${OWNER_API}/:name/icon`,
    json,
    handled(async (req, res) => {
      const result = await registry.setIcon(nameOf(req), bodyOf(req).icon);
      if (result.ok) await shortcutFollows(shortcuts.update(result.app.name, "icon"));
      await answerChange(res, result);
    }),
  );

  router.get(
    `${OWNER_API}/:name/preview`,
    handled(async (req, res) => {
      const result = await registry.addPreviewLink(nameOf(req));
      if (!result.ok && result.reason !== "already_online") {
        refuse(res, result);
        return;
      }
      const app = result.ok ? result.app : await registry.get(nameOf(req));
      // The public app gate shows its wait page until the public app answers.
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader("Cache-Control", "no-store");
      res.redirect(302, `https://${app?.hostname}/${result.ok ? `?__joshu_preview=${result.token}` : ""}`);
    }),
  );

  router.post(
    `${OWNER_API}/:name/online`,
    json,
    handled(async (req, res) => {
      const result = await registry.setOnline(nameOf(req), accessOf(req));
      if (result.ok) await shortcutFollows(shortcuts.followState(result.app.name));
      await answerChange(res, result);
    }),
  );

  router.post(
    `${OWNER_API}/:name/access`,
    json,
    handled(async (req, res) => {
      const access = accessOf(req);
      if (!access) {
        res.status(400).json({ ok: false, reason: "access_needed", error: "Choose who gets in." });
        return;
      }
      await answerChange(res, await registry.setAccess(nameOf(req), access));
    }),
  );

  router.post(
    `${OWNER_API}/:name/new-passcode`,
    json,
    handled(async (req, res) => {
      const { passcode } = bodyOf(req);
      // Any `passcode` in the body is a choice of the owner, so a bad one is refused and never replaced.
      await answerChange(res, await registry.newPasscode(nameOf(req), passcode === undefined ? undefined : text(passcode)));
    }),
  );

  router.post(
    `${OWNER_API}/:name/offline`,
    handled(async (req, res) => {
      await takeOffline(nameOf(req), res);
    }),
  );

  router.post(
    `${OWNER_API}/:name/desktop`,
    handled(async (req, res) => {
      const app = await registry.get(nameOf(req));
      const added = app ? await shortcuts.add(app.name) : null;
      if (!app) refuse(res, notFound(nameOf(req)));
      else if (added === "not_online") res.status(409).json({ ok: false, reason: "not_online", error: "Put the app online first." });
      else if (added === "no_desktop") res.status(503).json({ ok: false, reason: "no_desktop", error: "The box could not put the app on your desktop." });
      else res.json({ ok: true, app: await viewWithShortcut(app) });
    }),
  );

  router.delete(
    `${OWNER_API}/:name/desktop`,
    handled(async (req, res) => {
      const app = await registry.get(nameOf(req));
      if (!app) {
        refuse(res, notFound(nameOf(req)));
        return;
      }
      await shortcuts.remove(app);
      res.json({ ok: true, app: await viewWithShortcut(app) });
    }),
  );

  router.delete(
    `${OWNER_API}/:name`,
    handled(async (req, res) => {
      await deleteApp(nameOf(req), res);
    }),
  );

  // ---- work at the start of the Joshu API ----

  const repeatOpenDeletes = async (): Promise<void> => {
    const { openDeletes } = await registry.read();
    if (openDeletes.length === 0) return;
    const source = addresses();
    for (const name of openDeletes) {
      const released = await source.release(name);
      if (released.ok) await registry.confirmDelete(name);
      else console.warn(`[public-apps] hostname of deleted public app "${name}" not removed yet: ${released.message}`);
    }
  };

  const sweepDeleted = async (): Promise<string[]> => {
    const root = deletedAppsRoot(appsRoot());
    let entries: string[];
    try {
      entries = await readdir(root);
    } catch {
      return [];
    }
    const removed: string[] = [];
    for (const entry of entries) {
      const full = path.join(root, entry);
      try {
        if (now() - (deletedAt(entry) ?? (await stat(full)).mtimeMs) < DELETED_KEEP_MS) continue;
        await rm(full, { recursive: true, force: true });
        removed.push(entry);
      } catch (error) {
        console.warn(`[public-apps] could not remove ${full}: ${(error as Error).message}`);
      }
    }
    return removed;
  };

  let sweepTimer: ReturnType<typeof setInterval> | null = null;
  const background = (work: () => Promise<unknown>, what: string): void => {
    void work().catch((error) => console.warn(`[public-apps] ${what} failed: ${(error as Error).message}`));
  };

  return {
    publish,
    repeatOpenDeletes,
    sweepDeleted,
    start: () => {
      publish.start();
      background(repeatOpenDeletes, "repeat of open deletes");
      background(sweepDeleted, "sweep of deleted public apps");
      sweepTimer = setInterval(() => background(sweepDeleted, "sweep of deleted public apps"), SWEEP_EVERY_MS);
      sweepTimer.unref?.();
    },
    stop: () => {
      publish.stop();
      if (sweepTimer) clearInterval(sweepTimer);
      sweepTimer = null;
    },
  };
}
