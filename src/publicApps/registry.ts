/**
 * The public app registry (change public-apps, design.md, D6): each public app of the box in one
 * JSON file, `<joshu state>/public-apps/apps.json`, behind one async lock.
 *
 * Only this module writes the file. The public app service reads it and runs what it says
 * (packages/public-app-service). The form of the file and its rules are in the shared module of that
 * package, so the two processes cannot disagree.
 *
 * The file holds no app passcode and no token of a preview link, only their hashes. A function that
 * makes one returns it one time to its caller.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  MAX_ONLINE_APPS,
  MAX_TITLE,
  PREVIEW_LINK_MS,
  appNameProblem,
  cleanTitle,
  MAX_OWN_PASSCODE,
  MIN_OWN_PASSCODE,
  goodOwnPasscode,
  hashPasscode,
  hashToken,
  isAppIcon,
  livePreviewLinks,
  newAppPasscode,
  newToken,
  normalizeRegistry,
  onlineCount,
  registryFile,
  type PublicApp,
  type PublicAppAccess,
  type RegistryFile,
} from "@joshu/public-app-service";

import { joshuStateDir } from "../joshuStateDir.js";

/** The most preview links of one public app that open it at the same time. A new one ends the oldest. */
const MAX_PREVIEW_LINKS = 5;

export type RegistryFailure =
  | "bad_name"
  | "bad_title"
  | "bad_passcode"
  | "bad_icon"
  | "name_in_use"
  | "not_found"
  | "online_limit"
  | "no_access_setting"
  | "no_passcode"
  | "already_online";

export type RegistryResult<T> = ({ ok: true } & T) | { ok: false; reason: RegistryFailure; message: string };

function fail(reason: RegistryFailure, message: string): { ok: false; reason: RegistryFailure; message: string } {
  return { ok: false, reason, message };
}

export const notFound = (name: string) => fail("not_found", `The box has no public app with the name "${name}".`);

export const ONLINE_LIMIT_MESSAGE = `${MAX_ONLINE_APPS} public apps are online, and a box keeps at most ${MAX_ONLINE_APPS} online. Take one public app offline first.`;

const badPasscode = () => fail("bad_passcode", `A passcode has ${MIN_OWN_PASSCODE} to ${MAX_OWN_PASSCODE} characters. Extra spaces and hyphens do not count.`);

const badTitle = () => fail("bad_title", `The name of an app has 1 to ${MAX_TITLE} characters.`);

/**
 * Change who gets in. A public app that did not ask for a passcode until now gets a new app passcode,
 * which this function returns, so the owner always has one to send.
 */
function changeAccess(app: PublicApp, wanted: PublicAppAccess, fresh: string, freshHash: { hash: string; salt: string }): string | undefined {
  const needsPasscode = wanted === "passcode" && (app.access !== "passcode" || !app.passcode);
  if (needsPasscode) app.passcode = { ...freshHash, version: (app.passcode?.version ?? 0) + 1 };
  app.access = wanted;
  return needsPasscode ? fresh : undefined;
}

export class PublicAppRegistry {
  private tail: Promise<unknown> = Promise.resolve();

  constructor(
    readonly file: string,
    private readonly now: () => number = Date.now,
  ) {}

