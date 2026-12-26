/**
 * The work of the Office panel apart from its look (change office-companion-edits): it answers the
 * tools of the companion through the office bridge, keeps the list of suggestions, and applies the
 * decisions of the owner. The box keeps the records; this class holds a copy for the screen.
 */
import { OfficeBridge, type BridgeState, type BridgeSuggestion, type ChangeSetting, type OfficeSelection } from "./officeBridge.js";

export interface OpenFile {
  root: string;
  path: string;
  filename: string;
  fileType: string;
  /** Random id of this window. The companion names the window with it. */
  panel: string;
  companionName: string;
}

export interface PanelView {
  suggestions: BridgeSuggestion[];
  /** Suggestions that the bridge works on now. */
  working: ReadonlySet<string>;
  /** Suggestions that got their state since the last new suggestion. The older ones are in a closed list. */
  recent: ReadonlySet<string>;
  /** Why a decision did not work, for a suggestion that stays open. */
  problems: ReadonlyMap<string, string>;
  /** Shown results of suggested formulas, in the order of the cells. */
  results: ReadonlyMap<string, string[]>;
  selection: OfficeSelection | null;
  /** Whether the companion asks before it changes the file. */
  setting: ChangeSetting;
}

/** The message of the companion gets at most this much of the selection. office_read gives the rest. */
const SELECTION_LIMIT = 8_000;
const STATUS_EVERY_MS = 2_500;
const SAVE_AFTER_MS = 600;
/** The editor reports a change within this time after the bridge made it. */
const CHANGE_SEEN_MS = 400;
const SEND_TIMEOUT_MS = 30_000;
/** A browser refuses a larger body that must go out while the window closes. */
const KEEPALIVE_LIMIT = 60_000;
const API = "/joshu/api/office";

export class OfficePanelSession {
  readonly bridge = new OfficeBridge();
  view: PanelView = {
    suggestions: [],
    working: new Set(),
    recent: new Set(),
    problems: new Map(),
    results: new Map(),
    selection: null,
    setting: "ask",
  };
  /** Asks the editor for a copy of the file as it is now. Set by the page that made the editor. */
  downloadCopy: () => Promise<string> = () => Promise.reject(new Error("no editor"));
  /** The selection at the moment when the owner sent the message: the companion works with this one. */
  private turnSelection: OfficeSelection | null = null;
  private readonly listeners = new Set<() => void>();
  private loaded = false;
  /** True after the first list of the box is in line with the file. */
  private caughtUp = false;
  private saveTimer = 0;
  private readonly asked = new Set<string>();
  /** States that are in the open file, and that the box gets only after the office editor sent the change. */
  private readonly settled = new Map<string, BridgeState>();
  private unsent = false;
  private readonly sentWaiters = new Set<() => void>();
  /** One decision at a time, in the order of the clicks. */
  private queue: Promise<unknown> = Promise.resolve();
  /** The states go to the box in their order, so an undo never comes before its Approve. */
  private records: Promise<unknown> = Promise.resolve();

  constructor(readonly file: OpenFile) {
    window.setInterval(() => void this.checkDocument(), STATUS_EVERY_MS);
  }

