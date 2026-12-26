/**
 * The file list of the Office start page (changes office-editor and office-new-files): the files of
 * the owner Desktop that the Office app opens, newest first, with a search by name and by kind.
 *
 * - The walk looks at the Desktop and at most FILE_LIST_MAX_DEPTH levels of subfolders below it.
 * - It skips hidden entries (names that start with a dot) and symbolic links.
 * - It skips the folders of the mail mirrors, the calendar mirrors, and the triage stubs. The box
 *   writes these files, there can be many thousands of them, and the owner does not look for them here.
 * - It skips HERMES.md on the Desktop, which Joshu writes for the companion. Without this, the list
 *   of a new box is never empty.
 * - It does not block: other requests run between two folders.
 */

import fs from "node:fs";
import path from "node:path";
import { CONNECTORS_ROOT } from "../connectors/paths.js";
import { officeFileType, type OfficeFileType, type OfficeTarget } from "./officeEditor.js";

export const FILE_LIST_MAX_DEPTH = 5;
/** Files in one answer. The Office app asks for more when the owner scrolls to the end. */
export const FILE_LIST_PAGE = 200;
/** One walk serves the requests of this time, so that typing in the search field does not start a walk for each letter. */
const KEEP_MS = 10_000;
/** Folders under the folder of the companion files that only the box fills. */
const BOX_FOLDERS = [CONNECTORS_ROOT, "Triage"];
/** Files on the Desktop that Joshu writes for the companion (src/hermesContextFile.ts). */
const BOX_FILES = ["HERMES.md"];
const STATS_AT_ONCE = 64;

export interface OfficeListedFile extends OfficeTarget {
  name: string;
  /** Folder of the file under the Desktop, with forward slashes; "" for the Desktop itself. */
  folder: string;
  size: number;
  modified: string;
}

/** The kinds of file on the Office start page. */
export const OFFICE_FILE_KINDS = {
  documents: ["docx", "md"],
  spreadsheets: ["xlsx", "csv"],
  presentations: ["pptx"],
} as const satisfies Record<string, readonly OfficeFileType[]>;
export type OfficeFileKind = keyof typeof OFFICE_FILE_KINDS;

export function isOfficeFileKind(value: unknown): value is OfficeFileKind {
  return typeof value === "string" && Object.hasOwn(OFFICE_FILE_KINDS, value);
}

export interface OfficeFileQuery {
  /** Text of the file name, in upper or lower case. */
  search?: string;
  kind?: OfficeFileKind;
  offset?: number;
}

export interface OfficeFilePage {
  files: OfficeListedFile[];
  /** True when the list has more files after this page. */
  more: boolean;
}

/**
 * All files of the owner Desktop that the Office app opens, newest first. A file under the folder of
 * the companion files gets root "files", as a double-click on the desktop does, so that both ways of
 * opening a file give the same document key.
 */
export async function walkOfficeFiles(desktopRoot: string, filesDirName: string): Promise<OfficeListedFile[]> {
  const skip = new Set([...BOX_FILES, ...BOX_FOLDERS.map((name) => `${filesDirName}/${name}`)]);
  const found: string[] = [];
  let level = [""];
  for (let depth = 0; depth <= FILE_LIST_MAX_DEPTH && level.length > 0; depth += 1) {
    const next: string[] = [];
    for (const folder of level) {
      // A folder can go away during the walk.
      const items = await fs.promises.readdir(path.join(desktopRoot, folder), { withFileTypes: true }).catch(() => []);
      for (const item of items) {
        if (item.name.startsWith(".")) continue;
        const rel = folder ? `${folder}/${item.name}` : item.name;
        if (skip.has(rel)) continue;
        // A symbolic link is neither a folder nor a file here.
        if (item.isDirectory()) next.push(rel);
        else if (item.isFile() && officeFileType(item.name)) found.push(rel);
      }
    }
    level = next;
  }

  const files: Array<{ rel: string; size: number; mtimeMs: number }> = [];
  for (let i = 0; i < found.length; i += STATS_AT_ONCE) {
    const stats = found.slice(i, i + STATS_AT_ONCE).map(async (rel) => {
      const stat = await fs.promises.stat(path.join(desktopRoot, rel)).catch(() => null);
      if (stat) files.push({ rel, size: stat.size, mtimeMs: stat.mtimeMs });
    });
    await Promise.all(stats);
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs || a.rel.localeCompare(b.rel));

  const filesPrefix = `${filesDirName}/`;
  return files.map(({ rel, size, mtimeMs }): OfficeListedFile => {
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
}

const searchable = (text: string): string => text.normalize("NFC").toLowerCase();

export function pageOfFiles(all: OfficeListedFile[], { search = "", kind, offset = 0 }: OfficeFileQuery = {}): OfficeFilePage {
  const wanted = searchable(search.trim());
  const types: readonly string[] | null = kind ? OFFICE_FILE_KINDS[kind] : null;
  const hits = all.filter((f) => (!types || types.includes(officeFileType(f.name)!)) && searchable(f.name).includes(wanted));
  return { files: hits.slice(offset, offset + FILE_LIST_PAGE), more: hits.length > offset + FILE_LIST_PAGE };
}

/** The file list with the result of the last walk. */
export class OfficeFileList {
  private last: { root: string; at: number; files: Promise<OfficeListedFile[]> } | null = null;

  async page(desktopRoot: string, filesDirName: string, query: OfficeFileQuery = {}, now = Date.now()): Promise<OfficeFilePage> {
    if (!this.last || this.last.root !== desktopRoot || now - this.last.at > KEEP_MS) {
      this.last = { root: desktopRoot, at: now, files: walkOfficeFiles(desktopRoot, filesDirName) };
    }
    return pageOfFiles(await this.last.files, query);
  }

  /** After a new file or a new name, the next request walks again. */
  clear(): void {
    this.last = null;
  }
}
