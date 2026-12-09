#!/usr/bin/env node
/**
 * Page test of the jWeb controls (change jweb-controls-cleanup). It runs offline with no browser:
 * the page modules take their elements, the clipboard, and the timers as arguments or from a few
 * fake globals, and the page files are checked as text.
 *
 *   npm run test:jweb-controls
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => readFileSync(path.join(root, file), "utf8");
const settle = () => new Promise((resolve) => setImmediate(resolve));

// --- Fake page: enough of the DOM for the page modules ---
class FakeElement extends EventTarget {
  constructor(tag = "div") {
    super();
    this.tagName = tag.toUpperCase();
    this.style = {};
    this.hidden = false;
    this.value = "";
    this.textContent = "";
    this.readOnly = false;
    this.children = [];
    this.attributes = {};
    this.selected = false;
  }
  focus() {
    fakeDocument.activeElement = this;
  }
  select() {
    this.selected = true;
  }
  setAttribute(name, value) {
    this.attributes[name] = value;
  }
  replaceChildren(...nodes) {
    this.children = nodes;
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, width: 800, height: 600 };
  }
  getContext() {
    return null;
  }
  click() {
    this.dispatchEvent(new Event("click"));
  }
}

const fakeDocument = Object.assign(new EventTarget(), {
  activeElement: null,
  baseURI: "http://box.test/joshu/",
  visibilityState: "visible",
  createElement: (tag) => new FakeElement(tag),
});

/** Timers that the test fires by hand. */
function fakeTimers() {
  const timers = new Map();
  let next = 1;
  return {
    set: (fn, ms) => {
      timers.set(next, { fn, ms });
      return next++;
    },
    clear: (id) => timers.delete(id),
    waits: () => [...timers.values()].map((t) => t.ms),
    count: () => timers.size,
    /** Fires the timer with the shortest wait. */
    fire: () => {
      const [id, timer] = [...timers.entries()].sort((a, b) => a[1].ms - b[1].ms)[0];
      timers.delete(id);
      timer.fn();
    },
  };
}

const windowTimers = fakeTimers();
const fakeWindow = Object.assign(new EventTarget(), {
  location: { protocol: "https:", host: "box.test" },
  setTimeout: windowTimers.set,
  clearTimeout: windowTimers.clear,
  setInterval: () => 0,
  clearInterval: () => {},
});

class FakeWebSocket {
  static OPEN = 1;
  static last = null;
  constructor(url) {
    this.url = url;
    this.readyState = FakeWebSocket.OPEN;
    this.sent = [];
    FakeWebSocket.last = this;
  }
  send(text) {
    this.sent.push(JSON.parse(text));
  }
  close() {
    this.readyState = 3;
  }
}

globalThis.document = fakeDocument;
globalThis.window = fakeWindow;
globalThis.WebSocket = FakeWebSocket;
globalThis.ResizeObserver = class {
  observe() {}
  disconnect() {}
};

const { createClipboardControls, CLIPBOARD_NOTES } = await import("../public/jweb-clipboard.js");
const { createReconnector, reconnectWaitMs } = await import("../public/jweb-reconnect.js");
const { connectScreencast } = await import("../public/screencast-client.js");
const { mountCloudLiveFrame } = await import("../public/cloud-live-frame.js");

function clipboardPage(overrides = {}) {
  const page = {
    pasteBtn: new FakeElement("button"),
    copyBtn: new FakeElement("button"),
    box: Object.assign(new FakeElement(), { hidden: true }),
    boxInput: new FakeElement("input"),
    boxLabel: new FakeElement("label"),
    boxClose: new FakeElement("button"),
    inserted: [],
    notes: [],
    selection: "selected text",
    written: [],
  };
  page.controls = createClipboardControls({
    ...page,
    clipboard: {
      readText: async () => "text of the computer",
      writeText: async (text) => {
        page.written.push(text);
      },
    },
    insertText: async (text) => {
      page.inserted.push(text);
    },
    readSelection: async () => page.selection,
    note: (text) => page.notes.push(text),
    ...overrides,
  });
  return page;
}

// --- Scenario "Paste with the button" ---
{
  const page = clipboardPage();
  page.pasteBtn.click();
  await settle();
  assert.deepEqual(page.inserted, ["text of the computer"], "Paste sends the clipboard text to the page");
  assert.equal(page.box.hidden, true, "jWeb shows no clipboard text box while clipboard access works");
  assert.deepEqual(page.notes, []);
}

