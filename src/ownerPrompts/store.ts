/**
 * The owner prompt store (change owner-prompt-store, design.md, decision 1): every owner prompt of
 * the box in one JSON file, `<joshu state>/owner-prompts/prompts.json`, behind one async lock.
 *
 * Only this store changes the state of an owner prompt. Each change happens inside the lock and only
 * while the owner prompt is open, so an owner prompt ends once. The store emits event `change` with
 * the owner prompt after each change, and the producers, the jChat relay, and the delivery code
 * listen to it.
 *
 * Timers: one timer at the next due time expires an owner prompt at its expiry and cancels an owner
 * prompt of Hermes whose producer stopped waiting (decision 6). Ended owner prompts stay 7 days, so
 * that a late reply gets the answer that the request already ended.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import { joshuStateDir } from "../joshuStateDir.js";
import type {
  OpenOwnerPromptInput,
  OwnerPrompt,
  OwnerPromptChoice,
  OwnerPromptEndedBy,
  StoreResult,
} from "./types.js";

/** An owner prompt of Hermes whose producer has not waited for this long has a producer that is gone. */
export const PRODUCER_GONE_MS = 60_000;
/** How long an ended owner prompt stays in the file. */
export const ENDED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

type StoreFile = { version: 1; nextId: number; prompts: OwnerPrompt[] };