  private async readUnlocked(): Promise<{ state: RegistryFile; text?: string }> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: normalizeRegistry(null) };
      throw new Error(`public app registry read failed: ${(error as Error).message}`);
    }
    try {
      return { state: normalizeRegistry(JSON.parse(text)), text };
    } catch (error) {
      // A broken file is never replaced by an empty registry: the box would forget its public apps.
      throw new Error(`public app registry read failed: ${(error as Error).message}`);
    }
  }

  private transaction<T>(mutate: (state: RegistryFile) => T): Promise<T> {
    const run = this.tail
      .catch(() => undefined)
      .then(async () => {
        const { state, text } = await this.readUnlocked();
        const result = mutate(state);
        const next = `${JSON.stringify(state, null, 2)}\n`;
        if (next !== text) {
          await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
          const temp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
          await writeFile(temp, next, { mode: 0o600 });
          // A rename, so the public app service never reads half a file.
          await rename(temp, this.file);
        }
        return result;
      });
    this.tail = run;
    return run;
  }

  read(): Promise<RegistryFile> {
    return this.transaction((state) => structuredClone(state));
  }

  async get(name: string): Promise<PublicApp | null> {
    return (await this.read()).apps.find((a) => a.name === name) ?? null;
  }

  /** The reason why `name` cannot be the name of a new public app, or null. Changes nothing. */
  async nameProblem(name: string): Promise<{ reason: RegistryFailure; message: string } | null> {
    const problem = appNameProblem(name);
    if (problem) return { reason: "bad_name", message: problem };
    if (await this.get(name)) return { reason: "name_in_use", message: `The box already has a public app with the name "${name}". Choose another name, or change that public app.` };
    return null;
  }

  /** Write a new public app with state preview and the next user number. */
  create(name: string, hostname: string, title?: string): Promise<RegistryResult<{ app: PublicApp }>> {
    return this.transaction((state) => {
      const problem = appNameProblem(name);
      if (problem) return fail("bad_name", problem);
      if (state.apps.some((a) => a.name === name)) return fail("name_in_use", `The box already has a public app with the name "${name}".`);
      if (title !== undefined && !cleanTitle(title)) return badTitle();
      const app: PublicApp = {
        name,
        ...(title === undefined ? {} : { title: cleanTitle(title)! }),
        // A user number is never used for a second public app, also after a delete.
        uid: state.nextUid++,
        hostname: hostname.toLowerCase(),
        state: "preview",
        previewLinks: [],
        restartNonce: 0,
        createdAt: new Date(this.now()).toISOString(),
      };
      state.apps.push(app);
      state.openDeletes = state.openDeletes.filter((n) => n !== name);
      return { ok: true as const, app: structuredClone(app) };
    });
  }

  /** Change the name that the owner sees. The public app name and the public app address stay. */
  setTitle(name: string, value: unknown): Promise<RegistryResult<{ app: PublicApp }>> {
    const title = cleanTitle(value);
    return this.transaction((state) => {
      const app = state.apps.find((a) => a.name === name);
      if (!app) return notFound(name);
      if (!title) return badTitle();
      app.title = title;
      return { ok: true as const, app: structuredClone(app) };
    });
  }

  /** Change the icon that the owner sees in the desktop app Apps. */
  setIcon(name: string, icon: unknown): Promise<RegistryResult<{ app: PublicApp }>> {
    return this.transaction((state) => {
      const app = state.apps.find((a) => a.name === name);
      if (!app) return notFound(name);
      if (!isAppIcon(icon)) return fail("bad_icon", "The box does not have that icon. Pick another one.");
      app.icon = icon;
      return { ok: true as const, app: structuredClone(app) };
    });
  }

  /**
   * Change who gets in, and keep the state. Only the route of the desktop app Apps uses it, because
   * it can open an online public app to anyone.
   */
  setAccess(name: string, access: PublicAppAccess): Promise<RegistryResult<{ app: PublicApp; passcode?: string }>> {
    const fresh = newAppPasscode();
    const freshHash = hashPasscode(fresh);
    return this.transaction((state) => {
      const app = state.apps.find((a) => a.name === name);
      if (!app) return notFound(name);
      const passcode = changeAccess(app, access, fresh, freshHash);
      return { ok: true as const, app: structuredClone(app), ...(passcode ? { passcode } : {}) };
    });
  }

  /**
   * Make a preview link that opens the public app for one day. An offline public app goes back to
   * preview, so the owner can look at a change before it is online again.
   */
  addPreviewLink(name: string): Promise<RegistryResult<{ app: PublicApp; token: string; expiresAt: string }>> {
    const token = newToken();
    return this.transaction((state) => {
      const app = state.apps.find((a) => a.name === name);
      if (!app) return notFound(name);
      if (app.state === "online") return fail("already_online", `The public app "${name}" is online. The owner opens it at its public app address.`);
      const now = this.now();
      const expiresAt = new Date(now + PREVIEW_LINK_MS).toISOString();
      app.previewLinks = [...livePreviewLinks(app, now), { tokenHash: hashToken(token), expiresAt }].slice(-MAX_PREVIEW_LINKS);
      app.state = "preview";
      return { ok: true as const, app: structuredClone(app), token, expiresAt };
    });
  }

  /** Ask the public app service to stop the public app and start it again. */
  requestRestart(name: string): Promise<RegistryResult<{ app: PublicApp }>> {
    return this.transaction((state) => {
      const app = state.apps.find((a) => a.name === name);
      if (!app) return notFound(name);
      app.restartNonce += 1;
      return { ok: true as const, app: structuredClone(app) };
    });
  }

  /**
   * Set the state online. Only two callers use it, and both act for the owner: the handler of an
   * approved owner prompt of kind `public_app_publish`, and the route of the desktop app Apps that needs
   * a desktop session (design.md, D6).
   *
   * With `access`, the setting of who gets in changes to it. Without `access`, the public app keeps
   * its setting, and a public app that never had one is refused. When the setting changes to
   * "passcode", the box makes an app passcode and returns it this one time.
   */
  setOnline(name: string, access?: PublicAppAccess): Promise<RegistryResult<{ app: PublicApp; passcode?: string }>> {
    const fresh = newAppPasscode();
    const freshHash = hashPasscode(fresh);
    return this.transaction((state) => {
      const app = state.apps.find((a) => a.name === name);
      if (!app) return notFound(name);
      const wanted = access ?? app.access;
      if (!wanted) return fail("no_access_setting", `The public app "${name}" has no setting of who gets in.`);
      if (app.state !== "online" && onlineCount(state) >= MAX_ONLINE_APPS) return fail("online_limit", ONLINE_LIMIT_MESSAGE);
      const passcode = changeAccess(app, wanted, fresh, freshHash);
      if (app.state !== "online") app.onlineAt = new Date(this.now()).toISOString();
      app.state = "online";
      app.previewLinks = [];
      return { ok: true as const, app: structuredClone(app), ...(passcode ? { passcode } : {}) };
    });
  }

  /** True when putting `name` online would pass the limit of online public apps. */
  async overOnlineLimit(name: string): Promise<boolean> {
    const state = await this.read();
    const app = state.apps.find((a) => a.name === name);
    return app?.state !== "online" && onlineCount(state) >= MAX_ONLINE_APPS;
  }

  setOffline(name: string): Promise<RegistryResult<{ app: PublicApp }>> {
    return this.transaction((state) => {
      const app = state.apps.find((a) => a.name === name);
      if (!app) return notFound(name);
      app.state = "offline";
      app.previewLinks = [];
      return { ok: true as const, app: structuredClone(app) };
    });
  }

  /** Remember, or forget, that the desktop shortcut comes back when the public app is online again. */
  setShortcutWhenOnline(name: string, value: boolean): Promise<void> {
    return this.transaction((state) => {
      const app = state.apps.find((a) => a.name === name);
      if (!app) return;
      if (value) app.shortcutWhenOnline = true;
      else delete app.shortcutWhenOnline;
    });
  }

  /**
   * Give the public app a new app passcode: `own`, which the owner typed, or else one that the box
   * makes. The old app passcode and each cookie of it end.
   */
  async newPasscode(name: string, own?: string): Promise<RegistryResult<{ app: PublicApp; passcode: string }>> {
    if (own !== undefined && !goodOwnPasscode(own)) return badPasscode();
    const fresh = own?.trim() ?? newAppPasscode();
    const freshHash = hashPasscode(fresh);
    return this.transaction((state) => {
      const app = state.apps.find((a) => a.name === name);
      if (!app) return notFound(name);
      if (app.access !== "passcode") return fail("no_passcode", `The public app "${name}" has no app passcode: anyone with the address gets in.`);
      app.passcode = { ...freshHash, version: (app.passcode?.version ?? 0) + 1 };
      return { ok: true as const, app: structuredClone(app), passcode: fresh };
    });
  }

  /**
   * Remove the public app. With `keepOpenDelete`, the name stays in the list of open deletes until
   * the control plane confirms that the hostname is gone.
   */
  remove(name: string, keepOpenDelete: boolean): Promise<RegistryResult<{ app: PublicApp }>> {
    return this.transaction((state) => {
      const app = state.apps.find((a) => a.name === name);
      if (!app) return notFound(name);
      state.apps = state.apps.filter((a) => a.name !== name);
      if (keepOpenDelete && !state.openDeletes.includes(name)) state.openDeletes.push(name);
      return { ok: true as const, app: structuredClone(app) };
    });
  }

  /** The control plane confirmed that the hostname of the deleted public app `name` is gone. */
  confirmDelete(name: string): Promise<void> {
    return this.transaction((state) => {
      state.openDeletes = state.openDeletes.filter((n) => n !== name);
    });
  }
}

const registries = new Map<string, PublicAppRegistry>();

/** One registry for each file in this process, so every caller shares the lock. */
export function publicAppRegistry(projectRoot = process.cwd()): PublicAppRegistry {
  const file = registryFile(joshuStateDir(projectRoot));
  let registry = registries.get(file);
  if (!registry) {
    registry = new PublicAppRegistry(file);
    registries.set(file, registry);
  }
  return registry;
}
