/**
 * Finds the folder, file, or app of the owner that a name in a chat answer means (change
 * jchat-desktop-links). The companion writes the same file in many ways: `joshu's files/Projects/a.md`,
 * `Projects/a.md`, `Desktop/a.md`, `user:/Desktop/a.md`, `joshu://Projects/a.md`, or the full path on the box.
 */
import fs from "node:fs";
import path from "node:path";

import type { JoshuFilesPaths } from "./joshuFilesPaths.js";

export interface DesktopItem {
  /** The ArozOS path, for example `user:/Desktop/joshu's files/Projects`. */
  path: string;
  kind: "folder" | "file" | "app";
  /** The ArozOS module name of an app, from its desktop shortcut. */
  app?: string;
}

type Roots = Pick<JoshuFilesPaths, "desktopRoot" | "filesRoot" | "joshuFilesDirName">;

/** The places on disk that a name can mean, the most likely one first. */
function placesFor(roots: Roots, name: string): string[] {
  const userRoot = path.dirname(roots.desktopRoot);
  if (name.startsWith("user:/")) return [path.join(userRoot, name.slice("user:/".length))];
  if (name.startsWith("joshu://")) return [path.join(roots.filesRoot, name.slice("joshu://".length))];
  if (name.startsWith("~/")) return [path.join(userRoot, name.slice(2))];
  if (name.startsWith("/")) return [name];
  return [
    path.join(roots.filesRoot, name),
    path.join(roots.desktopRoot, name),
    path.join(userRoot, name),
  ];
}

/** The ways to read a name: as it is, with a straight apostrophe, without spaces around a slash, and with its percent codes decoded. */
function readingsOf(name: string, dirName: string): string[] {
  const readings = [name, name.replaceAll(dirName.replaceAll("'", "\u2019"), dirName), name.replace(/\s+\/\s+/g, "/")];
  try {
    readings.push(decodeURIComponent(name));
  } catch {
    /* a name with a percent sign that is not a code */
  }
  return [...new Set(readings)];
}

/** The module of a desktop shortcut that opens an app, or null for another kind of shortcut. */
function appOfShortcut(file: string): string | null {
  const [type, , target] = fs.readFileSync(file, "utf8").split(/\r?\n/);
  return type?.trim() === "module" && target?.trim() ? target.trim() : null;
}

/** Null when the name means nothing that is on the disk, in the folder of the owner. */
export function locateDesktopPath(roots: Roots, rawName: string): DesktopItem | null {
  const name = rawName.trim();
  if (!name || name.includes("\0") || name.split(/[\\/]/).includes("..") || /^[./~]+$/.test(name)) return null;
  const userRoot = path.dirname(roots.desktopRoot);
  for (const reading of readingsOf(name, roots.joshuFilesDirName)) {
    for (const place of placesFor(roots, reading)) {
      const abs = path.resolve(place);
      if (!abs.startsWith(`${userRoot}${path.sep}`)) continue;
      try {
        const isFolder = fs.statSync(abs).isDirectory();
        const item = { path: `user:/${path.relative(userRoot, abs).split(path.sep).join("/")}` };
        if (isFolder) return { ...item, kind: "folder" };
        if (!abs.endsWith(".shortcut")) return { ...item, kind: "file" };
        const app = appOfShortcut(abs);
        return app ? { ...item, kind: "app", app } : null;
      } catch {
        /* not there: try the next place */
      }
    }
  }
  return null;
}
