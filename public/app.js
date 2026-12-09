import { connectScreencast } from "./screencast-client.js?v=ui-browser-26";
import { mountCloudLiveFrame } from "./cloud-live-frame.js?v=ui-browser-26";
import { createClipboardControls } from "./jweb-clipboard.js?v=ui-browser-26";
import { createReconnector, reconnectWaitMs } from "./jweb-reconnect.js?v=ui-browser-26";
import { createBrowserList } from "./jweb-browser-list.js?v=ui-browser-26";
import { createLoginsPanel, LOGINS_ELEMENT_IDS } from "./jweb-logins.js?v=ui-browser-26";
import { attachJChatBubble } from "./jchat-bubble.js";

const $ = (sel) => document.querySelector(sel);

function layoutLetterboxedScreen(hostEl, screenEl, { width: fbW, height: fbH } = {}) {
  if (!hostEl || !screenEl || !(fbW > 0 && fbH > 0)) return null;
  const rect = hostEl.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2) return null;
  const aspect = fbW / fbH;
  let w = rect.width;
  let h = rect.height;
  if (w / h > aspect) w = h * aspect;
  else h = w / aspect;
  w = Math.max(1, Math.floor(w));
  h = Math.max(1, Math.floor(h));
  const px = `${w}px`;
  const py = `${h}px`;
  screenEl.style.flex = `0 0 ${px}`;
  screenEl.style.width = px;
  screenEl.style.height = py;
  screenEl.style.maxWidth = px;
  screenEl.style.maxHeight = py;
  return { width: w, height: h, aspect: w / h };
}

const BROWSER_SCREEN = { width: 1024, height: 768 };

/** The status of the shared browser: the short label of the header and the line of the Settings dialog. */
const BROWSER_STATUS = {
  live: { label: "Live", line: "The shared browser is connected.", cls: "ok" },
  starting: { label: "Starting", line: "The shared browser is starting.", cls: "warn" },
  reconnecting: {
    label: "Reconnecting",
    line: "The connection to the shared browser dropped. jWeb is connecting again.",
    cls: "warn",
  },
  viewOnly: {
    label: "View only",
    line: "The companion is working in the shared browser, so the page takes no clicks for now.",
    cls: "ok",
  },
  unavailable: {
    label: "Not available",
    line: "The shared browser is not available. jWeb keeps trying. If nothing changes, restart the browser.",
    cls: "failed",
  },
};

/**
 * The status of a worker browser in the live view (change worker-browsers). The owner looks at
 * the browser of one piece of work. The page takes clicks only while a browser handoff of that
 * browser waits for the owner.
 */
const WORKER_BROWSER_STATUS = {
  live: {
    label: "Live",
    line: "Your companion waits for you in this browser. The page takes your clicks.",
    cls: "ok",
  },
  starting: { label: "Starting", line: "The browser of this work is loading.", cls: "warn" },
  reconnecting: {
    label: "Reconnecting",
    line: "The connection to this browser dropped. jWeb is connecting again.",
    cls: "warn",
  },
  viewOnly: {
    label: "View only",
    line: "Your companion is working in this browser, so the page takes no clicks.",
    cls: "ok",
  },
  unavailable: {
    label: "Not available",
    line: "This browser is not available. jWeb keeps trying. Pick the shared browser to go back.",
    cls: "failed",
  },
};