export function ownerPromptsFile(projectRoot = process.cwd()): string {
  return path.join(joshuStateDir(projectRoot), "owner-prompts", "prompts.json");
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** True when `token` is the resolve token of `prompt`. */
export function tokenMatches(prompt: OwnerPrompt, token: string): boolean {
  if (!prompt.tokenHash || !token) return false;
  const a = Buffer.from(prompt.tokenHash, "hex");
  const b = Buffer.from(hashToken(token), "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

function normalize(value: unknown): StoreFile {
  const raw = value && typeof value === "object" ? (value as Partial<StoreFile>) : {};
  const prompts = Array.isArray(raw.prompts) ? raw.prompts : [];
  const maxId = prompts.reduce((max, p) => Math.max(max, Number(p.id) || 0), 0);
  const nextId = Number.isInteger(raw.nextId) && (raw.nextId as number) > maxId ? (raw.nextId as number) : maxId + 1;
  return { version: 1, nextId, prompts };
}

type Change = { changed: OwnerPrompt[] };

export class OwnerPromptStore extends EventEmitter {
  private tail: Promise<unknown> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private started = false;

  constructor(
    readonly file: string,
    private readonly now: () => number = Date.now,
  ) {
    super();
    this.setMaxListeners(0);
  }

  static forProject(projectRoot = process.cwd()): OwnerPromptStore {
    return new OwnerPromptStore(ownerPromptsFile(projectRoot));
  }

  private async readUnlocked(): Promise<{ state: StoreFile; text?: string }> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: normalize(undefined) };
      throw new Error(`owner prompt store read failed: ${(error as Error).message}`);
    }
    try {
      return { state: normalize(JSON.parse(text)), text };
    } catch (error) {
      throw new Error(`owner prompt store read failed: ${(error as Error).message}`);
    }
  }

  private async writeUnlocked(state: StoreFile, previousText?: string): Promise<void> {
    const text = `${JSON.stringify(state, null, 2)}\n`;
    if (text === previousText) return;
    await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temp, text, { mode: 0o600 });
    await rename(temp, this.file);
  }

  /**
   * Run `mutate` under the lock. Before `mutate`, the store ends each owner prompt that is due
   * (expiry, producer gone) and drops old ended owner prompts, so no caller sees a stale open state.
   */
  private transaction<T>(mutate: (state: StoreFile, change: Change) => T): Promise<T> {
    const run = this.tail
      .catch(() => undefined)
      .then(async () => {
        const { state, text } = await this.readUnlocked();
        const change: Change = { changed: [] };
        this.endDue(state, change);
        const result = mutate(state, change);
        await this.writeUnlocked(state, text);
        for (const prompt of change.changed) this.emit("change", structuredClone(prompt));
        this.schedule(state);
        return result;
      });
    this.tail = run;
    return run;
  }

  private end(prompt: OwnerPrompt, change: Change, state: OwnerPrompt["state"], endedBy: OwnerPromptEndedBy, choice?: OwnerPromptChoice): void {
    prompt.state = state;
    prompt.endedAt = new Date(this.now()).toISOString();
    prompt.endedBy = endedBy;
    if (choice) prompt.choice = choice;
    change.changed.push(prompt);
  }

  private endDue(state: StoreFile, change: Change): void {
    const now = this.now();
    for (const prompt of state.prompts) {
      if (prompt.state !== "open") continue;
      if (Date.parse(prompt.expiresAt) <= now) {
        this.end(prompt, change, "expired", "expiry");
      } else if (prompt.kind === "hermes_approval" && Date.parse(prompt.lastPollAt ?? prompt.createdAt) + PRODUCER_GONE_MS <= now) {
        this.end(prompt, change, "cancelled", "producer_gone");
      }
    }
    state.prompts = state.prompts.filter(
      (p) => p.state === "open" || !p.endedAt || Date.parse(p.endedAt) + ENDED_RETENTION_MS > now,
    );
  }

  /** The next time an open owner prompt is due: its expiry, or the time its producer counts as gone. */
  private schedule(state: StoreFile): void {
    if (!this.started) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    let due = Infinity;
    for (const p of state.prompts) {
      if (p.state !== "open") continue;
      due = Math.min(due, Date.parse(p.expiresAt));
      if (p.kind === "hermes_approval") due = Math.min(due, Date.parse(p.lastPollAt ?? p.createdAt) + PRODUCER_GONE_MS);
    }
    if (!Number.isFinite(due)) return;
    const delay = Math.min(Math.max(due - this.now(), 0) + 5, 2 ** 31 - 1);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.sweep().catch((error) => console.warn(`[owner-prompts] sweep failed: ${(error as Error).message}`));
    }, delay);
    this.timer.unref?.();
  }

  /**
   * Start the timers, and cancel each open owner prompt of the action guard: its waiter was in the
   * process before this start (design.md, decision 6). An owner prompt of Hermes is cancelled when its
   * producer has not waited for PRODUCER_GONE_MS.
   */
  async start(): Promise<OwnerPrompt[]> {
    this.started = true;
    return this.transaction((state, change) => {
      for (const prompt of state.prompts) {
        if (prompt.state === "open" && prompt.kind === "action_guard") this.end(prompt, change, "cancelled", "producer_gone");
      }
      return change.changed.map((p) => structuredClone(p));
    });
  }

  stop(): void {
    this.started = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** End what is due. Returns the owner prompts that ended. */
  sweep(): Promise<OwnerPrompt[]> {
    return this.transaction((_state, change) => change.changed.map((p) => structuredClone(p)));
  }

  /** Open an owner prompt. Returns the resolve token only when `withToken` is set; the file has its hash. */
  open(input: OpenOwnerPromptInput): Promise<{ prompt: OwnerPrompt; token?: string }> {
    const token = input.withToken ? randomBytes(24).toString("base64url") : undefined;
    return this.transaction((state, change) => {
      const now = this.now();
      const prompt: OwnerPrompt = {
        id: state.nextId++,
        kind: input.kind,
        origin: { ...input.origin },
        step: input.step,
        ...(input.detail ? { detail: input.detail } : {}),
        ...(input.effect ? { effect: input.effect } : {}),
        requestLabel: input.requestLabel,
        choices: [...input.choices],
        route: input.route,
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + Math.max(0, input.expiresInMs)).toISOString(),
        state: "open",
        ...(token ? { tokenHash: hashToken(token) } : {}),
        ...(input.kind === "hermes_approval" ? { lastPollAt: new Date(now).toISOString() } : {}),
        ...(input.publicApp ? { publicApp: { ...input.publicApp } } : {}),
      };
      state.prompts.push(prompt);
      change.changed.push(prompt);
      return { prompt: structuredClone(prompt), ...(token ? { token } : {}) };
    });
  }

  get(id: number): Promise<OwnerPrompt | null> {
    return this.transaction((state) => {
      const prompt = state.prompts.find((p) => p.id === id);
      return prompt ? structuredClone(prompt) : null;
    });
  }

  list(filter: (prompt: OwnerPrompt) => boolean = () => true): Promise<OwnerPrompt[]> {
    return this.transaction((state) => state.prompts.filter(filter).map((p) => structuredClone(p)));
  }

  /**
   * The answer of the owner (a reply on a channel or a click on a jChat card). `deny` ends the owner
   * prompt as denied, `once` and `session` as approved. Only the callers of design.md, decision 3 call it.
   */
  resolve(id: number, choice: OwnerPromptChoice, by: "reply" | "card"): Promise<StoreResult> {
    return this.transaction((state, change): StoreResult => {
      const prompt = state.prompts.find((p) => p.id === id);
      if (!prompt) return { ok: false, reason: "not_found" };
      if (prompt.state !== "open") return { ok: false, reason: "ended", prompt: structuredClone(prompt) };
      if (!prompt.choices.includes(choice)) return { ok: false, reason: "choice_not_allowed", prompt: structuredClone(prompt) };
      this.end(prompt, change, choice === "deny" ? "denied" : "approved", by, choice);
      return { ok: true, prompt: structuredClone(prompt) };
    });
  }

  /** The producer stopped waiting (`producer_stopped`) or is gone (`producer_gone`). */
  cancel(id: number, endedBy: "producer_stopped" | "producer_gone"): Promise<StoreResult> {
    return this.transaction((state, change): StoreResult => {
      const prompt = state.prompts.find((p) => p.id === id);
      if (!prompt) return { ok: false, reason: "not_found" };
      if (prompt.state !== "open") return { ok: false, reason: "ended", prompt: structuredClone(prompt) };
      this.end(prompt, change, "cancelled", endedBy);
      return { ok: true, prompt: structuredClone(prompt) };
    });
  }

  /** Record a wait of the producer of an owner prompt of Hermes. */
  touch(id: number): Promise<OwnerPrompt | null> {
    return this.transaction((state) => {
      const prompt = state.prompts.find((p) => p.id === id);
      if (!prompt) return null;
      if (prompt.state === "open") prompt.lastPollAt = new Date(this.now()).toISOString();
      return structuredClone(prompt);
    });
  }

  /**
   * Wait until owner prompt `id` ends, or for `maxMs`. Returns the owner prompt as it is then, or null
   * when the store has no owner prompt `id`.
   */
  async wait(id: number, maxMs: number): Promise<OwnerPrompt | null> {
    let settle: ((prompt: OwnerPrompt | null) => void) | null = null;
    const ended = new Promise<OwnerPrompt | null>((resolve) => {
      settle = resolve;
    });
    const onChange = (prompt: OwnerPrompt) => {
      if (prompt.id === id && prompt.state !== "open") settle?.(prompt);
    };
    this.on("change", onChange);
    const timer = setTimeout(() => settle?.(null), Math.max(0, maxMs));
    try {
      const current = await this.get(id);
      if (!current || current.state !== "open") return current;
      const result = await ended;
      return result ?? (await this.get(id));
    } finally {
      clearTimeout(timer);
      this.off("change", onChange);
    }
  }
}

const stores = new Map<string, OwnerPromptStore>();

/** One store for each file in this process, so every caller shares the lock and the events. */
export function ownerPromptStore(projectRoot = process.cwd()): OwnerPromptStore {
  const file = ownerPromptsFile(projectRoot);
  let store = stores.get(file);
  if (!store) {
    store = new OwnerPromptStore(file);
    stores.set(file, store);
  }
  return store;
}