  /** The owner gave the file a new name in Office. */
  rename(path: string, filename: string): void {
    this.file.path = path;
    this.file.filename = filename;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getView = (): PanelView => this.view;

  private set(change: Partial<PanelView>): void {
    this.view = { ...this.view, ...change };
    for (const listener of this.listeners) listener();
  }

  private open(): BridgeSuggestion[] {
    return this.view.suggestions.filter((s) => s.state === "open");
  }

  private post(route: string, body: Record<string, unknown>): Promise<Response> {
    const json = JSON.stringify({ root: this.file.root, path: this.file.path, ...body });
    // keepalive: the box gets the decision also when the owner closes the window right after the click.
    return fetch(`${API}/${route}`, {
      method: "POST",
      credentials: "same-origin",
      keepalive: json.length < KEEPALIVE_LIMIT,
      headers: { "Content-Type": "application/json" },
      body: json,
    });
  }

  // ---------- The records of the box ----------

  /** The list of the box. The first one comes when the file opens. */
  onSuggestions(list: BridgeSuggestion[]): void {
    const known = new Set(this.view.suggestions.map((s) => s.id));
    const isNew = this.loaded && list.some((s) => !known.has(s.id));
    const suggestions = list.map((s) => {
      const settled = this.settled.get(s.id);
      // The box is behind the file for a short time after each decision and each undo.
      return settled && (s.state === "open" || settled.state === "undone") ? { ...s, ...settled } : s;
    });
    this.set({ suggestions, ...(isNew ? { recent: new Set() } : {}) });
    if (!this.loaded) {
      this.loaded = true;
      void this.catchUp();
    } else if (this.caughtUp) {
      for (const s of this.open()) if (s.auto === this.file.panel && !this.view.problems.has(s.id)) this.decide(s, "approved");
    }
    void this.calculate();
  }

  /** After an open: finish the decisions that the file does not have yet, and read the ones made in the document. */
  private async catchUp(): Promise<void> {
    if (this.file.fileType === "docx" && this.open().length > 0) {
      const states = await this.bridge.call<BridgeState[]>("restore", { list: this.open() }).catch(() => []);
      for (const state of states) {
        const s = this.open().find((x) => x.id === state.id);
        if (s) await this.finish(s, state);
      }
    }
    this.caughtUp = true;
    for (const s of this.open()) if (s.decision) this.decide(s, s.decision, s.auto !== this.file.panel);
    await this.checkDocument();
  }

  private async finish(s: BridgeSuggestion, state: BridgeState): Promise<void> {
    const problems = new Map(this.view.problems);
    if (state.state === "open") {
      problems.set(s.id, state.note ?? "The change could not be finished. Try again.");
      this.set({ problems });
      return;
    }
    problems.delete(s.id);
    this.settled.set(s.id, state);
    this.set({
      problems,
      recent: new Set([...this.view.recent, s.id]),
      suggestions: this.view.suggestions.map((x) => (x.id === s.id ? { ...x, ...state } : x)),
    });
    this.save();
    void this.record(state);
  }

  /** The office editor tells when the document has a change that it did not send yet, and when it sent the last one. */
  onDocumentState(unsent: boolean): void {
    this.unsent = unsent;
    if (unsent) return;
    for (const done of this.sentWaiters) done();
    this.sentWaiters.clear();
  }

  /**
   * Gives the final state to the box after the office editor sent the change. When the window
   * closes before that, the record still has the decision as open, and the next open applies it.
   */
  private async record(state: BridgeState): Promise<void> {
    await new Promise((resolve) => window.setTimeout(resolve, CHANGE_SEEN_MS));
    if (this.unsent) {
      const sent = await new Promise<boolean>((resolve) => {
        this.sentWaiters.add(() => resolve(true));
        window.setTimeout(() => resolve(false), SEND_TIMEOUT_MS);
      });
      if (!sent) return;
    }
    this.records = this.records.then(() => this.post("suggestions/finish", { ...state }).catch(() => undefined));
  }

  // ---------- Decisions of the owner ----------

  /** `again`: the box has this decision already, from a window that closed before the answer. */
  decide(s: BridgeSuggestion, decision: "approved" | "denied", again = false): void {
    if (this.view.working.has(s.id)) return;
    this.set({ working: new Set([...this.view.working, s.id]) });
    const stored = this.post("suggestions/decide", { id: s.id, decision }).catch(() => undefined);
    this.queue = this.queue.then(async () => {
      try {
        await stored;
        const now = this.view.suggestions.find((x) => x.id === s.id);
        if (now?.state === "open") await this.finish(s, await this.bridge.call<BridgeState>("decide", { s: now, decision, again }));
      } catch (err) {
        // The card tells the owner to try again. The reason is only for the developer.
        console.error("[office-panel] decision failed:", err);
        await this.finish(s, { id: s.id, state: "open" });
      } finally {
        const working = new Set(this.view.working);
        working.delete(s.id);
        this.set({ working });
      }
      void this.calculate(true);
      void this.readSelection();
    });
  }

  decideAll(decision: "approved" | "denied"): void {
    for (const s of this.open()) this.decide(s, decision);
  }

  /** Puts the old version back, unless the owner or a later change touched the same place. */
  undo(s: BridgeSuggestion): void {
    if (this.view.working.has(s.id)) return;
    this.set({ working: new Set([...this.view.working, s.id]) });
    this.queue = this.queue.then(async () => {
      let state: BridgeState = { id: s.id, state: "approved", note: "The change could not be undone. Try again." };
      try {
        state = await this.bridge.call<BridgeState>("undo", { s });
      } catch (err) {
        console.error("[office-panel] undo failed:", err);
      }
      const problems = new Map(this.view.problems);
      const working = new Set(this.view.working);
      working.delete(s.id);
      if (state.state === "undone") {
        problems.delete(s.id);
        await this.finish(s, { id: s.id, state: "undone", undo: undefined });
      } else problems.set(s.id, state.note ?? "");
      this.set({ problems, working });
      void this.calculate(true);
    });
  }

  // ---------- The setting "Changes in Office" ----------

  onSetting(setting: ChangeSetting): void {
    this.set({ setting });
  }

  /** The owner chose in a menu of the panel. The Safety app and the windows of other files follow. */
  async chooseSetting(setting: ChangeSetting): Promise<void> {
    const before = this.view.setting;
    this.set({ setting });
    const res = await this.post("setting", { changes: setting }).catch(() => null);
    if (!res?.ok) this.set({ setting: before });
  }

  show(s: BridgeSuggestion): void {
    void this.bridge.call("show", { s }).catch(() => undefined);
  }

  private save(): void {
    window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(async () => {
      const taken = await this.bridge.call<boolean>("save").catch(() => true);
      // The editor was busy, so the last decision is not in a save yet.
      if (!taken) this.save();
    }, SAVE_AFTER_MS);
  }

  /** Word: the owner can also accept or reject a tracked change with the buttons of the editor. */
  private async checkDocument(): Promise<void> {
    if (this.file.fileType !== "docx" || !this.caughtUp || document.hidden) return;
    const list = this.open().filter((s) => !s.decision && !this.view.working.has(s.id));
    if (list.length === 0) return;
    const states = await this.bridge.call<BridgeState[]>("status", { list }).catch(() => []);
    for (const state of states) {
      const s = this.open().find((x) => x.id === state.id);
      if (state.state === "open" || !s || this.view.working.has(s.id)) continue;
      // The box keeps the decision at once, so it also counts when the owner closes the window now.
      if (state.state === "approved" || state.state === "denied") void this.post("suggestions/decide", { id: s.id, decision: state.state }).catch(() => undefined);
      await this.bridge.call("clean", { s, state: state.state }).catch(() => undefined);
      await this.finish(s, state);
    }
  }

  // ---------- Formula results ----------

  private async calculate(again = false): Promise<void> {
    if (this.file.fileType !== "xlsx") return;
    if (again) this.asked.clear();
    const list = this.open().filter((s) => !this.asked.has(s.id) && s.target.cells?.some((c) => c.new.startsWith("=")));
    if (list.length === 0) return;
    for (const s of list) this.asked.add(s.id);
    try {
      const copyUrl = await this.downloadCopy();
      const changes = list.map((s) => ({ id: s.id, sheet: s.target.sheet, cells: s.target.cells!.map(({ at, old, new: next }) => ({ at, old, new: next })) }));
      const res = await this.post("formula-results", { copyUrl, changes });
      if (!res.ok) return;
      const { results } = (await res.json()) as { results: Record<string, string[]> };
      this.set({ results: new Map([...this.view.results, ...Object.entries(results)]) });
    } catch {
      // The card shows the formulas without a result.
    }
  }

  // ---------- The companion ----------

  async readSelection(): Promise<void> {
    const selection = await this.bridge.call<OfficeSelection | null>("selection").catch(() => null);
    if (JSON.stringify(selection) !== JSON.stringify(this.view.selection)) this.set({ selection });
  }

  /** The state that goes to the companion with each message. */
  getGuiSnapshot(): Record<string, unknown> {
    const { selection } = this.view;
    this.turnSelection = selection;
    return {
      activeView: "office file",
      panel: this.file.panel,
      file: this.file.filename,
      path: this.file.path,
      fileType: this.file.fileType,
      changes: this.view.setting,
      openSuggestions: this.open().length,
      selection: selection && {
        label: selection.label,
        places: selection.places,
        cells: selection.range && `${selection.sheet}!${selection.range}`,
        text: selection.text.slice(0, SELECTION_LIMIT),
        ...(selection.text.length > SELECTION_LIMIT ? { cut: "The text is longer. Read it with office_read." } : {}),
      },
    };
  }

  /** Answers one call of office_read or office_suggest. */
  async onAsk({ n, op, args }: { n: string; op: string; args: Record<string, unknown> }): Promise<void> {
    let result: unknown;
    let error: string | undefined;
    try {
      const author = this.file.companionName;
      if (op === "copy") result = { url: await this.downloadCopy() };
      else if (op === "read") {
        const read = await this.bridge.call<Record<string, unknown>>("read", { ...args, author });
        const open = this.open().map((s) => ({ place: s.place || undefined, old: s.old || undefined, new: s.new || undefined, format: s.format?.new }));
        result = { ...read, open_suggestions: open.length ? open : undefined };
      } else if (op === "suggest") {
        await this.checkDocument();
        const changes = args.changes as Array<{ id: string }>;
        const selection = args.selectionOnly === true ? this.turnSelection : null;
        if (args.selectionOnly === true && !selection) {
          result = { results: changes.map((c) => ({ id: c.id, ok: false, error: "the owner has nothing selected" })) };
        } else result = await this.bridge.call("suggest", { changes, selection, author, open: this.open() });
      } else throw new Error("unknown operation");
    } catch (err) {
      error = (err as Error).message;
    }
    await this.post("answer", { panel: this.file.panel, n, result, error }).catch(() => undefined);
  }
}
