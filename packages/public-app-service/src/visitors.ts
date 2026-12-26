/**
 * The visitor counts of the public apps (change public-apps, design.md, D5; spec public-app-gate,
 * "The public app gate counts the visitors of each day").
 *
 * For each public app and day, the counter keeps a set of salted hashes of visitor addresses in
 * memory. The salt is random for each run of the service. The file holds only the count of each
 * public app and day, for 30 days, and never an address or a hash.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

const KEEP_DAYS = 30;

type CountsFile = { version: 1; days: Record<string, Record<string, number>> };

export function dayKey(now: number): string {
  const d = new Date(now);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export class VisitorCounter {
  private readonly salt = randomBytes(16);
  private days: Record<string, Record<string, number>> = {};
  /** The visitors that this run of the service has seen, for each day and public app. */
  private seen = new Map<string, Set<string>>();
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly file: string,
    private readonly now: () => number = Date.now,
  ) {
    try {
      const data = JSON.parse(readFileSync(file, "utf8")) as CountsFile;
      if (data && data.version === 1 && data.days && typeof data.days === "object") this.days = data.days;
    } catch {
      // No counts yet.
    }
  }

  /** Count a visitor whose request the gate passed on. A visitor counts one time for each day. */
  count(appName: string, visitor: string): void {
    const day = dayKey(this.now());
    const key = `${day}\n${appName}`;
    let set = this.seen.get(key);
    if (!set) {
      this.prune(day);
      set = new Set();
      this.seen.set(key, set);
    }
    const hash = createHash("sha256").update(this.salt).update(visitor).digest("base64url");
    if (set.has(hash)) return;
    set.add(hash);
    const counts = (this.days[day] ??= {});
    counts[appName] = (counts[appName] ?? 0) + 1;
    this.schedule();
  }

  today(appName: string): number {
    return this.days[dayKey(this.now())]?.[appName] ?? 0;
  }

  private prune(today: string): void {
    const days = Object.keys(this.days).sort();
    for (const day of days.slice(0, Math.max(0, days.length - KEEP_DAYS))) delete this.days[day];
    for (const key of this.seen.keys()) if (!key.startsWith(`${today}\n`)) this.seen.delete(key);
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, 2_000);
    this.timer.unref?.();
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    try {
      mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const temp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(temp, `${JSON.stringify({ version: 1, days: this.days } satisfies CountsFile, null, 2)}\n`, { mode: 0o600 });
      renameSync(temp, this.file);
    } catch {
      // A count is a help for the owner. A failed write must not stop the gate.
    }
  }
}