// An empty clipboard: a note, and nothing is sent.
{
  const page = clipboardPage({ clipboard: { readText: async () => "" } });
  await page.controls.paste();
  assert.deepEqual(page.inserted, []);
  assert.deepEqual(page.notes, [CLIPBOARD_NOTES.empty]);
}

// The server refuses the paste: a note in plain words.
{
  const page = clipboardPage({
    insertText: async () => {
      throw new Error("HTTP 502");
    },
  });
  const warn = console.warn;
  console.warn = () => {};
  await page.controls.paste();
  console.warn = warn;
  assert.deepEqual(page.notes, [CLIPBOARD_NOTES.pasteFailed]);
  assert.equal(page.box.hidden, true);
}

// --- Scenario "Copy with the button" ---
{
  const page = clipboardPage();
  page.copyBtn.click();
  await settle();
  assert.deepEqual(page.written, ["selected text"], "Copy writes the selection of the page to the clipboard");
  assert.deepEqual(page.notes, [CLIPBOARD_NOTES.copied]);
  assert.equal(page.box.hidden, true);
}

// Copy with a clipboard item (Safari keeps the write inside the click).
{
  const items = [];
  class FakeClipboardItem {
    constructor(data) {
      this.data = data;
    }
  }
  const page = clipboardPage({
    ClipboardItemCtor: FakeClipboardItem,
    clipboard: {
      write: async (list) => {
        for (const item of list) items.push(await (await item.data["text/plain"]).text());
      },
    },
  });
  assert.equal(await page.controls.copy(), true);
  assert.deepEqual(items, ["selected text"]);
}

// Nothing is selected: a note that tells what to do, and no write.
{
  const page = clipboardPage();
  page.selection = "";
  assert.equal(await page.controls.copy(), false);
  assert.deepEqual(page.written, []);
  assert.deepEqual(page.notes, [CLIPBOARD_NOTES.nothingSelected]);
}

// The browser refuses the write: the one-line box shows the text, selected, to copy with the keys.
{
  const page = clipboardPage({
    clipboard: {
      writeText: async () => {
        throw new Error("NotAllowedError");
      },
    },
  });
  assert.equal(await page.controls.copy(), false);
  assert.equal(page.box.hidden, false);
  assert.equal(page.controls.boxMode(), "copy");
  assert.equal(page.boxInput.value, "selected text");
  assert.equal(page.boxInput.readOnly, true);
  assert.equal(page.boxInput.selected, true);
  page.boxClose.click();
  assert.equal(page.box.hidden, true);
}

// --- Scenario "Clipboard access refused" ---
for (const clipboard of [
  {
    readText: async () => {
      throw new Error("NotAllowedError");
    },
  },
  undefined,
]) {
  const page = clipboardPage({ clipboard });
  page.pasteBtn.click();
  await settle();
  assert.equal(page.box.hidden, false, "a refused clipboard access shows the one-line box");
  assert.equal(page.boxLabel.textContent, "Paste here");
  assert.equal(page.boxInput.readOnly, false);
  assert.equal(fakeDocument.activeElement, page.boxInput, "the box has the focus, so the paste keys land there");
  assert.deepEqual(page.inserted, []);

  const paste = Object.assign(new Event("paste", { cancelable: true }), {
    clipboardData: { getData: (type) => (type === "text/plain" ? "pasted with the keys" : "") },
  });
  page.boxInput.dispatchEvent(paste);
  await settle();
  assert.equal(paste.defaultPrevented, true);
  assert.deepEqual(page.inserted, ["pasted with the keys"], "the text of the box goes to the page");
  assert.equal(page.box.hidden, true, "jWeb hides the box after the paste");
  assert.equal(page.boxInput.value, "");
}

// The owner types into the box and presses Enter; Escape hides the box and sends nothing.
{
  const page = clipboardPage({ clipboard: undefined });
  await page.controls.paste();
  page.boxInput.value = "typed text";
  page.boxInput.dispatchEvent(Object.assign(new Event("keydown", { cancelable: true }), { key: "Enter" }));
  await settle();
  assert.deepEqual(page.inserted, ["typed text"]);
  assert.equal(page.box.hidden, true);

  await page.controls.paste();
  page.boxInput.dispatchEvent(Object.assign(new Event("keydown", { cancelable: true }), { key: "Escape" }));
  assert.equal(page.box.hidden, true);
  assert.deepEqual(page.inserted, ["typed text"]);
}

