/**
 * The index of jChat sessions (change jchat-full-chat, D4).
 *
 * The gateway socket stores every session it creates with source `local`, so jChat keeps the ids of its
 * own sessions in `<joshu state>/jchat/sessions.json`. Legacy jChat sessions (from the OpenAI-style
 * chat endpoint) are found by their id prefix `hermes-chat-` and source `api_server`.
 */
import fs from "node:fs";
import path from "node:path";

export const LEGACY_JCHAT_PREFIX = "hermes-chat-";

interface IndexFile {
  version: 1;
  sessions: Record<string, { createdAt: string }>;
}

export class JChatSessionIndex {
  private readonly file: string;
  private cache: IndexFile | null = null;

  constructor(stateDir: string) {
    this.file = path.join(stateDir, "jchat", "sessions.json");
  }

  private load(): IndexFile {
    if (this.cache) return this.cache;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, "utf8")) as IndexFile;
      if (parsed && parsed.version === 1 && parsed.sessions && typeof parsed.sessions === "object") {
        this.cache = parsed;
        return parsed;
      }
    } catch {
      /* missing or unreadable: start empty */
    }
    this.cache = { version: 1, sessions: {} };
    return this.cache;
  }

  private save(): void {
    const data = this.load();
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  add(sessionId: string, now = new Date()): void {
    const data = this.load();
    if (data.sessions[sessionId]) return;
    data.sessions[sessionId] = { createdAt: now.toISOString() };
    this.save();
  }

  remove(sessionId: string): void {
    const data = this.load();
    if (!data.sessions[sessionId]) return;
    delete data.sessions[sessionId];
    this.save();
  }

  /**
   * Drop the ids that Hermes no longer has (a session prune can delete sessions). An id younger than a
   * day stays, so a list that races a new chat cannot drop it.
   */
  retain(liveIds: Set<string>, now = new Date()): void {
    const data = this.load();
    let changed = false;
    for (const [id, entry] of Object.entries(data.sessions)) {
      const age = now.getTime() - Date.parse(entry.createdAt);
      if (!liveIds.has(id) && age > 24 * 60 * 60 * 1000) {
        delete data.sessions[id];
        changed = true;
      }
    }
    if (changed) this.save();
  }

  ids(): Set<string> {
    return new Set(Object.keys(this.load().sessions));
  }

  /** A session that jChat may open: one in the index, or a legacy jChat session. */
  isJChatSession(sessionId: string): boolean {
    return Boolean(this.load().sessions[sessionId]) || sessionId.startsWith(LEGACY_JCHAT_PREFIX);
  }
}

export function isLegacyJChatRow(row: { session_id?: string; id?: string; source?: string | null }): boolean {
  const id = row.session_id ?? row.id ?? "";
  return id.startsWith(LEGACY_JCHAT_PREFIX) && (row.source ?? "api_server") === "api_server";
}
