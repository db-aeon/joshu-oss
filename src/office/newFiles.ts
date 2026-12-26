/**
 * New files and new names in the Office app (change office-new-files, design decisions 1, 2, 4,
 * and 10). The office editor opens only a file that exists, so the box copies a blank file to the
 * owner Desktop first. Each new name is a free name: the box never replaces a file here.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { OfficeFileType } from "./officeEditor.js";

/** The blank files. The menu "New" of the desktop copies the same files (arozos/new-files/). */
const BLANK_FILES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../arozos/new-files");

export const NEW_FILE_KINDS = {
  document: { blank: "Word document.docx", name: "Untitled document", type: "docx" },
  spreadsheet: { blank: "Excel spreadsheet.xlsx", name: "Untitled spreadsheet", type: "xlsx" },
  presentation: { blank: "PowerPoint presentation.pptx", name: "Untitled presentation", type: "pptx" },
} as const satisfies Record<string, { blank: string; name: string; type: OfficeFileType }>;
export type NewFileKind = keyof typeof NEW_FILE_KINDS;

export function isNewFileKind(value: unknown): value is NewFileKind {
  return typeof value === "string" && Object.hasOwn(NEW_FILE_KINDS, value);
}

/** `Plan.docx`, `Plan 2.docx`, `Plan 3.docx`, and so on. */
function numbered(name: string, ext: string, n: number): string {
  return `${name}${n === 1 ? "" : ` ${n}`}${ext}`;
}

/** Copies the blank file to the folder under the first free name, and returns the path. */
export function makeNewFile(dir: string, kind: NewFileKind): string {
  const { blank, name, type } = NEW_FILE_KINDS[kind];
  for (let n = 1; ; n += 1) {
    const abs = path.join(dir, numbered(name, `.${type}`, n));
    try {
      // The exclusive mode fails when the name is taken, also when another request took it just now.
      fs.copyFileSync(path.join(BLANK_FILES_DIR, blank), abs, fs.constants.COPYFILE_EXCL);
      // The document key comes from the change time, so a new file must not have the time of the blank file.
      fs.utimesSync(abs, new Date(), new Date());
      return abs;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
}

/** A file name can have 255 bytes. The rest is for the number, the file type, and the temporary name of a save. */
const MAX_NAME_BYTES = 180;

/**
 * The name that the owner typed, without the file type, or null when nothing is left. The rename
 * window of the office editor refuses the same characters before it sends the name.
 */
export function cleanFileName(raw: string, ext: string): string | null {
  // eslint-disable-next-line no-control-regex
  let name = raw.normalize("NFC").replace(/[\u0000-\u001f\u007f*+:"<>?|\\/]/g, "-").trim();
  if (name.toLowerCase().endsWith(ext.toLowerCase())) name = name.slice(0, -ext.length);
  name = name.replace(/^[.\s]+/, "").trim();
  while (Buffer.byteLength(name) > MAX_NAME_BYTES) name = Array.from(name).slice(0, -1).join("");
  return name.trim() || null;
}

/**
 * Gives the file a new name in its folder and returns the new path. The file type stays. When the
 * name is taken, the file gets the next free number.
 */
export function renameFile(absPath: string, name: string): string {
  const { dir, ext } = path.parse(absPath);
  if (!fs.statSync(absPath).isFile()) throw Object.assign(new Error("not a file"), { code: "ENOENT" });
  for (let n = 1; ; n += 1) {
    const next = path.join(dir, numbered(name, ext, n));
    if (next === absPath) return absPath;
    if (fs.existsSync(next)) continue;
    fs.renameSync(absPath, next);
    return next;
  }
}

/** After this time, the box stops waiting for the owner to open a new file again. */
const KEEP_DAYS = 60;

/**
 * The new files that the owner did not open on a later day yet, in `<Joshu state>/office/new-files.json`:
 * the path and the day of each. The count file (use.ts) has no file names, so it cannot tell that a
 * file was new.
 */
export class OfficeNewFiles {
  private readonly store: string;

  /** `dayOf`: the day of the owner as YYYY-MM-DD. */
  constructor(stateDir: string, private readonly dayOf: (at: Date) => string) {
    this.store = path.join(stateDir, "office", "new-files.json");
  }

  private read(): Record<string, string> {
    try {
      return JSON.parse(fs.readFileSync(this.store, "utf8")) as Record<string, string>;
    } catch {
      return {};
    }
  }

  private write(files: Record<string, string>, now: Date): void {
    const oldest = this.dayOf(new Date(now.getTime() - KEEP_DAYS * 24 * 60 * 60 * 1000));
    const kept = Object.entries(files).filter(([, day]) => day >= oldest);
    // As in use.ts: a count must never stop the work of the owner, for example on a full disk.
    try {
      fs.mkdirSync(path.dirname(this.store), { recursive: true });
      fs.writeFileSync(`${this.store}.tmp`, JSON.stringify(Object.fromEntries(kept)));
      fs.renameSync(`${this.store}.tmp`, this.store);
    } catch (err) {
      console.warn(`[office] list of new files failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  add(absPath: string, now = new Date()): void {
    this.write({ ...this.read(), [absPath]: this.dayOf(now) }, now);
  }

  move(from: string, to: string, now = new Date()): void {
    const { [from]: day, ...rest } = this.read();
    if (day) this.write({ ...rest, [to]: day }, now);
  }

  /** True one time for each new file: at its first open on a later day. */
  reopened(absPath: string, now = new Date()): boolean {
    const { [absPath]: day, ...rest } = this.read();
    if (!day || day >= this.dayOf(now)) return false;
    this.write(rest, now);
    return true;
  }
}