// --- Scenario "Paste keys on local Chromium" ---
{
  const pasted = [];
  let copies = 0;
  let disconnects = 0;
  const statuses = [];
  const screen = new FakeElement();
  const view = connectScreencast(screen, "api/camofox/screencast", {
    onStatus: (text) => statuses.push(text),
    onPasteKeys: (text) => pasted.push(text),
    onCopyKeys: () => {
      copies += 1;
    },
    onDisconnect: () => {
      disconnects += 1;
    },
  });
  const [canvas] = screen.children;
  const ws = FakeWebSocket.last;
  assert.equal(ws.url, "wss://box.test/api/camofox/screencast");
  const key = (type, init) => Object.assign(new Event(type, { cancelable: true }), { altKey: false, ...init });
  const pasteEvent = () =>
    Object.assign(new Event("paste", { cancelable: true }), { clipboardData: { getData: () => "from the keys" } });

  // The live view does not have the focus: the paste keys belong to another field of jWeb.
  fakeDocument.activeElement = null;
  fakeDocument.dispatchEvent(pasteEvent());
  assert.deepEqual(pasted, []);

  // The live view has the focus: the paste keys are not sent as keys, and the text goes to the page.
  canvas.focus();
  canvas.dispatchEvent(key("keydown", { key: "v", code: "KeyV", metaKey: true }));
  canvas.dispatchEvent(key("keyup", { key: "v", code: "KeyV", metaKey: true }));
  assert.deepEqual(ws.sent, [], "the paste keys do not reach the page as key presses");
  const paste = pasteEvent();
  fakeDocument.dispatchEvent(paste);
  assert.equal(paste.defaultPrevented, true);
  assert.deepEqual(pasted, ["from the keys"]);

  canvas.dispatchEvent(key("keydown", { key: "c", code: "KeyC", ctrlKey: true }));
  assert.deepEqual(ws.sent, []);
  fakeDocument.dispatchEvent(new Event("copy", { cancelable: true }));
  assert.equal(copies, 1);

  // Each other key still goes to the page.
  canvas.dispatchEvent(key("keydown", { key: "a", code: "KeyA" }));
  assert.equal(ws.sent.length, 1);
  assert.equal(ws.sent[0].type, "key");

  // Scenario "Connection drops": the client tells jWeb, and jWeb connects again.
  ws.onclose();
  assert.deepEqual(statuses, ["disconnected"]);
  assert.equal(disconnects, 1);

  // After close(), the listeners are gone and a closed connection is not a drop.
  view.close();
  fakeDocument.dispatchEvent(pasteEvent());
  assert.deepEqual(pasted, ["from the keys"]);
  ws.onclose();
  assert.equal(disconnects, 1);

  // Scenario "Browser handoff page": without the handlers, the keys go to the page as before.
  const handoffScreen = new FakeElement();
  const handoffView = connectScreencast(handoffScreen, "/api/camofox/screencast", {});
  handoffScreen.children[0].dispatchEvent(key("keydown", { key: "v", code: "KeyV", metaKey: true }));
  assert.equal(FakeWebSocket.last.sent.length, 1, "the browser handoff page sends the paste keys as before");
  handoffView.close();
}

// --- Requirement "jWeb reconnects the live view without a button": the schedule ---
assert.deepEqual([0, 1, 2, 3, 4, 5, 50].map(reconnectWaitMs), [1000, 2000, 4000, 8000, 10000, 10000, 10000]);
{
  const timers = fakeTimers();
  let visible = true;
  let connects = 0;
  const reconnector = createReconnector({
    connect: () => {
      connects += 1;
    },
    isVisible: () => visible,
    setTimer: timers.set,
    clearTimer: timers.clear,
  });

  // Each failed try waits longer, up to 10 seconds, and jWeb keeps trying.
  const waits = [];
  for (let i = 0; i < 6; i += 1) {
    reconnector.lost();
    waits.push(...timers.waits());
    timers.fire();
  }
  assert.deepEqual(waits, [1000, 2000, 4000, 8000, 10000, 10000]);
  assert.equal(connects, 6);

  // Connected: the wait starts at 1 second the next time.
  reconnector.connected();
  assert.equal(reconnector.waiting(), false);
  reconnector.lost();
  assert.deepEqual(timers.waits(), [1000]);
  reconnector.lost();
  assert.equal(timers.count(), 1, "one timer at a time");
  reconnector.connected();
  assert.equal(timers.count(), 0);

  // A hidden pane does not try. The try starts when the pane becomes visible.
  visible = false;
  reconnector.lost();
  assert.equal(timers.count(), 0);
  visible = true;
  reconnector.visible();
  assert.equal(timers.count(), 1);
  reconnector.stop();
  assert.equal(timers.count(), 0);
  reconnector.visible();
  assert.equal(timers.count(), 0, "a stopped reconnector does not try");
}

