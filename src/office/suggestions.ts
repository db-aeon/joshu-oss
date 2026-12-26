/**
 * Office suggestions on the box (change office-companion-edits, design decision 8): one JSON file
 * for each Office file under `<Joshu state>/office/suggestions/`. The Office panel and the office
 * bridge do the work in the open file. This store keeps what they need after a close: the open
 * suggestions, and each decision of the owner before the bridge applies it.
 */

import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { hashFile } from "./sessions.js";

export type SuggestionState = "open" | "approved" | "denied" | "refused" | "withdrawn" | "undone";
export type SuggestionDecision = "approved" | "denied";

export interface OfficeSuggestion {
  id: string;
  /** Place in words for the owner, for example "Budget, B5" or "Slide 2". */
  place: string;
  old: string;
  new: string;
  /** The old and the new format in words for the owner, when the suggestion changes the format. */
  format?: { old: string; new: string };
  reason: string;
  state: SuggestionState;
  /** The panel that makes this change without asking the owner (setting "Changes in Office"). */
  auto?: string;
  /** What the owner decided. Set before the bridge applies it; the state follows. */
  decision?: SuggestionDecision;
  /** Why the suggestion was refused, in words for the owner. */
  note?: string;
  /** Data of the office bridge to find the place again. The box does not read it. */
  target: Record<string, unknown>;
  /** What the office bridge needs to put the old version back. Only for an approved suggestion. */
  undo?: unknown[];
  createdAt: string;
  decidedAt?: string;
}

interface FileRecord {
  file: string;
  /** Hash of the file at the last open or save: it finds a file that was renamed or moved. */
  hash: string;
  openedAt: string;
  goneSince?: string;
  suggestions: OfficeSuggestion[];
}

const DAY_MS = 24 * 60 * 60 * 1000;
export const KEEP_AFTER_OPEN_DAYS = 90;
export const KEEP_AFTER_GONE_DAYS = 30;
/** Decided suggestions that a record keeps for the list in the Office panel. */
const KEEP_DECIDED = 50;

export function newSuggestionId(): string {
  return randomBytes(6).toString("hex");
}

export class OfficeSuggestionStore {
  private readonly dir: string;

  constructor(stateDir: string) {
    this.dir = path.join(stateDir, "office", "suggestions");
  }

  private recordPath(absPath: string): string {
    return path.join(this.dir, `${createHash("sha256").update(absPath).digest("hex").slice(0, 32)}.json`);
  }

  private readRecord(recordPath: string): FileRecord | null {
    try {
      return JSON.parse(fs.readFileSync(recordPath, "utf8")) as FileRecord;
    } catch {
      return null;
    }
  }

  private writeRecord(record: FileRecord): void {
    fs.mkdirSync(this.dir, { recursive: true });
    const target = this.recordPath(record.file);
    fs.writeFileSync(`${target}.tmp`, JSON.stringify(record));
    fs.renameSync(`${target}.tmp`, target);
  }

  private records(): Array<{ recordPath: string; record: FileRecord }> {
    let names: string[];
    try {
      names = fs.readdirSync(this.dir).filter((name) => name.endsWith(".json"));
    } catch {
      return [];
    }
    return names.flatMap((name) => {
      const recordPath = path.join(this.dir, name);
      const record = this.readRecord(recordPath);
      return record ? [{ recordPath, record }] : [];
    });
  }

  /** The suggestions of a file that the owner opens. Finds the record of a renamed or moved file by its content. */
  open(absPath: string, now = new Date()): OfficeSuggestion[] {
    const hash = hashFile(absPath) ?? "";
    let record = this.readRecord(this.recordPath(absPath));
    if (!record && hash) {
      // Blank files have the same bytes, and the empty record of one has nothing to take.
      const moved = this.records().find((r) => r.record.hash === hash && r.record.suggestions.length > 0 && !fs.existsSync(r.record.file));
      if (moved) {
        fs.rmSync(moved.recordPath, { force: true });
        record = { ...moved.record, file: absPath };
      }
    }
    this.cleanUp(now);
    if (!record) return [];
    this.writeRecord({ ...record, hash, openedAt: now.toISOString(), goneSince: undefined });
    return record.suggestions;
  }

