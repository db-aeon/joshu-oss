/**
 * The page's side of the office bridge (apps/office/public/bridge/bridge.js), a hidden plugin in
 * the office editor. Each call goes to the plugin with postMessage and gets one answer.
 */

export interface BridgeSuggestion {
  id: string;
  place: string;
  old: string;
  new: string;
  /** The old and the new format in words, when the suggestion changes the format. */
  format?: { old: string; new: string };
  reason: string;
  state: "open" | "approved" | "denied" | "refused" | "withdrawn" | "undone";
  /** The panel that makes this change without asking the owner. */
  auto?: string;
  decision?: "approved" | "denied";
  note?: string;
  /** What the bridge needs to put the old version back. */
  undo?: unknown[];
  target: { cells?: Array<{ at: string; old: string; new: string; shown: string }>; sheet?: string } & Record<string, unknown>;
}

export interface BridgeState {
  id: string;
  state: BridgeSuggestion["state"];
  note?: string;
  undo?: unknown[];
}

/** The setting "Changes in Office": ask for each change, make the changes without asking, or make none. */
export type ChangeSetting = "ask" | "apply" | "off";

/** What the owner selected: the text, and where it is in the words of the owner. */
export interface OfficeSelection {
  text: string;
  label: string;
  places?: string[];
  sheet?: string;
  range?: string;
  slide?: number;
}

const ANSWER_TIMEOUT_MS = 18_000;

export class OfficeBridge {
  /** "word", "cell", or "slide" after the plugin started. */
  editor = "";
  private frame: Window | null = null;
  private count = 0;
  private readonly waiting = new Map<number, (data: { result?: unknown; error?: string }) => void>();
  private markReady: () => void = () => undefined;
  /** Set by the page when the whole file is in the editor. A call before that could read a part of it. */
  markLoaded: () => void = () => undefined;
  private readonly ready = Promise.all([
    new Promise<void>((resolve) => (this.markReady = resolve)),
    new Promise<void>((resolve) => (this.markLoaded = resolve)),
  ]);

  constructor() {
    window.addEventListener("message", (event: MessageEvent) => {
      if (event.origin !== window.location.origin || event.data?.to !== "joshu-office-panel") return;
      if (event.data.ready) {
        this.frame = event.source as Window;
        this.editor = String(event.data.editor ?? "");
        this.markReady();
        return;
      }
      if (event.source !== this.frame) return;
      this.waiting.get(event.data.n)?.(event.data);
    });
  }

  async call<T>(op: string, args: Record<string, unknown> = {}): Promise<T> {
    const timeout = new Promise<never>((_, reject) =>
      window.setTimeout(() => reject(new Error("The office editor did not answer in time.")), ANSWER_TIMEOUT_MS),
    );
    await Promise.race([this.ready, timeout]);
    const n = ++this.count;
    const answer = new Promise<{ result?: unknown; error?: string }>((resolve) => this.waiting.set(n, resolve));
    this.frame?.postMessage({ to: "joshu-office-bridge", n, op, args }, window.location.origin);
    try {
      const { result, error } = await Promise.race([answer, timeout]);
      if (error) throw new Error(error);
      return result as T;
    } finally {
      this.waiting.delete(n);
    }
  }
}
