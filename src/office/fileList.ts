/**
 * The file list of the Office app (change office-editor, decision of 2026-11-30): when the owner
 * opens the Office app without a file, the app shows the files of the owner Desktop that the
 * Office app opens, newest first.
 *
 * The walk has fixed limits, so that a large Desktop cannot make the request slow:
 * - it looks at the Desktop and at most MAX_DEPTH levels of subfolders below it;
 * - it stops after MAX_ENTRIES folder entries;
 * - it skips hidden entries (names that start with a dot) and symbolic links;
 * - the answer holds at most MAX_FILES files, the newest ones.
 */

import fs from "node:fs";
import path from "node:path";
import { officeFileType, type OfficeTarget } from "./officeEditor.js";

export const FILE_LIST_MAX_DEPTH = 5;
export const FILE_LIST_MAX_ENTRIES = 10_000;
export const FILE_LIST_MAX_FILES = 200;

export interface OfficeListedFile extends OfficeTarget {
  name: string;
  /** Folder of the file under the Desktop, with forward slashes; "" for the Desktop itself. */
  folder: string;
  size: number;
  modified: string;
}

export interface OfficeFileList {
  files: OfficeListedFile[];
  /** True when a limit cut the walk or the list. */
  truncated: boolean;
}

export interface FileListLimits {
  maxDepth?: number;
  maxEntries?: number;
  maxFiles?: number;
}

/**
 * List the files of the owner Desktop that the Office app opens. A file under the folder of the
 * companion files gets root "files", as a double-click on the desktop does, so that both ways of
 * opening a file give the same document key.
 */
export function listOfficeFiles(desktopRoot: string, filesDirName: string, limits: FileListLimits = {}): OfficeFileList {
  const maxDepth = limits.maxDepth ?? FILE_LIST_MAX_DEPTH;
  const maxEntries = limits.maxEntries ?? FILE_LIST_MAX_ENTRIES;
  const maxFiles = limits.maxFiles ?? FILE_LIST_MAX_FILES;
  const found: Array<{ rel: string; size: number; mtimeMs: number }> = [];
  let entries = 0;
  let truncated = false;

  const queue: Array<{ dir: string; rel: string; depth: number }> = [{ dir: desktopRoot, rel: "", depth: 0 }];
  while (queue.length > 0) {
    const { dir, rel, depth } = queue.shift()!;
    let items: fs.Dirent[];
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const item of items) {
      if (entries >= maxEntries) {
        truncated = true;
        break;
      }
      entries += 1;
      if (item.name.startsWith(".") || item.isSymbolicLink()) continue;
      const childRel = rel ? `${rel}/${item.name}` : item.name;
      const childAbs = path.join(dir, item.name);
      if (item.isDirectory()) {
        if (depth < maxDepth) queue.push({ dir: childAbs, rel: childRel, depth: depth + 1 });
        else truncated = true;
        continue;
      }
      if (!item.isFile() || !officeFileType(item.name)) continue;
      try {
        const stat = fs.statSync(childAbs);
        found.push({ rel: childRel, size: stat.size, mtimeMs: stat.mtimeMs });
      } catch {
        /* the file went away during the walk */
      }
    }
    if (entries >= maxEntries) {
      if (queue.length > 0) truncated = true;
      break;
    }
  }

  found.sort((a, b) => b.mtimeMs - a.mtimeMs || a.rel.localeCompare(b.rel));
  if (found.length > maxFiles) truncated = true;
  const filesPrefix = `${filesDirName}/`;
  const files = found.slice(0, maxFiles).map(({ rel, size, mtimeMs }): OfficeListedFile => {
    const slash = rel.lastIndexOf("/");
    const underFiles = rel.startsWith(filesPrefix);
    return {
      root: underFiles ? "files" : "desktop",
      path: underFiles ? rel.slice(filesPrefix.length) : rel,
      name: rel.slice(slash + 1),
      folder: slash >= 0 ? rel.slice(0, slash) : "",
      size,
      modified: new Date(mtimeMs).toISOString(),
    };
  });
  return { files, truncated };
}