const els = {
  browserFrame: $("#browser-frame"),
  browserScreen: $("#browser-screen"),
  browserNote: $("#browser-note"),
  browserWait: $("#browser-wait"),
  browserStatus: $("#browser-status"),
  browserIndicator: $("#browser-indicator"),
  browserStatusLabel: $("#browser-status-label"),
  browserStatusLine: $("#browser-status-line"),
  browserList: $("#browser-list"),
  browserReturn: $("#browser-return"),
  browserRows: $("#browser-rows"),
  clipboardPaste: $("#clipboard-paste"),
  clipboardCopy: $("#clipboard-copy"),
  clipboardBox: $("#clipboard-box"),
  clipboardBoxInput: $("#clipboard-box-input"),
  clipboardBoxLabel: $("#clipboard-box-label"),
  clipboardBoxClose: $("#clipboard-box-close"),
  restartAsk: $("#restart-ask"),
  restartBrowser: $("#restart-browser"),
  restartConfirm: $("#restart-confirm"),
  restartConfirmYes: $("#restart-confirm-yes"),
  restartConfirmNo: $("#restart-confirm-no"),
  urlForm: $("#url-form"),
  urlBar: $("#url-bar"),
  settingsModal: $("#settings-modal"),
  openSettings: $("#open-settings"),
  closeSettings: $("#close-settings"),
  loginsModal: $("#logins-modal"),
  openLogins: $("#open-logins"),
  closeLogins: $("#close-logins"),
};

/** After this many failed tries in a row, the status says "Not available". jWeb keeps trying. */
const UNAVAILABLE_AFTER_TRIES = 5;

const state = {
  screencast: null,
  screencastDrops: 0,
  screencastPath: "",
  cloudFrame: null,
  /** Name of the worker browser in the live view. "" is the shared browser. */
  workerBrowser: "",
  urlBarEditing: false,
  urlBarDirty: false,
};

function setBrowserStatus(kind) {
  const table = state.workerBrowser ? WORKER_BROWSER_STATUS : BROWSER_STATUS;
  const status = table[kind] || table.starting;
  // The Settings dialog is about the shared browser, so its line keeps the status of that browser.
  if (!state.workerBrowser) els.browserStatusLine.textContent = status.line;
  els.browserIndicator.className = `browser-indicator ${status.cls}`;
  els.browserStatusLabel.textContent = status.label;
  els.browserStatus.title = status.line;
  els.browserStatus.setAttribute("aria-label", status.line);
  // A pane with no usable picture says what it waits for.
  els.browserWait.hidden = !(kind === "starting" || kind === "unavailable");
  els.browserWait.textContent = status.line;
}

/** Maps the status text of a live view client to a status of the shared browser. */
function statusKind(text) {
  const t = String(text || "").toLowerCase();
  if (t.startsWith("connected")) return "live";
  if (t.startsWith("view only")) return "viewOnly";
  if (t.includes("reconnect") || t.includes("disconnected")) return "reconnecting";
  if (t.includes("unavailable")) return "unavailable";
  return "starting";
}

let noteTimer = 0;
/** Shows one short line over the live view for a few seconds. */
function showNote(text, showMs = 4000) {
  window.clearTimeout(noteTimer);
  els.browserNote.textContent = text;
  els.browserNote.hidden = false;
  noteTimer = window.setTimeout(() => {
    els.browserNote.hidden = true;
  }, showMs);
}

function setUrlBar(url, { force = false } = {}) {
  if (!els.urlBar) return;
  if (!force && (state.urlBarEditing || state.urlBarDirty)) return;
  els.urlBar.value = url || "";
}

function showRestartConfirm(show) {
  els.restartConfirm.hidden = !show;
  els.restartAsk.hidden = show;
}

function openSettingsModal() {
  showRestartConfirm(false);
  els.settingsModal.hidden = false;
  document.body.classList.add("modal-open");
  els.closeSettings?.focus();
}

function closeSettingsModal() {
  els.settingsModal.hidden = true;
  document.body.classList.remove("modal-open");
  els.openSettings?.focus();
}

function applyScreenAspect(width, height) {
  if (!(width > 0 && height > 0)) return;
  BROWSER_SCREEN.width = width;
  BROWSER_SCREEN.height = height;
  layoutBrowserScreen();
}

function layoutFillScreen(screenEl) {
  if (!screenEl) return;
  screenEl.style.flex = "1 1 auto";
  screenEl.style.width = "100%";
  screenEl.style.height = "100%";
  screenEl.style.maxWidth = "100%";
  screenEl.style.maxHeight = "100%";
}

