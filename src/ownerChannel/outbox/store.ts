/**
 * Store of the owner-projects outbox (change owner-projects, task 6.1): the outbox items about
 * tasks, in `outbox.json` of the owner-projects state folder. The file has the shape of the
 * realtime-goals state with no goals, so OwnerOutbox works on it unchanged.
 */
import { copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import { ownerProjectsStateDir } from "../../ownerTasks/paths.js";
import type { OwnerOutboxStore } from "./outbox.js";
import type { RealtimeGoalState } from "./types.js";

export function ownerProjectsOutboxPath(projectRoot = process.cwd()): string {
  return path.join(ownerProjectsStateDir(projectRoot), "outbox.json");
}

function normalize(value: unknown): RealtimeGoalState {
  const raw = value && typeof value === "object" && !Array.isArray(value) ? (value as Partial<RealtimeGoalState>) : {};
  const owner = raw.owner && typeof raw.owner === "object" && raw.owner.presence ? raw.owner : undefined;
  return {
    version: 1,
    goals: [],
    outbox: Array.isArray(raw.outbox) ? raw.outbox : [],
    // Items about tasks need no migration of goal deliveries.
    owner: owner ?? { presence: { consecutiveMisses: 0 }, migratedAt: new Date(0).toISOString() },
  };
}

export class OwnerProjectsOutboxStore implements OwnerOutboxStore {
  private tail: Promise<unknown> = Promise.resolve();

  constructor(readonly file: string) {}

  static forProject(projectRoot = process.cwd()): OwnerProjectsOutboxStore {
    return new OwnerProjectsOutboxStore(ownerProjectsOutboxPath(projectRoot));
  }

  private async readUnlocked(): Promise<{ state: RealtimeGoalState; text?: string }> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: normalize(undefined) };
      throw new Error(`owner outbox state read failed: ${(error as Error).message}`);
    }
    try {
      return { state: normalize(JSON.parse(text)), text };
    } catch (error) {
      throw new Error(`owner outbox state read failed: ${(error as Error).message}`);
    }
  }

  private async writeUnlocked(state: RealtimeGoalState, previousText?: string): Promise<void> {
    const text = `${JSON.stringify({ version: 1, outbox: state.outbox ?? [], owner: state.owner }, null, 2)}\n`;
    if (text === previousText) return;
    await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temp, text, { mode: 0o600 });
    await rename(temp, this.file);
  }

  transaction<T>(mutate: (state: RealtimeGoalState) => { result: T; changed: boolean }): Promise<T> {
    const run = this.tail
      .catch(() => undefined)
      .then(async () => {
        const { state, text } = await this.readUnlocked();
        const next = mutate(state);
        if (next.changed) await this.writeUnlocked(state, text);
        return next.result;
      });
    this.tail = run;
    return run;
  }

  read(): Promise<RealtimeGoalState> {
    return this.transaction((state) => ({ result: structuredClone(state), changed: false }));
  }

  async backupOnce(tag: string): Promise<string | undefined> {
    const backup = `${this.file}.bak-${tag}`;
    try {
      await readFile(backup);
      return undefined;
    } catch {
      /* not backed up yet */
    }
    try {
      await copyFile(this.file, backup);
      return backup;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }
}
