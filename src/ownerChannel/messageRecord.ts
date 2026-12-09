import fs from "node:fs/promises";
import path from "node:path";
import { ownerMessageRecordPath } from "../ownerTasks/paths.js";
import type { OwnerChannel } from "../ownerTasks/types.js";

/**
 * The owner message record (change owner-projects, capability owner-message-intake): each message
 * between the owner and the box, on every channel. The project block and the owner outbox read it.
 * One JSON line for each message; the file keeps the latest `MAX_RECORDS` messages.
 */
export type OwnerMessageDirection = "in" | "out";

export type OwnerMessage = {
  at: string;
  channel: OwnerChannel;
  /** Chat, thread, or address of the message on its channel. */
  chat: string;
  thread: string;
  direction: OwnerMessageDirection;
  /** The text, cut to `MAX_TEXT` characters. */
  text: string;
  /** The project when the companion named one. */
  project: string;
  taskId: string;
  /** For a message to the owner: true when delivered, false when not delivered, null while unknown. */
  delivered: boolean | null;
  /** The outbox item of a message to the owner. */
  outboxItemId: string;
};

export type OwnerMessageInput = Partial<Omit<OwnerMessage, "at" | "channel" | "direction">> & {
  channel: OwnerChannel;
  direction: OwnerMessageDirection;
  at?: string;
};

const MAX_TEXT = 1000;
const MAX_RECORDS = 2000;
const COMPACT_EVERY = 200;

let writeChain: Promise<unknown> = Promise.resolve();

export class OwnerMessageRecord {
  private appendsSinceCompact = 0;

  constructor(private readonly file: string) {}

  static forProject(projectRoot = process.cwd()): OwnerMessageRecord {
    return new OwnerMessageRecord(ownerMessageRecordPath(projectRoot));
  }

  /** Append one message. Never throws: a failed write is logged and the message flow goes on. */
  async append(input: OwnerMessageInput): Promise<OwnerMessage | null> {
    const message: OwnerMessage = {
      at: input.at || new Date().toISOString(),
      channel: input.channel,
      chat: String(input.chat ?? "").trim(),
      thread: String(input.thread ?? "").trim(),
      direction: input.direction,
      text: String(input.text ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_TEXT),
      project: String(input.project ?? "").trim(),
      taskId: String(input.taskId ?? "").trim(),
      delivered: input.direction === "out" ? (typeof input.delivered === "boolean" ? input.delivered : null) : null,
      outboxItemId: String(input.outboxItemId ?? "").trim(),
    };
    const run = writeChain.then(async () => {
      await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      await fs.appendFile(this.file, `${JSON.stringify(message)}\n`, { mode: 0o600 });
      this.appendsSinceCompact += 1;
      if (this.appendsSinceCompact >= COMPACT_EVERY) {
        this.appendsSinceCompact = 0;
        await this.compact();
      }
    });
    writeChain = run.catch(() => undefined);
    try {
      await run;
      return message;
    } catch (error) {
      console.warn(`[owner-message-record] append failed: ${(error as Error).message}`);
      return null;
    }
  }

  /** Set the delivery of the message of an outbox item. */
  async markDelivered(outboxItemId: string, delivered: boolean): Promise<void> {
    const id = outboxItemId.trim();
    if (!id) return;
    const run = writeChain.then(async () => {
      const all = await this.readAll();
      let changed = false;
      for (const m of all) {
        if (m.outboxItemId === id && m.delivered !== delivered) {
          m.delivered = delivered;
          changed = true;
        }
      }
      if (changed) await this.writeAll(all);
    });
    writeChain = run.catch(() => undefined);
    await run.catch((error) => console.warn(`[owner-message-record] update failed: ${(error as Error).message}`));
  }

  /** The latest messages, oldest first. */
  async recent(limit = 200): Promise<OwnerMessage[]> {
    await writeChain;
    const all = await this.readAll();
    return all.slice(-limit);
  }

  private async readAll(): Promise<OwnerMessage[]> {
    let raw: string;
    try {
      raw = await fs.readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const out: OwnerMessage[] = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as OwnerMessage);
      } catch {
        // A cut line (a crash during a write) is skipped.
      }
    }
    return out;
  }

  private async writeAll(all: OwnerMessage[]): Promise<void> {
    const keep = all.slice(-MAX_RECORDS);
    const tmp = `${this.file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, keep.map((m) => JSON.stringify(m)).join("\n") + (keep.length ? "\n" : ""), { mode: 0o600 });
    await fs.rename(tmp, this.file);
  }

  private async compact(): Promise<void> {
    const all = await this.readAll();
    if (all.length > MAX_RECORDS) await this.writeAll(all);
  }
}

/** The latest message of the owner on a written channel within `withinMs` (a phone call not counted). */
export function latestWrittenOwnerChannel(
  messages: OwnerMessage[],
  now = Date.now(),
  withinMs = 14 * 24 * 60 * 60_000,
): OwnerMessage | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m || m.direction !== "in") continue;
    if (m.channel === "voice" || m.channel === "jchat_voice" || m.channel === "team" || m.channel === "system") continue;
    const at = Date.parse(m.at);
    if (!Number.isFinite(at) || now - at > withinMs) return null;
    return m;
  }
  return null;
}
