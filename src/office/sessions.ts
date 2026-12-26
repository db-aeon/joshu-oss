/**
 * Editing sessions of the office editor (change office-companion-edits, design decision 10).
 *
 * ONLYOFFICE keeps one editing session for one document key. For each key this module remembers
 * which bytes the box wrote or gave out last, so that a save can tell whether another writer
 * (a worker, a Hermes cron job, the companion) changed the file in between. When one did, the
 * version of the owner goes to the owner copy next to the file, and no version is lost.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export function hashBytes(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function hashFile(absPath: string): string | null {
  try {
    return hashBytes(fs.readFileSync(absPath));
  } catch {
    return null;
  }
}

interface EditingSession {
  /** Absolute path of the open file. */
  file: string;
  /** Hash of the file as the box gave it to the office editor, or as the last save wrote it. */
  hash: string;
  /** File name of the owner copy, set once another writer changed the file. */
  ownerCopy?: string;
  /** Last use, in ms. */
  at: number;
}

/** A callback link lives for 7 days, so an older session cannot save any more. */
const KEEP_MS = 8 * 24 * 60 * 60 * 1000;

/** `budget (your version).xlsx`, or `budget (your version 2).xlsx` when that name exists. */
export function ownerCopyName(absPath: string): string {
  const { dir, name, ext } = path.parse(absPath);
  for (let n = 1; ; n += 1) {
    const candidate = `${name} (your version${n === 1 ? "" : ` ${n}`})${ext}`;
    if (!fs.existsSync(path.join(dir, candidate))) return candidate;
  }
}

export class OfficeSessions {
  private readonly store: string;
  private sessions: Map<string, EditingSession>;
  /** Keys that the office editor has open now. Not stored: after a restart each open gets a fresh key. */
  private readonly live = new Set<string>();

  constructor(stateDir: string) {
    this.store = path.join(stateDir, "office", "sessions.json");
    this.sessions = this.read();
  }

  private read(): Map<string, EditingSession> {
    try {
      const raw = JSON.parse(fs.readFileSync(this.store, "utf8")) as Record<string, EditingSession>;
      return new Map(Object.entries(raw));
    } catch {
      return new Map();
    }
  }

  private write(now: number): void {
    for (const [key, session] of this.sessions) {
      if (now - session.at > KEEP_MS) this.sessions.delete(key);
    }
    fs.mkdirSync(path.dirname(this.store), { recursive: true });
    const tmp = `${this.store}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.sessions)));
    fs.renameSync(tmp, this.store);
  }

  /**
   * The document key for an open. A file that the office editor still has open keeps its key, so
   * that a reload joins the same session and its unsaved edits. Without it, the old session would
   * write its last edits over the file that the new session already loaded.
   */
  open(absPath: string, freshKey: string, now = Date.now()): string {
    const hash = hashFile(absPath) ?? "";
    for (const key of this.live) {
      const session = this.sessions.get(key);
      if (session?.file === absPath && session.hash === hash && !session.ownerCopy) return key;
    }
    this.sessions.set(freshKey, { file: absPath, hash, at: now });
    this.write(now);
    return freshKey;
  }

  /**
   * The office editor refused this key, because it is closing the session. Waits until the last
   * save of the session is on the disk, so that the next open loads it.
   */
  async outdated(key: string, waitMs = 10_000): Promise<void> {
    const end = Date.now() + waitMs;
    while (this.live.has(key) && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
    this.live.delete(key);
  }

  /** Follows the status of a save callback: 1 is open, 2 and 4 are closed. */
  noteStatus(key: string, status: number): void {
    if (status === 1 && this.sessions.has(key)) this.live.add(key);
    if (status === 2 || status === 4) this.live.delete(key);
  }

  /**
   * The name of the owner copy when another writer changed the file of this session, or null.
   * The name is chosen once, so that each later save of the session goes to the same copy.
   */
  conflict(key: string, now = Date.now()): string | null {
    const session = this.sessions.get(key);
    if (!session) return null;
    if (session.ownerCopy) return session.ownerCopy;
    const hash = hashFile(session.file);
    // A file that is gone is not a conflict: the save writes it again, as before.
    if (hash === null || hash === session.hash) return null;
    session.ownerCopy = ownerCopyName(session.file);
    session.at = now;
    this.write(now);
    return session.ownerCopy;
  }

  /** The path of the open file of this session. It follows a rename in Office, and the signed links do not. */
  fileOf(key: string): string | undefined {
    return this.sessions.get(key)?.file;
  }

  /** Follows a rename in Office: the next save of each session of the file goes to the new name. */
  rename(from: string, to: string, now = Date.now()): void {
    for (const session of this.sessions.values()) if (session.file === from) session.file = to;
    this.write(now);
  }

  /** Where a save of this session goes. An unknown key keeps the old behavior: the file itself. */
  saveTarget(key: string, absPath: string): string {
    const session = this.sessions.get(key);
    if (!session || session.file !== absPath) return absPath;
    const copy = this.conflict(key);
    return copy ? path.join(path.dirname(absPath), copy) : absPath;
  }

  /** Records the bytes that a save wrote to the file itself. */
  saved(key: string, absPath: string, writtenTo: string, bytes: Buffer, now = Date.now()): void {
    const session = this.sessions.get(key);
    if (!session || session.file !== absPath) return;
    if (writtenTo === absPath) session.hash = hashBytes(bytes);
    session.at = now;
    this.write(now);
  }
}
