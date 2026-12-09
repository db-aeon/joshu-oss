/**
 * Browser Use live view. The frame URL comes from a gated Joshu route.
 * Without `browserChrome`, the iframe matches the cloud screen (1024×768, 4:3)
 * and is centered in the pane, and the server sets ui=false (page only).
 * With `browserChrome` (jWeb), the server sets ui=true: Browser Use shows its
 * tab strip and address bar and fits the page itself, so the iframe fills the pane.
 *
 * With `reconnectWaitMs` (jWeb), a failed poll is tried again after `reconnectWaitMs(n)`
 * milliseconds and not after the full poll time, and the frame loads again after the computer
 * slept or the network came back. The browser handoff page does not pass the option.
 * The returned function stops the polls. Its `refresh()` polls at once.
 *
 * jWeb can show a worker browser (change worker-browsers): `setPath(path)` of the returned
 * function loads the live view of another frame route, and `onNotFound` runs when the route
 * answers 404, which means that the worker browser stopped.
 */
export function mountCloudLiveFrame(screenEl, framePath, opts = {}) {
  const ratio = (opts.width || 1024) / (opts.height || 768);
  const pollMs = opts.pollMs || 8000;
  const visibilityAware = opts.visibilityAware !== false && !opts.interactive;
  screenEl.style.display = "flex";
  screenEl.style.alignItems = "center";
  screenEl.style.justifyContent = "center";
  screenEl.style.background = "#111";
  const frame = document.createElement("iframe");
  frame.title = "Shared browser";
  frame.setAttribute("allow", "autoplay");
  frame.style.cssText = "border:0;background:#111;flex:0 0 auto;";
  const fit = () => {
    if (opts.browserChrome) {
      frame.style.width = "100%";
      frame.style.height = "100%";
      return;
    }
    const box = screenEl.getBoundingClientRect();
    if (box.width < 40 || box.height < 40) return;
    let height = box.height;
    let width = height * ratio;
    if (width > box.width) {
      width = box.width;
      height = width / ratio;
    }
    frame.style.width = `${Math.round(width)}px`;
    frame.style.height = `${Math.round(height)}px`;
  };
  fit();
  const fitObserver = new ResizeObserver(fit);
  fitObserver.observe(screenEl);
  screenEl.replaceChildren(frame);
  let mountedBrowserId = "";
  let hasFrame = false;
  const autoReconnect = typeof opts.reconnectWaitMs === "function";
  /** A gap between two polls that is longer than this means that the computer slept. */
  const sleepGapMs = Math.max(90_000, pollMs * 3);
  let failures = 0;
  let retryTimer = 0;
  let lastTickAt = Date.now();
  let reloadFrame = false;

  let path = framePath;
  /** Changes with each setPath, so an answer for the earlier path is dropped. */
  let pathVersion = 0;

  const pollUrl = () => {
    // Resolve like fetch() would (document base, e.g. /joshu/) — resolving
    // against the origin dropped the /joshu/ prefix and 404'd every handoff poll.
    const url = new URL(path, document.baseURI);
    if (opts.browserChrome) url.searchParams.set("chrome", "1");
    if (visibilityAware && document.visibilityState === "visible") {
      url.searchParams.set("viewer", "active");
    } else if (opts.interactive) {
      url.searchParams.set("viewer", "active");
    }
    return `${url.pathname}${url.search}`;
  };

  const tick = async () => {
    if (visibilityAware && document.visibilityState !== "visible") return;
    if (autoReconnect) {
      const now = Date.now();
      if (hasFrame && now - lastTickAt > sleepGapMs) reloadFrame = true;
      lastTickAt = now;
    }
    const version = pathVersion;
    let res = null;
    try {
      res = await fetch(pollUrl(), { cache: "no-store", credentials: "same-origin" });
    } catch (err) {
      if (!autoReconnect) throw err;
    }
    if (version !== pathVersion) return;
    if (res && res.status === 404 && opts.onNotFound) {
      opts.onNotFound();
      return;
    }
    if (!res || !res.ok) {
      if (opts.onStatus) {
        opts.onStatus(hasFrame ? "reconnecting…" : "browser unavailable");
      }
      if (autoReconnect) {
        window.clearTimeout(retryTimer);
        retryTimer = window.setTimeout(() => void tick(), Math.min(opts.reconnectWaitMs(failures), pollMs));
        failures += 1;
      }
      return;
    }
    failures = 0;
    const data = await res.json();
    if (version !== pathVersion) return;
    if (data.warming && !data.url) {
      if (opts.onStatus) opts.onStatus(hasFrame ? "connected" : "connecting…");
      return;
    }
    const browserId = typeof data.browserId === "string" ? data.browserId : "";
    const nextUrl = typeof data.url === "string" ? data.url : "";
    // Reload only when Browser Use starts a new session — not on every poll or liveUrl tweak.
    const needsLoad = nextUrl && (!hasFrame || reloadFrame || (browserId && browserId !== mountedBrowserId));
    if (needsLoad) {
      reloadFrame = false;
      mountedBrowserId = browserId || mountedBrowserId;
      frame.src = nextUrl;
      hasFrame = true;
      if (opts.onStatus) opts.onStatus(`connected ${opts.width || 1024}×${opts.height || 768}`);
    } else if (hasFrame && opts.onStatus) {
      opts.onStatus(`connected ${opts.width || 1024}×${opts.height || 768}`);
    }
    // Handoff stays interactive. jWeb locks the picture while the agent is driving.
    const locked = opts.interactive ? false : data.agentDriving === true;
    frame.inert = locked;
    frame.style.pointerEvents = locked ? "none" : "auto";
    frame.tabIndex = locked ? -1 : 0;
    // jWeb shows why the page takes no clicks.
    if (locked && hasFrame && opts.onStatus) opts.onStatus("view only — the agent is working");
  };
  void tick();
  const timer = window.setInterval(() => {
    void tick();
  }, pollMs);
  if (visibilityAware) {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") void tick();
    });
  }
  const onOnline = () => {
    reloadFrame = hasFrame;
    void tick();
  };
  if (autoReconnect) window.addEventListener("online", onOnline);
  const unmount = () => {
    window.clearInterval(timer);
    window.clearTimeout(retryTimer);
    window.removeEventListener("online", onOnline);
    fitObserver.disconnect();
  };
  unmount.refresh = () => void tick();
  unmount.setPath = (nextPath) => {
    if (nextPath === path) return;
    path = nextPath;
    pathVersion += 1;
    // The picture of the earlier browser must not stay while the next one loads.
    hasFrame = false;
    mountedBrowserId = "";
    reloadFrame = false;
    failures = 0;
    window.clearTimeout(retryTimer);
    frame.src = "about:blank";
    void tick();
  };
  return unmount;
}
