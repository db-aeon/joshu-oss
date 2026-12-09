/**
 * The browser session object of a browser handoff (change worker-browsers, decision 8).
 *
 * A browser handoff of the shared browser uses the one browser session object of the Joshu
 * server. A browser handoff of a worker browser gets its own browser session object, which the
 * server opens for the handoff and closes at its end. The form controls of the handoff page
 * then act on the browser of the worker, and the page of the shared browser does not change.
 */
import { handoffBrowser, type BrowserHandoffRecord } from "./store.js";

/** The part of the browser session object that the lifecycle needs. */
export type HandoffBrowserSession = {
  useCdpUrl(cdpUrl: string): void;
  disconnect(): void;
};

export type HandoffBrowserSessionOptions<S extends HandoffBrowserSession> = {
  /** The browser session object of the shared browser. */
  shared: S;
  /** Browser Use address of a running worker browser, or "" when the worker browser does not run. */
  workerCdpUrl: (browser: string) => string;
  /** Opens a browser session object on the address of a worker browser. */
  open: (cdpUrl: string, browser: string) => S;
};

export class HandoffBrowserSessions<S extends HandoffBrowserSession> {
  private readonly open = new Map<string, { session: S; cdpUrl: string }>();

  constructor(private readonly opts: HandoffBrowserSessionOptions<S>) {}

  /**
   * A browser session object for the browser of a caller, before the handoff record exists.
   * `browser` is the name of a worker browser, and "" is the shared browser. Returns null when
   * the worker browser does not run.
   */
  openFor(browser: string): S | null {
    if (!browser) return this.opts.shared;
    const cdpUrl = this.opts.workerCdpUrl(browser);
    if (!cdpUrl) return null;
    return this.opts.open(cdpUrl, browser);
  }

  /** Keeps the session object of `openFor` for the handoff that the caller made with it. */
  bind(record: BrowserHandoffRecord, session: S): void {
    const browser = handoffBrowser(record);
    if (!browser || session === this.opts.shared) return;
    this.open.set(record.id, { session, cdpUrl: this.opts.workerCdpUrl(browser) });
  }

  /** Closes a session object of `openFor` that no handoff uses. */
  discard(session: S): void {
    if (session !== this.opts.shared) session.disconnect();
  }

  /**
   * The browser session object of a handoff. Returns null when the worker browser of the handoff
   * does not run any more.
   */
  sessionFor(record: BrowserHandoffRecord): S | null {
    const browser = handoffBrowser(record);
    if (!browser) return this.opts.shared;
    const cdpUrl = this.opts.workerCdpUrl(browser);
    if (!cdpUrl) {
      this.release(record.id);
      return null;
    }
    const entry = this.open.get(record.id);
    if (!entry) {
      const session = this.opts.open(cdpUrl, browser);
      this.open.set(record.id, { session, cdpUrl });
      return session;
    }
    // A new browser is behind the name: attach the session object to it.
    if (entry.cdpUrl !== cdpUrl) {
      entry.session.useCdpUrl(cdpUrl);
      entry.cdpUrl = cdpUrl;
    }
    return entry.session;
  }

  /** Closes the session object of a handoff that ended. */
  release(handoffId: string): void {
    const entry = this.open.get(handoffId);
    if (!entry) return;
    this.open.delete(handoffId);
    entry.session.disconnect();
  }

  /** Closes the session object of each handoff that is not pending any more. */
  prune(isPending: (handoffId: string) => boolean): void {
    for (const id of [...this.open.keys()]) {
      if (!isPending(id)) this.release(id);
    }
  }

  /** Number of open session objects of worker browsers. */
  get size(): number {
    return this.open.size;
  }
}