function layoutBrowserScreen() {
  if (state.screencast || state.cloudFrame) {
    layoutFillScreen(els.browserScreen);
    return null;
  }
  return layoutLetterboxedScreen(els.browserFrame, els.browserScreen, BROWSER_SCREEN);
}

async function postJson(path, body) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
    cache: "no-store",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

const clipboardControls = createClipboardControls({
  pasteBtn: els.clipboardPaste,
  copyBtn: els.clipboardCopy,
  box: els.clipboardBox,
  boxInput: els.clipboardBoxInput,
  boxLabel: els.clipboardBoxLabel,
  boxClose: els.clipboardBoxClose,
  clipboard: navigator.clipboard,
  ClipboardItemCtor: typeof ClipboardItem === "function" ? ClipboardItem : undefined,
  insertText: (text) => postJson("api/camofox/insert-text", { text }),
  readSelection: async () => {
    const data = await postJson("api/camofox/copy-selection", {});
    return typeof data.text === "string" ? data.text : "";
  },
  note: showNote,
});

/** Puts a browser in the live view. "" is the shared browser. */
function showBrowser(name) {
  state.workerBrowser = name;
  // Paste and Copy act on the shared browser, so they are off while a worker browser shows.
  els.clipboardPaste.disabled = Boolean(name);
  els.clipboardCopy.disabled = Boolean(name);
  els.browserScreen.setAttribute("aria-label", name ? "Browser of your companion" : "Shared browser");
  setBrowserStatus("starting");
  state.cloudFrame?.setPath?.(
    name ? `api/browser/live-frame?browser=${encodeURIComponent(name)}` : "api/browser/live-frame",
  );
}

const browserList = createBrowserList({
  listEl: els.browserList,
  rowsEl: els.browserRows,
  returnBtn: els.browserReturn,
  createElement: (tag) => document.createElement(tag),
  loadBrowsers: async () => {
    const res = await fetch("api/browser/workers", { cache: "no-store", credentials: "same-origin" });
    if (!res.ok) throw new Error(`workers ${res.status}`);
    const data = await res.json();
    return Array.isArray(data.browsers) ? data.browsers : [];
  },
  show: showBrowser,
  // The note tells why the live view changed, and it has two sentences, so it stays for 8 seconds.
  note: (text) => showNote(text, 8000),
});

// Local Chromium: connect the screencast again when its connection drops.
const reconnector = createReconnector({
  connect: () => {
    if (state.screencastPath) connectScreencastView(state.screencastPath, { force: true });
  },
  isVisible: () => document.visibilityState === "visible",
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") reconnector.visible();
});

/** True when the status of the server lists a page of the local browser. */
function browserHasPage(browser) {
  return (browser?.health?.activeTabs ?? 0) > 0;
}

function browserReady(browser) {
  const h = browser?.health;
  return Boolean(h?.browserConnected && h?.browserRunning);
}

let lastWarmAt = 0;
async function maybeWarmBrowser(data) {
  if (data?.liveView?.mode === "cloud") return false;
  if (browserHasPage(data?.camofox)) return false;
  const now = Date.now();
  if (!state.screencast) setBrowserStatus("starting");
  if (now - lastWarmAt < 15_000) return false;
  lastWarmAt = now;
  const res = await fetch("api/camofox/fit-viewport", { method: "POST", cache: "no-store" }).catch(() => undefined);
  return Boolean(res?.ok);
}

function connectScreencastView(websocketPath, { force = false } = {}) {
  if (!force && state.screencast && state.screencastPath === websocketPath) return;
  state.screencast?.close();
  state.screencastPath = websocketPath;
  layoutFillScreen(els.browserScreen);
  state.screencast = connectScreencast(els.browserScreen, websocketPath, {
    onStatus: (text) => {
      const kind = statusKind(text);
      setBrowserStatus(kind);
      if (kind === "live") {
        state.screencastDrops = 0;
        reconnector.connected();
      }
    },
    onDisconnect: () => {
      state.screencastDrops += 1;
      setBrowserStatus(state.screencastDrops > UNAVAILABLE_AFTER_TRIES ? "unavailable" : "reconnecting");
      reconnector.lost();
    },
    onPasteKeys: (text) => void clipboardControls.pasteText(text),
    onCopyKeys: () => void clipboardControls.copy(),
  });
}

