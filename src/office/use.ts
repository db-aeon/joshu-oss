/**
 * Counts of the use of the Office app (change office-companion-edits, design decision 13), in
 * `<Joshu state>/office/use.jsonl`. A line holds the time, the file type, and the kind. It never
 * holds a file name, file content, or a message. Skill owner-engagement-audit counts the lines.
 */

import fs from "node:fs";
import path from "node:path";

export type OfficeUseKind = "created" | "opened" | "reopened" | "request" | "made" | "approved" | "applied" | "undone" | "denied" | "refused" | "withdrawn";

export class OfficeUseLog {
  readonly file: string;

  constructor(stateDir: string) {
    this.file = path.join(stateDir, "office", "use.jsonl");
  }

  add(kind: OfficeUseKind, type: string, at = new Date()): void {
    // A count must never stop the work of the owner, for example on a full disk.
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.appendFileSync(this.file, `${JSON.stringify({ at: at.toISOString(), type, kind })}\n`, "utf8");
    } catch (err) {
      console.warn(`[office] use count failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
