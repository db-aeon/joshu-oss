/**
 * The desktop shortcut of a public app (change public-app-desktop-shortcut): a `.shortcut` file of ArozOS on
 * the Owner Desktop that opens the public app address. docs/arozos-desktop-shortcuts.md has the format.
 *
 * The file is the truth. Nothing here remembers that a shortcut exists, so a shortcut that the owner
 * deleted by hand is gone. The box finds a shortcut by the address in it and not by its file name, so it
 * also knows one that somebody made by hand, and it never changes the shortcut of something else. The
 * only thing that the registry keeps is that a public app that is not online gets its shortcut back.
 */
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { appIconDesktopPicture, appTitle, type PublicApp } from "@joshu/public-app-service";

import type { PublicAppRegistry } from "./registry.js";

/** A shortcut has four short lines. A larger file is something else. */
const MAX_SHORTCUT_BYTES = 4096;
const HOSTNAME = /^[a-z0-9.-]+$/;

type Shortcut = { file: string; hostname: string; lines: string[] };

/**
 * The name under the icon. ArozOS puts it into the page of the desktop as HTML, so a name must not hold
 * a tag, also not one that is written with character codes such as `&lt;`.
 */
export function shortcutLabel(app: Pick<PublicApp, "name" | "title">): string {
  const label = appTitle(app)
    .replace(/[<>]/g, " ")
    .replace(/&(?=#|lt|gt|amp|quot)/gi, "& ")
    .replace(/\s+/g, " ")
    .trim();
  return label || app.name;
}

/** The hostname when `address` is the start page of a site over HTTPS, or null. */
function hostnameOf(address: string): string | null {
  try {
    const url = new URL(address.trim());
    return url.protocol === "https:" && url.pathname === "/" && !url.search && !url.hash && !url.port ? url.hostname : null;
  } catch {
    return null;
  }
}

/** Read a regular file and never follow a symbolic link. Null for each other thing. */
async function readShortcut(file: string): Promise<Shortcut | null> {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_SHORTCUT_BYTES) return null;
    const lines = (await handle.readFile("utf8")).split(/\r?\n/);
    const hostname = lines.length >= 4 && lines[0]!.trim() === "url" ? hostnameOf(lines[2]!) : null;
    return hostname ? { file, hostname, lines } : null;
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}

export class DesktopShortcuts {
  private tail: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly registry: PublicAppRegistry,
    /** The Owner Desktop, or null when the box has none yet. */
    private readonly desktopRoot: () => string | null,
  ) {}

  /** One change at a time, so a rename cannot write a shortcut again that Take offline removed. */
  private inOrder<T>(work: () => Promise<T>): Promise<T> {
    const run = this.tail.catch(() => undefined).then(work);
    this.tail = run;
    return run;
  }

  /** The Owner Desktop when it is a folder and not a symbolic link, or null. */
  private async root(): Promise<string | null> {
    const root = this.desktopRoot();
    const info = root ? await lstat(root).catch(() => null) : null;
    return info?.isDirectory() ? root : null;
  }

  private async all(): Promise<Shortcut[]> {
    const root = await this.root();
    if (!root) return [];
    const files = (await readdir(root).catch(() => [])).filter((name) => name.endsWith(".shortcut") && !name.startsWith("."));
    return (await Promise.all(files.map((name) => readShortcut(path.join(root, name))))).filter((s) => s !== null);
  }

  private async of(hostname: string): Promise<Shortcut[]> {
    return (await this.all()).filter((s) => s.hostname === hostname);
  }

  /** Write a new file for `app`. A file that has the name already stays, and the new one gets a number. */
  private async create(app: PublicApp): Promise<boolean> {
    const root = await this.root();
    if (!root || !HOSTNAME.test(app.hostname)) return false;
    const text = `url\n${shortcutLabel(app)}\nhttps://${app.hostname}\n${appIconDesktopPicture(app.icon)}\n`;
    for (let n = 1; n < 10; n++) {
      try {
        // The flag wx never opens a file or a symbolic link that is there already.
        await writeFile(path.join(root, `public-app-${app.name}${n === 1 ? "" : `-${n}`}.shortcut`), text, { flag: "wx", mode: 0o755 });
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    return false;
  }

  /** Write the shortcut again under its file name, because the desktop keeps the place of an icon by it. */
  private async rewrite({ file, lines }: Shortcut): Promise<void> {
    const temp = path.join(path.dirname(file), `.${randomBytes(8).toString("hex")}.tmp`);
    try {
      await writeFile(temp, lines.join("\n"), { flag: "wx", mode: 0o755 });
      await rename(temp, file);
    } catch (error) {
      await rm(temp, { force: true });
      throw error;
    }
  }

  private async unlinkAll(shortcuts: Shortcut[]): Promise<void> {
    for (const { file } of shortcuts) {
      await unlink(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
  }

  /** The hostnames that have a shortcut on the desktop now. */
  async hostnames(): Promise<Set<string>> {
    return new Set((await this.all()).map((s) => s.hostname));
  }

  /** The owner clicked Add to desktop. A shortcut that is there already stays as it is. */
  add(name: string): Promise<"added" | "not_online" | "no_desktop"> {
    return this.inOrder(async () => {
      const app = await this.registry.get(name);
      if (app?.state !== "online") return "not_online";
      return (await this.of(app.hostname)).length > 0 || (await this.create(app)) ? "added" : "no_desktop";
    });
  }

  /** The owner clicked Remove from desktop, or the public app is deleted. */
  remove(app: PublicApp): Promise<void> {
    return this.inOrder(async () => {
      await this.unlinkAll(await this.of(app.hostname));
      await this.registry.setShortcutWhenOnline(app.name, false);
    });
  }

  /** The public app has a new name or a new icon. Only that line changes, and only when there is a shortcut. */
  update(name: string, what: "title" | "icon"): Promise<void> {
    return this.inOrder(async () => {
      const app = await this.registry.get(name);
      if (!app) return;
      const [line, value] = what === "title" ? [1, shortcutLabel(app)] : [3, appIconDesktopPicture(app.icon)];
      for (const shortcut of await this.of(app.hostname)) {
        if (shortcut.lines[line] === value) continue;
        shortcut.lines[line] = value;
        await this.rewrite(shortcut);
      }
    });
  }

  /**
   * The state of the public app changed. The shortcut goes away while the public app is not online, and
   * it comes back with it. The registry is read again here, because the state can change while this waits.
   */
  followState(name: string): Promise<void> {
    return this.inOrder(async () => {
      const app = await this.registry.get(name);
      if (!app) return;
      if (app.state === "online") {
        if (!app.shortcutWhenOnline) return;
        if ((await this.of(app.hostname)).length === 0) await this.create(app);
        await this.registry.setShortcutWhenOnline(name, false);
        return;
      }
      const shortcuts = await this.of(app.hostname);
      if (shortcuts.length === 0) return;
      await this.registry.setShortcutWhenOnline(name, true);
      await this.unlinkAll(shortcuts);
    });
  }
}