function connectCloudView(viewport) {
  if (state.cloudFrame) return;
  reconnector.stop();
  state.screencast?.close();
  state.screencast = null;
  state.screencastPath = "";
  layoutFillScreen(els.browserScreen);
  // Browser Use shows its own tabs and address bar; hide the jWeb address bar.
  document.body.classList.add("live-browser-chrome");
  state.cloudFrame = mountCloudLiveFrame(els.browserScreen, "api/browser/live-frame", {
    width: viewport?.width,
    height: viewport?.height,
    browserChrome: true,
    reconnectWaitMs,
    onStatus: (text) => setBrowserStatus(statusKind(text)),
    // The worker browser in the live view stopped: go back to the shared browser.
    onNotFound: () => browserList.stopped(),
  });
  // Worker browsers exist on Browser Use Cloud only, so the list is read only here.
  const pollBrowserList = () => {
    if (document.visibilityState === "visible") void browserList.refresh();
  };
  pollBrowserList();
  window.setInterval(pollBrowserList, 5000);
  document.addEventListener("visibilitychange", pollBrowserList);
}

async function maybeConnectLiveView(data) {
  if (data?.liveView?.mode === "cloud") {
    connectCloudView(data.browserViewport);
    return;
  }
  if (data?.liveView?.mode === "screencast" && data.liveView.websocketPath) {
    if (!browserReady(data.camofox)) {
      if (!state.screencast) setBrowserStatus("starting");
      return;
    }
    connectScreencastView(data.liveView.websocketPath);
  }
}

if (els.browserFrame) {
  new ResizeObserver(() => layoutBrowserScreen()).observe(els.browserFrame);
}
if (els.browserScreen) {
  new ResizeObserver(() => layoutBrowserScreen()).observe(els.browserScreen);
}

async function navigateFromUrlBar(raw) {
  const url = raw.trim();
  if (!url) return;
  els.urlBar?.classList.add("navigating");
  try {
    const data = await postJson("api/camofox/navigate", { url });
    state.urlBarDirty = false;
    setUrlBar(data.currentUrl || url, { force: true });
  } catch (err) {
    console.warn("[jweb] navigate failed:", err.message);
    showNote("The page did not load. Check the address, then press Enter again.");
  } finally {
    els.urlBar?.classList.remove("navigating");
  }
}

async function refreshStatus() {
  try {
    const res = await fetch("api/status", { cache: "no-store" });
    if (!res.ok) throw new Error(`status ${res.status}`);
    const data = await res.json();
    if (data.browserViewport) applyScreenAspect(data.browserViewport.width, data.browserViewport.height);
    if (data.lastBrowserUrl) setUrlBar(data.lastBrowserUrl);
    const warmed = await maybeWarmBrowser(data);
    const statusForLiveView = warmed
      ? await fetch("api/status", { cache: "no-store" }).then((r) => (r.ok ? r.json() : data)).catch(() => data)
      : data;
    await maybeConnectLiveView(statusForLiveView);
  } catch (err) {
    console.warn("[jweb] status failed:", err.message);
    if (!state.screencast && !state.cloudFrame) setBrowserStatus("unavailable");
  }
}

