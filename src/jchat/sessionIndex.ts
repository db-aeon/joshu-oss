/**
 * The index of jChat sessions (change jchat-full-chat, D4).
 *
 * The gateway socket stores every session it creates with source `local`, so jChat keeps the ids of its
 * own sessions in `<joshu state>/jchat/sessions.json`. Legacy jChat sessions (from the OpenAI-style
 * chat endpoint) are found by their id prefix `hermes-chat-` and source `api_server`.
 */
import fs from "node:fs";
import path from "node:path";
import type { JChatAppFile } from "./appState.js";

export const LEGACY_JCHAT_PREFIX = "hermes-chat-";

interface IndexEntry {
  createdAt: string;
  /** The file of a chat in the panel of a desktop app (change office-companion-edits). */
  app?: JChatAppFile;
}

interface IndexFile {
  version: 1;
  sessions: Record<string, IndexEntry>;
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

  add(sessionId: string, app?: JChatAppFile, now = new Date()): void {
    const data = this.load();
    if (data.sessions[sessionId]) return;
    data.sessions[sessionId] = {
      createdAt: now.toISOString(),
      ...(app ? { app: { id: app.id, scope: app.scope, label: app.label } } : {}),
    };
    this.save();
  }

  remove(sessionId: string): void {
    const data = this.load();
    if (!data.sessions[sessionId]) return;
    delete data.sessions[sessionId];
    this.save();
  }

  /**
   * Drop the ids that Hermes answered it no longer has (a session prune or a delete in Hermes). An id
   * younger than a day stays, because Hermes stores a new chat only with its first message.
   */
  forgetGone(goneIds: Set<string>, now = new Date()): void {
    const data = this.load();
    let changed = false;
    for (const id of goneIds) {
      const entry = data.sessions[id];
      if (!entry) continue;
      if (now.getTime() - Date.parse(entry.createdAt) > 24 * 60 * 60 * 1000) {
        delete data.sessions[id];
        changed = true;
      }
    }
    if (changed) this.save();
  }

  /** The file of a chat in the panel of a desktop app. */
  appFile(sessionId: string): JChatAppFile | undefined {
    return this.load().sessions[sessionId]?.app;
  }

  /** The newest chat of a file in the panel of a desktop app. */
  lastOfFile(appId: string, scope: string): string | null {
    const chats = Object.entries(this.load().sessions).filter(([, entry]) => entry.app?.id === appId && entry.app.scope === scope);
    return chats.sort(([, a], [, b]) => b.createdAt.localeCompare(a.createdAt))[0]?.[0] ?? null;
  }

  private changeFiles(appId: string, scope: string, change: (app: JChatAppFile) => JChatAppFile): void {
    let changed = false;
    for (const entry of Object.values(this.load().sessions)) {
      if (entry.app?.id !== appId || entry.app.scope !== scope) continue;
      entry.app = change(entry.app);
      changed = true;
    }
    if (changed) this.save();
  }

  /** Give one chat of a desktop app another file, for example when the chat made the file. */
  setAppFile(sessionId: string, app: JChatAppFile): void {
    const entry = this.load().sessions[sessionId];
    if (!entry) return;
    entry.app = { id: app.id, scope: app.scope, label: app.label };
    this.save();
  }

  /** The file has a new name for the owner, and its scope stays. */
  relabelFile(appId: string, scope: string, label: string): void {
    this.changeFiles(appId, scope, (app) => ({ ...app, label }));
  }

  /** The app renamed a file: its chats stay with it. */
  renameFile(appId: string, from: string, to: { scope: string; label: string }): void {
    this.releaseFile(appId, to.scope);
    this.changeFiles(appId, from, (app) => ({ ...app, ...to }));
  }

  /** Another file gets this path. The chats of the earlier file stay in the list of past chats with their label. */
  releaseFile(appId: string, scope: string): void {
    this.changeFiles(appId, scope, (app) => ({ ...app, scope: "" }));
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
