/**
 * The last lines of the output of one public app. The restart tool of the companion returns them
 * when the public app does not answer. Each line passes the redactor first, so no value of
 * `secrets.env` reaches the file (spec public-app-isolation, "A public app has its own secrets").
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const MAX_LINES = 200;
const MAX_LINE_CHARS = 2000;

export class OutputLog {
  private lines: string[] = [];
  private partial = "";
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly file: string,
    private redact: (text: string) => string = (text) => text,
  ) {}

  setRedactor(redact: (text: string) => string): void {
    this.redact = redact;
  }

  /** Start the output of a new process: the old lines go. */
  clear(): void {
    this.lines = [];
    this.partial = "";
    this.schedule();
  }

  append(chunk: Buffer | string): void {
    const text = this.partial + chunk.toString();
    const parts = text.split(/\r?\n/);
    this.partial = parts.pop() ?? "";
    for (const part of parts) this.push(part);
    if (this.partial.length > MAX_LINE_CHARS) {
      this.push(this.partial);
      this.partial = "";
    }
  }

  /** A line of the public app service itself, for example why a start failed. */
  note(line: string): void {
    this.push(`[box] ${line}`);
  }

  private push(line: string): void {
    this.lines.push(this.redact(line).slice(0, MAX_LINE_CHARS));
    if (this.lines.length > MAX_LINES) this.lines.splice(0, this.lines.length - MAX_LINES);
    this.schedule();
  }

  tail(count = 40): string[] {
    return this.lines.slice(-count);
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, 300);
    this.timer.unref?.();
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    try {
      mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      writeFileSync(this.file, this.lines.length ? `${this.lines.join("\n")}\n` : "", { mode: 0o600 });
    } catch {
      // The output is a help for the companion. A failed write must not stop a public app.
    }
  }
}