// --- Browser Use Cloud: scenarios "Connection drops" and "Shared browser restarts" ---
{
  const statuses = [];
  let answer = { ok: true, json: async () => ({ url: "https://live.test/a", browserId: "a" }) };
  const polls = [];
  globalThis.fetch = async (url) => {
    polls.push(url);
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const screen = new FakeElement();
  const unmount = mountCloudLiveFrame(screen, "api/browser/live-frame", {
    browserChrome: true,
    reconnectWaitMs,
    onStatus: (text) => statuses.push(text),
  });
  await settle();
  const [frame] = screen.children;
  assert.equal(frame.src, "https://live.test/a");
  assert.equal(polls[0], "/joshu/api/browser/live-frame?chrome=1&viewer=active");
  assert.match(statuses.at(-1), /^connected/);

  // The connection drops: the status is "reconnecting", and the next tries come after 1 and 2 seconds.
  answer = new Error("network down");
  unmount.refresh();
  await settle();
  assert.equal(statuses.at(-1), "reconnecting…");
  assert.deepEqual(windowTimers.waits(), [1000]);
  windowTimers.fire();
  await settle();
  assert.deepEqual(windowTimers.waits(), [2000]);
  answer = { ok: false, json: async () => ({}) };
  windowTimers.fire();
  await settle();
  assert.deepEqual(windowTimers.waits(), [4000]);

  // The shared browser answers again: the live view is back, and the owner clicked nothing.
  answer = { ok: true, json: async () => ({ url: "https://live.test/a", browserId: "a" }) };
  windowTimers.fire();
  await settle();
  assert.match(statuses.at(-1), /^connected/);
  assert.equal(windowTimers.count(), 0);
  assert.equal(frame.src, "https://live.test/a");

  // The owner restarted the shared browser: the next poll loads the live view of the new browser.
  answer = { ok: true, json: async () => ({ url: "https://live.test/b", browserId: "b" }) };
  unmount.refresh();
  await settle();
  assert.equal(frame.src, "https://live.test/b");

  // The network came back: the frame loads again, also with the same browser.
  frame.src = "";
  fakeWindow.dispatchEvent(new Event("online"));
  await settle();
  assert.equal(frame.src, "https://live.test/b");

  // The companion works in the browser: the page takes no clicks, and jWeb says so.
  answer = { ok: true, json: async () => ({ url: "https://live.test/b", browserId: "b", agentDriving: true }) };
  unmount.refresh();
  await settle();
  assert.match(statuses.at(-1), /^view only/);
  assert.equal(frame.inert, true);
  unmount();

  // The browser handoff page passes no reconnect option: a failed poll sets no early try.
  answer = { ok: false, json: async () => ({}) };
  const handoff = mountCloudLiveFrame(new FakeElement(), "api/browser/live-frame", { interactive: true });
  await settle();
  assert.equal(windowTimers.count(), 0);
  handoff();
}

// --- The page files ---
const html = read("public/index.html");
const app = read("public/app.js");
const css = read("public/styles.css");
const handoff = read("public/handoff.js");
const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);