async function restartBrowser() {
  closeSettingsModal();
  els.restartBrowser.disabled = true;
  setBrowserStatus("starting");
  try {
    const data = await postJson("api/camofox/restart");
    if (!data.cloud) {
      // Local browser: Hermes holds a connection to the old browser, so the Hermes gateway starts again.
      await postJson("api/hermes/reset", { purgeTabs: false }).catch((err) => {
        console.warn("[jweb] Hermes reset failed:", err.message);
      });
      // The local live view connects again when the new browser answers.
      reconnector.stop();
      state.screencast?.close();
      state.screencast = null;
      state.screencastPath = "";
    }
    // Browser Use Cloud: the next poll sees the new browser and loads its live view.
    state.cloudFrame?.refresh?.();
    window.setTimeout(refreshStatus, 1500);
  } catch (err) {
    console.warn("[jweb] browser restart failed:", err.message);
    showNote("The browser did not restart. Wait a minute, then try again.");
  } finally {
    els.restartBrowser.disabled = false;
  }
}

els.urlForm?.addEventListener("submit", (ev) => {
  ev.preventDefault();
  void navigateFromUrlBar(els.urlBar?.value || "");
});

els.urlBar?.addEventListener("focus", () => {
  state.urlBarEditing = true;
});

els.urlBar?.addEventListener("blur", () => {
  state.urlBarEditing = false;
});

els.urlBar?.addEventListener("input", () => {
  state.urlBarDirty = true;
});

els.restartBrowser.addEventListener("click", () => {
  showRestartConfirm(true);
  els.restartConfirmYes.focus();
});
els.restartConfirmNo.addEventListener("click", () => showRestartConfirm(false));
els.restartConfirmYes.addEventListener("click", () => void restartBrowser());

// The logins screen (change saved-logins): the saved logins of the owner, with no password.
/** One call of the logins routes. An error has the error code of the box as its message. */
async function loginsCall(path, init = {}) {
  const res = await fetch(path, { cache: "no-store", ...init });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}
const jsonPost = (body) => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});
const loginsPanel = createLoginsPanel({
  els: Object.fromEntries(Object.entries(LOGINS_ELEMENT_IDS).map(([name, id]) => [name, document.getElementById(id)])),
  createElement: (tag) => document.createElement(tag),
  api: {
    list: async () => (await loginsCall("api/logins")).logins ?? [],
    add: (login) => loginsCall("api/logins", jsonPost(login)),
    remove: (id) => loginsCall(`api/logins/${encodeURIComponent(id)}`, { method: "DELETE" }),
    // The file goes to the box as text. The box reads it in memory and keeps no file.
    upload: (file) =>
      loginsCall("api/logins/import/upload", { method: "POST", headers: { "Content-Type": "text/csv" }, body: file }),
    importRows: (token, indexes) => loginsCall("api/logins/import", jsonPost({ token, indexes })),
    cancelImport: (token) => loginsCall("api/logins/import/cancel", jsonPost({ token })),
  },
});

function openLoginsModal() {
  els.loginsModal.hidden = false;
  document.body.classList.add("modal-open");
  els.closeLogins?.focus();
  void loginsPanel.open();
}

function closeLoginsModal() {
  loginsPanel.close();
  els.loginsModal.hidden = true;
  document.body.classList.remove("modal-open");
  els.openLogins?.focus();
}

els.openLogins?.addEventListener("click", openLoginsModal);
els.closeLogins?.addEventListener("click", closeLoginsModal);
els.loginsModal?.querySelectorAll("[data-close-logins]").forEach((node) => {
  node.addEventListener("click", closeLoginsModal);
});
els.openSettings?.addEventListener("click", openSettingsModal);
els.closeSettings?.addEventListener("click", closeSettingsModal);
els.settingsModal?.querySelectorAll("[data-close-settings]").forEach((node) => {
  node.addEventListener("click", closeSettingsModal);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && els.settingsModal && !els.settingsModal.hidden) closeSettingsModal();
  if (e.key === "Escape" && els.loginsModal && !els.loginsModal.hidden) closeLoginsModal();
});

setBrowserStatus("starting");
applyScreenAspect(BROWSER_SCREEN.width, BROWSER_SCREEN.height);
layoutBrowserScreen();
attachJChatBubble({ position: "right" });
refreshStatus();
setInterval(refreshStatus, 8000);