  /**
   * Frees a path for another file. The record that an earlier file with this path left stays under a
   * path that no file has, so that the earlier file still finds it by its content after a rename on
   * the desktop.
   */
  release(absPath: string): void {
    const record = this.readRecord(this.recordPath(absPath));
    if (!record) return;
    if (record.suggestions.length > 0) this.writeRecord({ ...record, file: `${absPath}#${newSuggestionId()}` });
    fs.rmSync(this.recordPath(absPath), { force: true });
  }

  /** A new file starts with an empty record. Without it, `open` could find the record of another blank file. */
  start(absPath: string, now = new Date()): void {
    this.release(absPath);
    this.writeRecord({ file: absPath, hash: hashFile(absPath) ?? "", openedAt: now.toISOString(), suggestions: [] });
  }

  /** Follows a rename in Office. */
  rename(from: string, to: string): void {
    this.release(to);
    const record = this.readRecord(this.recordPath(from));
    if (!record) return;
    this.writeRecord({ ...record, file: to });
    fs.rmSync(this.recordPath(from), { force: true });
  }

  list(absPath: string): OfficeSuggestion[] {
    return this.readRecord(this.recordPath(absPath))?.suggestions ?? [];
  }

  private change(absPath: string, edit: (suggestions: OfficeSuggestion[]) => OfficeSuggestion[]): void {
    const record = this.readRecord(this.recordPath(absPath)) ?? {
      file: absPath,
      hash: hashFile(absPath) ?? "",
      openedAt: new Date().toISOString(),
      suggestions: [],
    };
    const suggestions = edit(record.suggestions);
    const decided = suggestions.filter((s) => s.state !== "open");
    const drop = new Set(decided.slice(0, Math.max(0, decided.length - KEEP_DECIDED)).map((s) => s.id));
    this.writeRecord({ ...record, suggestions: suggestions.filter((s) => !drop.has(s.id)) });
  }

  add(absPath: string, suggestions: OfficeSuggestion[]): void {
    if (suggestions.length > 0) this.change(absPath, (list) => [...list, ...suggestions]);
  }

  /** Stores the decision of the owner, before the bridge applies it. False when the suggestion is not open. */
  decide(absPath: string, id: string, decision: SuggestionDecision, now = new Date()): boolean {
    if (!this.list(absPath).some((s) => s.id === id && s.state === "open")) return false;
    this.change(absPath, (list) =>
      list.map((s) => (s.id === id ? { ...s, decision, decidedAt: now.toISOString() } : s)),
    );
    return true;
  }

  /**
   * Stores the state that the bridge found in the file. False when the suggestion is not open, or
   * when it is not approved for the state "undone". Returns the suggestion as it was before.
   */
  finish(absPath: string, id: string, state: Exclude<SuggestionState, "open">, { note, undo }: { note?: string; undo?: unknown[] } = {}): OfficeSuggestion | false {
    const before = this.list(absPath).find((s) => s.id === id && s.state === (state === "undone" ? "approved" : "open"));
    if (!before) return false;
    this.change(absPath, (list) => list.map((s) => (s.id === id ? { ...s, state, note, undo: state === "approved" ? undo : undefined } : s)));
    return before;
  }

  /** Follows a save of the file, so that a rename after the save is found. */
  saved(absPath: string): void {
    const record = this.readRecord(this.recordPath(absPath));
    if (record) this.writeRecord({ ...record, hash: hashFile(absPath) ?? record.hash });
  }

  cleanUp(now = new Date()): void {
    for (const { recordPath, record } of this.records()) {
      const gone = !fs.existsSync(record.file);
      const goneSince = gone ? (record.goneSince ?? now.toISOString()) : undefined;
      const unused = now.getTime() - Date.parse(record.openedAt) > KEEP_AFTER_OPEN_DAYS * DAY_MS;
      const goneLong = goneSince && now.getTime() - Date.parse(goneSince) > KEEP_AFTER_GONE_DAYS * DAY_MS;
      if (unused || goneLong) fs.rmSync(recordPath, { force: true });
      else if (goneSince !== record.goneSince) this.writeRecord({ ...record, goneSince });
    }
  }
}