// The header: the address bar, the status, Paste, Copy, and Settings. No Go button, no window dots.
for (const id of ["url-bar", "browser-status", "clipboard-paste", "clipboard-copy", "open-settings"]) {
  assert.ok(ids.includes(id), `the header has #${id}`);
}
assert.doesNotMatch(html, /chrome-dots|chrome-url-go|>\s*Go\s*</, "no Go button and no window dots");
assert.match(html, /<form id="url-form"/, "the Enter key in the address bar sends the form");
assert.match(app, /urlForm\?\.addEventListener\("submit"/);
// The one-line box starts hidden, and the page has no other clipboard text box.
assert.match(html, /id="clipboard-box" class="clipboard-box" hidden/);
assert.doesNotMatch(html, /<textarea/);

// Scenario "Owner opens the settings": the status and one button, and no input field.
// The dialog of the logins screen (change saved-logins) comes after the Settings dialog.
const settings = html.slice(html.indexOf('id="settings-modal"'), html.indexOf('id="logins-modal"'));
assert.ok(settings.length > 0, "the Settings dialog is before the dialog of the logins screen");
assert.match(settings, /id="browser-status-line"/);
assert.doesNotMatch(settings, /<input|<textarea|<select/);
const settingsButtons = [...settings.matchAll(/<button\s+id="([^"]+)"/g)].map((m) => m[1]);
assert.deepEqual(settingsButtons, ["close-settings", "restart-browser", "restart-confirm-yes", "restart-confirm-no"]);
assert.match(settings, /id="restart-confirm" class="restart-confirm" hidden/, "the confirm starts hidden");
for (const gone of ["initial-url", "forget-session", "reload-vnc", "session-pill", "restart-camofox"]) {
  assert.ok(!ids.includes(gone), `#${gone} is removed`);
  assert.doesNotMatch(app, new RegExp(`#${gone}\\b`));
}
assert.doesNotMatch(app, /initialUrl|resetConversation|sessionId/);

// Scenario "Owner restarts the shared browser": the text says what closes, and only the confirm restarts.
assert.match(settings, /A restart closes the open pages of the shared browser/);
assert.match(app, /restartBrowser\.addEventListener\("click", \(\) => \{\s*showRestartConfirm\(true\)/);
assert.match(app, /restartConfirmYes\.addEventListener\("click", \(\) => void restartBrowser\(\)\)/);
assert.equal(app.match(/restartBrowser\(\)/g).length, 2, "only the confirm button calls the restart");
// On Browser Use Cloud the restart does not restart the Hermes gateway.
assert.match(app, /if \(!data\.cloud\) \{[\s\S]*?api\/hermes\/reset/);

// The status texts are plain words, and "Reconnecting" is one of them.
for (const label of ["Live", "Starting", "Reconnecting", "View only", "Not available"]) {
  assert.match(app, new RegExp(`label: "${label}"`));
}
assert.match(app, /reconnectWaitMs,/, "the cloud live view gets the reconnect schedule");
assert.match(app, /onDisconnect: \(\) => \{[^}]*"reconnecting"\);\s*reconnector\.lost\(\)/);

// The rename: no `vnc-` and no `camofox` in the names of the page. The server routes keep their paths.
assert.doesNotMatch(html, /vnc-|camofox/i);
assert.doesNotMatch(app.replace(/api\/camofox\//g, "").replace(/data\??\.camofox\b/g, ""), /vnc|camofox/i);
assert.doesNotMatch(css, /vnc-|chrome-dots|chrome-url-go|session-line/);

// Each class of the page has a style rule or is a shared class.
// A pane that waits says what it waits for.
assert.match(html, /id="browser-wait" class="browser-wait">The shared browser is starting\./);
assert.match(app, /browserWait\.hidden = !\(kind === "starting" \|\| kind === "unavailable"\)/);
assert.doesNotMatch(css, /animation:/, "the status dot does not animate");

for (const cls of ["browser-wait", "clipboard-box", "clipboard-box-input", "browser-note", "browser-screen", "browser-indicator", "restart-confirm", "browser-status-line"]) {
  assert.match(css, new RegExp(`\\.${cls}\\b`), `styles.css has .${cls}`);
}

// One cache version in each page that loads the changed files.
const versions = new Set(
  [html, app, handoff].flatMap((text) =>
    [...text.matchAll(/(?:styles\.css|app\.js|screencast-client\.js|cloud-live-frame\.js|jweb-clipboard\.js|jweb-reconnect\.js|jweb-browser-list\.js)\?v=([\w-]+)/g)].map((m) => m[1]),
  ),
);
assert.deepEqual([...versions], ["ui-browser-26"]);

// Scenario "Browser handoff page": the handoff page keeps its clipboard bar.
assert.match(handoff, /class="vnc-clipboard-bar"/);
assert.match(handoff, /pasteBtn: document\.getElementById\("vnc-paste-remote"\)/);

console.log("ok — jWeb controls");
