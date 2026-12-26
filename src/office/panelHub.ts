/**
 * Open Office windows (change office-companion-edits, design decision 3). Each window keeps an
 * event stream to the Joshu API. The hub sends a request of the companion to the window that the
 * panel id names, and gives the answer of the window back to the waiting tool call.
 */

import { randomBytes } from "node:crypto";
import type { Response } from "express";
import { sseSend } from "../httpSse.js";

export interface OfficeWindow {
  id: string;
  /** Absolute path of the open file. */
  file: string;
  fileType: string;
  res: Response;
}

export interface PanelAnswer {
  result?: unknown;
  error?: string;
}

/** How long a tool call waits for the window. */
export const ASK_TIMEOUT_MS = 20_000;
/** A browser connects its event stream again after a short loss, so a missing window gets this time. */
export const RECONNECT_WAIT_MS = 4_000;
/** A late answer is still taken for this time, so that its suggestions are stored. */
const LATE_ANSWER_MS = 5 * 60_000;

export class OfficePanelHub {
  private readonly windows = new Map<string, OfficeWindow>();
  private readonly waiting = new Map<string, { panel: string; done: (answer: PanelAnswer) => void }>();

  constructor(private readonly times = { ask: ASK_TIMEOUT_MS, reconnect: RECONNECT_WAIT_MS }) {}

  connect(window: OfficeWindow): void {
    const before = this.windows.get(window.id);
    this.windows.set(window.id, window);
    if (before && before.res !== window.res) before.res.end();
    window.res.on("close", () => {
      if (this.windows.get(window.id)?.res === window.res) this.windows.delete(window.id);
    });
  }

  /** Follows a rename in Office, so that the next request of the companion goes to the new path. */
  rename(from: string, to: string): void {
    for (const window of this.windows.values()) if (window.file === from) window.file = to;
  }

  async find(id: string): Promise<OfficeWindow | null> {
    const end = Date.now() + this.times.reconnect;
    while (!this.windows.has(id) && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
    return this.windows.get(id) ?? null;
  }

  /** Tells each window of the file to read the suggestions again. */
  broadcast(file: string, event: string, data: unknown): void {
    for (const window of this.windows.values()) if (window.file === file) sseSend(window.res, event, data);
  }

  /** Tells each open window, also the windows of other files. */
  broadcastAll(event: string, data: unknown): void {
    for (const window of this.windows.values()) sseSend(window.res, event, data);
  }

  /**
   * Sends one request to a window. `onAnswer` runs for each answer, also for one that comes after
   * the tool call gave up, because the suggestions are then in the file.
   */
  ask(window: OfficeWindow, op: string, args: unknown, onAnswer?: (answer: PanelAnswer) => void): Promise<PanelAnswer> {
    const n = randomBytes(8).toString("hex");
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ error: "timeout" }), this.times.ask);
      const drop = setTimeout(() => this.waiting.delete(n), this.times.ask + LATE_ANSWER_MS);
      drop.unref?.();
      this.waiting.set(n, {
        panel: window.id,
        done: (answer) => {
          clearTimeout(timer);
          clearTimeout(drop);
          this.waiting.delete(n);
          onAnswer?.(answer);
          resolve(answer);
        },
      });
      sseSend(window.res, "ask", { n, op, args });
    });
  }

  /** Takes the answer of a window. False when nobody asked this window. */
  answer(panel: string, n: string, answer: PanelAnswer): boolean {
    const entry = this.waiting.get(n);
    if (!entry || entry.panel !== panel) return false;
    entry.done(answer);
    return true;
  }
}
