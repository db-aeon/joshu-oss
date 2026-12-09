#!/usr/bin/env node
/**
 * Page test of the browser list of jWeb (change worker-browsers, spec shared-browser,
 * requirement "jWeb lists the worker browsers"). It runs offline with no browser: the page
 * modules take their elements and their calls as arguments or from a few fake globals, and the
 * page files are checked as text. The check in a real browser at the two widths is a manual
 * step of the change (preview with a mock server).
 *
 *   npm run test:jweb-browser-list
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => readFileSync(path.join(root, file), "utf8");
const settle = () => new Promise((resolve) => setImmediate(resolve));

class FakeElement extends EventTarget {
  constructor(tag = "div") {
    super();
    this.tagName = tag.toUpperCase();
    this.style = {};
    this.hidden = false;
    this.textContent = "";
    this.className = "";
    this.children = [];
    this.attributes = {};
    this.src = "";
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
  click() {
    this.dispatchEvent(new Event("click"));
  }
}

const fakeDocument = Object.assign(new EventTarget(), {
  baseURI: "http://box.test/joshu/",
  visibilityState: "visible",
  createElement: (tag) => new FakeElement(tag),
});
globalThis.document = fakeDocument;
globalThis.window = Object.assign(new EventTarget(), {
  setTimeout: () => 0,
  clearTimeout: () => {},
  setInterval: () => 0,
  clearInterval: () => {},
});
globalThis.ResizeObserver = class {
  observe() {}
  disconnect() {}
};

const { createBrowserList } = await import("../public/jweb-browser-list.js");
const { mountCloudLiveFrame } = await import("../public/cloud-live-frame.js");

function listPage(rows) {
  const page = {
    listEl: Object.assign(new FakeElement("nav"), { hidden: true }),
    rowsEl: new FakeElement(),
    returnBtn: new FakeElement("button"),
    rows,
    fail: false,
    shown: [],
    notes: [],
  };
  page.list = createBrowserList({
    listEl: page.listEl,
    rowsEl: page.rowsEl,
    returnBtn: page.returnBtn,
    createElement: (tag) => new FakeElement(tag),
    loadBrowsers: async () => {
      if (page.fail) throw new Error("offline");
      return page.rows;
    },
    show: (name) => page.shown.push(name),
    note: (text) => page.notes.push(text),
  });
  page.rowTexts = () => page.rowsEl.children.map((row) => row.children.map((part) => part.textContent));
  page.pressed = () => page.rowsEl.children.map((row) => row.attributes["aria-pressed"]);
  return page;
}

const watchlist = { name: "c-job1-run1", kind: "cron", label: "Morning watchlist", site: "finance.example", handoff: false };
const flight = { name: "k-t_7", kind: "kanban", label: "Book the flight to Lisbon", site: "air.example", handoff: true };

// Scenario "No worker uses the web": jWeb shows no browser list.
{
  const page = listPage([]);
  assert.equal(page.listEl.hidden, true, "the list is hidden before the first read");
  await page.list.refresh();
  assert.equal(page.listEl.hidden, true);
  assert.deepEqual(page.rowsEl.children, []);
}

// One row for each worker browser: the title or the job name, the site, and the handoff mark.
{
  const page = listPage([watchlist, flight]);
  await page.list.refresh();
  assert.equal(page.listEl.hidden, false);
  assert.deepEqual(page.rowTexts(), [
    ["Morning watchlist", "finance.example"],
    ["Book the flight to Lisbon", "air.example", "Waits for you"],
  ]);
  assert.match(page.rowsEl.children[1].className, /\bwaits\b/);
  assert.match(page.rowsEl.children[1].title, /waits for you in this browser/);
  assert.deepEqual(page.pressed(), ["false", "false"]);
  assert.equal(page.returnBtn.attributes["aria-pressed"], "true", "the shared browser is in the live view");

  // Scenario "Owner looks at a worker browser": the live view shows that browser, and the
  // return control is there.
  page.rowsEl.children[0].click();
  assert.deepEqual(page.shown, ["c-job1-run1"]);
  assert.equal(page.list.viewing(), "c-job1-run1");
  assert.deepEqual(page.pressed(), ["true", "false"]);
  assert.equal(page.returnBtn.attributes["aria-pressed"], "false");
  // A click on the row that already shows does not load the live view again.
  page.rowsEl.children[0].click();
  assert.deepEqual(page.shown, ["c-job1-run1"]);
  // A poll keeps the browser that the owner looks at. It also keeps the row elements, so a
  // click or the keyboard focus of the owner is not lost when the list is read again.
  const before = [...page.rowsEl.children];
  await page.list.refresh();
  assert.deepEqual(page.pressed(), ["true", "false"]);
  assert.deepEqual(page.shown, ["c-job1-run1"]);
  assert.ok(page.rowsEl.children.every((row, index) => row === before[index]), "a poll keeps the rows");
  // A row whose browser now waits for the owner changes in place.
  page.rows = [{ ...watchlist, handoff: true }, flight];
  await page.list.refresh();
  assert.equal(page.rowsEl.children[0], before[0]);
  assert.deepEqual(page.rowTexts()[0], ["Morning watchlist", "finance.example", "Waits for you"]);
  page.rows = [watchlist, flight];
  await page.list.refresh();
  assert.deepEqual(page.rowTexts()[0], ["Morning watchlist", "finance.example"]);

  // Scenario "Owner returns to the shared browser".
  page.returnBtn.click();
  assert.deepEqual(page.shown, ["c-job1-run1", ""]);
  assert.equal(page.list.viewing(), "");
  assert.equal(page.returnBtn.attributes["aria-pressed"], "true");

  // The worker browser in the live view stops: the live view returns to the shared browser, and
  // one line tells the owner why.
  page.rowsEl.children[0].click();
  page.rows = [flight];
  await page.list.refresh();
  assert.deepEqual(page.shown, ["c-job1-run1", "", "c-job1-run1", ""]);
  assert.deepEqual(page.notes, ['The work "Morning watchlist" ended, and its browser closed. This is the shared browser again.']);
  assert.deepEqual(page.rowTexts(), [["Book the flight to Lisbon", "air.example", "Waits for you"]]);

  // A failed read keeps the last list.
  page.fail = true;
  await page.list.refresh();
  assert.equal(page.rowsEl.children.length, 1);
  page.fail = false;

  // The last worker browser stops: the list hides.
  page.rows = [];
  await page.list.refresh();
  assert.equal(page.listEl.hidden, true);
  assert.equal(page.notes.length, 1, "no note when the owner looks at the shared browser");
}

// The live view: `setPath` loads the live view of another browser, and a 404 of the frame route
// (the worker browser stopped) calls `onNotFound`.
{
  const answers = new Map([
    ["/joshu/api/browser/live-frame", { status: 200, body: { url: "https://live.example/shared", browserId: "b-shared" } }],
    ["/joshu/api/browser/live-frame?browser=c-job1-run1", { status: 200, body: { url: "https://live.example/worker", browserId: "b-worker", agentDriving: true } }],
  ]);
  const fetched = [];
  globalThis.fetch = async (url) => {
    const key = String(url).replace(/[?&]chrome=1|[?&]viewer=active/g, "").replace(/\?$/, "");
    fetched.push(key);
    const answer = answers.get(key) ?? { status: 404, body: { error: "browser_not_running" } };
    return { ok: answer.status < 400, status: answer.status, json: async () => answer.body };
  };
  const screen = new FakeElement();
  const statuses = [];
  let notFound = 0;
  const frameView = mountCloudLiveFrame(screen, "api/browser/live-frame", {
    browserChrome: true,
    reconnectWaitMs: () => 1000,
    onStatus: (text) => statuses.push(text),
    onNotFound: () => {
      notFound += 1;
    },
  });
  await settle();
  const frame = screen.children[0];
  assert.equal(frame.src, "https://live.example/shared");
  assert.equal(frame.inert, false);

  frameView.setPath("api/browser/live-frame?browser=c-job1-run1");
  assert.equal(frame.src, "about:blank", "the picture of the shared browser does not stay");
  await settle();
  assert.equal(frame.src, "https://live.example/worker");
  // A worker browser is view only while the worker uses it.
  assert.equal(frame.inert, true);
  assert.equal(statuses.at(-1), "view only — the agent is working");

  // The worker browser stops.
  answers.delete("/joshu/api/browser/live-frame?browser=c-job1-run1");
  frameView.refresh();
  await settle();
  assert.equal(notFound, 1);

  // Back to the shared browser: its live view loads again and takes clicks.
  frameView.setPath("api/browser/live-frame");
  await settle();
  assert.equal(frame.src, "https://live.example/shared");
  assert.equal(frame.inert, false);
  assert.equal(fetched.at(-1), "/joshu/api/browser/live-frame");
  frameView();
}

// --- The page files ---
const html = read("public/index.html");
const app = read("public/app.js");
const css = read("public/styles.css");

// The list starts hidden, and its first row is the return control.
assert.match(html, /<nav id="browser-list" class="browser-list" aria-label="Browsers" hidden>/);
assert.match(html, /id="browser-return"[\s\S]*?<span class="browser-row-label">Shared browser<\/span>/);
// The rows are buttons, with no role that hides the button from a screen reader.
assert.match(html, /id="browser-rows" class="browser-rows">/);
assert.doesNotMatch(read("public/jweb-browser-list.js"), /role/);
// The page reads the list on Browser Use Cloud only, and asks the route of the worker browser.
assert.match(app, /fetch\("api\/browser\/workers"/);
assert.match(app, /api\/browser\/live-frame\?browser=\$\{encodeURIComponent\(name\)\}/);
assert.match(app, /onNotFound: \(\) => browserList\.stopped\(\)/);
assert.equal(app.match(/browserList\.refresh\(\)/g).length, 1, "only the cloud view polls the list");
// Paste and Copy act on the shared browser, so they are off while a worker browser shows.
assert.match(app, /clipboardPaste\.disabled = Boolean\(name\)/);
assert.match(app, /clipboardCopy\.disabled = Boolean\(name\)/);
// The status texts of a worker browser are plain words.
assert.match(app, /Your companion is working in this browser, so the page takes no clicks\./);
assert.match(app, /Your companion waits for you in this browser\. The page takes your clicks\./);

// The route gives the live view of a worker browser to the desktop session of the owner only:
// the route answers 401 before it reads the `browser` parameter, and a viewer with a handoff link
// gets the browser of its browser handoff, whatever the parameter says.
{
  const server = read("src/server.ts");
  const route = server.match(/router\.get\("\/api\/browser\/live-frame"[\s\S]*?\n  \}\);\n/)?.[0] ?? "";
  assert.match(route, /const allowed = handoffViewer \|\| \(await verifyArozosDesktopSession\(req\)\);/);
  const refused = route.indexOf('res.status(401).json({ error: "unauthorized" })');
  const readsBrowser = route.indexOf("req.query.browser");
  assert.ok(refused > 0 && readsBrowser > refused, "the 401 comes before the browser parameter");
  assert.equal(route.match(/req\.query\.browser/g).length, 1);
  assert.match(
    route,
    /const workerBrowser = handoffViewer\s*\? browserOfHandoffViewer\(req, PROJECT_ROOT\)\s*: String\(req\.query\.browser \|\| ""\)\.trim\(\);/,
  );
}

// Desktop width: the list is one line in the header and scrolls sideways when it is long.
const listRule = css.match(/\.browser-list \{[^}]*\}/)?.[0] ?? "";
assert.match(listRule, /display: flex/);
assert.match(listRule, /min-width: 0/);
assert.match(listRule, /overflow-x: auto/);
assert.match(css, /\.browser-list\[hidden\] \{\s*display: none;/);
// Narrow width of a docked pane: the list gets its own line, and a row shows no site.
const narrow = css.match(/@media \(max-width: 560px\) \{[\s\S]*?\n\}\n/)?.[0] ?? "";
assert.match(narrow, /\.browser-chrome \{\s*flex-wrap: wrap;/);
assert.match(narrow, /\.browser-list \{\s*order: 2;\s*flex-basis: 100%;/);
assert.match(narrow, /\.browser-row-site \{\s*display: none;/);
// A part that the owner meets often changes with no transition (docs/design/ux-principles.md).
for (const cls of ["browser-list", "browser-rows", "browser-row", "browser-row-label", "browser-row-site", "browser-row-mark"]) {
  assert.match(css, new RegExp(`\\.${cls}\\b`), `styles.css has .${cls}`);
}
assert.doesNotMatch(css.match(/\.browser-row[\s\S]*?\.browser-row-mark \{[^}]*\}/)?.[0] ?? "", /transition|animation/);

console.log("ok — jWeb browser list");
