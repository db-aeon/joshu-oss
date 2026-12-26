#!/usr/bin/env npx tsx
/**
 * `openDesktopFile` of @joshu/app-agent: Markdown opens in jNotes, a whiteboard in
 * jWhiteboard, a PDF in the PDF Viewer, an HTML file in HTML Viewer, and a click on a file that is already open raises its window instead of
 * opening one more (Multiplayer "What I share" opened a new notes window on each click).
 *
 * Usage: npm run test:desktop-open-file
 */
import assert from "node:assert/strict";

import { appOfPage, findOpenFileWindow, openDesktopFile, openDesktopItem } from "../packages/app-agent/src/desktopActions.ts";

/** A float window of the ArozOS desktop: a `.floatWindow` element with an iframe. */
function floatWindow(src, hidden = false) {
  const iframe = { getAttribute: (name) => (name === "src" ? src : null) };
  return { iframe, style: { display: hidden ? "none" : "" }, querySelector: (sel) => (sel === "iframe" ? iframe : null) };
}

function fakeDesktop(windows) {
  const desktop = {
    opened: [],
    raised: [],
    document: { querySelectorAll: (sel) => (sel === ".floatWindow" ? windows : []) },
    newFloatWindow(config) {
      this.opened.push(config);
      windows.push(floatWindow(config.url));
    },
    MoveFloatWindowToTop(fw) {
      this.raised.push(fw);
    },
  };
  globalThis.window = { top: desktop, parent: null, location: { hostname: "box.test", protocol: "https:", port: "" } };
  globalThis.window.parent = globalThis.window;
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({ filesRoot: "/files", desktopRoot: "/desk", joshuFilesDirName: "joshu's files", arozPathPrefix: "user:/Desktop/joshu's files" }),
  });
  return desktop;
}

const notesPath = "user:/Desktop/joshu's files/Teams/studio/notes.md";
const notesParam = encodeURIComponent(JSON.stringify([{ filepath: notesPath, filename: "notes.md" }]));

let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${name}\n${error.stack}`);
  }
}

await test("Markdown opens in jNotes", async () => {
  const desktop = fakeDesktop([]);
  assert.equal(await openDesktopFile("Teams/studio/notes.md"), true);
  assert.equal(desktop.opened.length, 1);
  assert.equal(desktop.opened[0].url, `md-editor/index.html#${notesParam}`);
  assert.equal(desktop.opened[0].title, "jNotes — notes.md");
});

await test("a second click raises the open notes window instead of opening another", async () => {
  const desktop = fakeDesktop([]);
  await openDesktopFile("Teams/studio/notes.md");
  await openDesktopFile("Teams/studio/notes.md");
  await openDesktopFile("Teams/studio/notes.md");
  assert.equal(desktop.opened.length, 1, "one window for three clicks");
  assert.equal(desktop.raised.length, 2);
});

await test("a minimized notes window is shown again", async () => {
  const hidden = floatWindow(`md-editor/index.html#${notesParam}`, true);
  const desktop = fakeDesktop([hidden]);
  await openDesktopFile("Teams/studio/notes.md");
  assert.equal(desktop.opened.length, 0);
  assert.equal(hidden.style.display, "");
  assert.deepEqual(desktop.raised, [hidden]);
});

await test("another file, or the same file in another app, opens a new window", async () => {
  const desktop = fakeDesktop([floatWindow(`md-editor/index.html#${notesParam}`), floatWindow(`excalidraw/index.html#${notesParam}`)]);
  await openDesktopFile("Teams/family/notes.md");
  assert.equal(desktop.opened.length, 1);
  await openDesktopFile("Planning/board.excalidraw");
  assert.equal(desktop.opened.length, 2);
  assert.equal(desktop.opened[1].url.startsWith("excalidraw/index.html#"), true);
});

await test("a PDF opens in the PDF Viewer, not in MDEditor", async () => {
  const desktop = fakeDesktop([]);
  const rel = "Research/2026-10-30-clara-analytics/report.pdf";
  const param = encodeURIComponent(JSON.stringify([{ filepath: `user:/Desktop/joshu's files/${rel}`, filename: "report.pdf" }]));
  assert.equal(await openDesktopFile(rel), true);
  assert.equal(desktop.opened[0].url, `PDF Viewer/viewer.html#${param}`);
  await openDesktopFile(rel);
  assert.equal(desktop.opened.length, 1, "a PDF that is open is raised");
});

/** Let the fake ArozOS answer with a default app per file type, and with a list of apps. */
function fakeApps(defaults, modules = []) {
  const files = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (url === "/system/modules/list") return { ok: true, json: async () => modules };
    if (!String(url).startsWith("/system/modules/getDefault")) return files(url);
    const ext = new URL(url, "https://box.test").searchParams.get("ext");
    return { ok: true, json: async () => defaults[ext] ?? { error: "No default opener" } };
  };
}

const OFFICE = { Name: "Office", StartDir: "office-app/index.html", IconPath: "img/joshu/office.png", SupportFW: true, LaunchFWDir: "office-app/index.html", InitFWSize: [1200, 860], SupportEmb: true, LaunchEmb: "office-app/index.html", InitEmbSize: null };

await test("a file opens in the default app of the owner, and a second click raises it", async () => {
  const desktop = fakeDesktop([]);
  fakeApps({ ".docx": OFFICE });
  const item = { kind: "file", path: "user:/Desktop/joshu's files/Brief.DOCX" };
  assert.equal(await openDesktopItem(item), true);
  const param = encodeURIComponent(JSON.stringify([{ filepath: item.path, filename: "Brief.DOCX" }]));
  assert.equal(desktop.opened[0].url, `office-app/index.html#${param}`);
  assert.deepEqual([desktop.opened[0].width, desktop.opened[0].height], [1200, 860]);
  await openDesktopItem(item);
  assert.equal(desktop.opened.length, 1);
  assert.equal(desktop.raised.length, 1);
});

await test("desktop_open gives a Word file to the default app, not to the hidden MDEditor", async () => {
  const desktop = fakeDesktop([]);
  fakeApps({ ".docx": OFFICE });
  assert.equal(await openDesktopFile("Brief.docx"), true);
  assert.equal(desktop.opened[0].url.startsWith("office-app/index.html#"), true);
});

await test("a file with no default app opens the list of apps", async () => {
  const desktop = fakeDesktop([]);
  fakeApps({});
  assert.equal(await openDesktopItem({ kind: "file", path: "user:/Desktop/a.xyz" }), true);
  assert.equal(desktop.opened[0].url, `SystemAO/file_system/defaultOpener.html#${encodeURIComponent(JSON.stringify({ filepath: "user:/Desktop/a.xyz", filename: "a.xyz" }))}`);
});

await test("a file with no default app opens in the app of the box for it", async () => {
  const desktop = fakeDesktop([]);
  fakeApps({}, [
    { Name: "Audio Player", StartDir: "Audio Player/index.html", IconPath: "", SupportEmb: true, LaunchEmb: "Audio Player/embedded.html", InitEmbSize: [400, 200], SupportedExt: [".mp3"] },
    OFFICE,
  ]);
  await openDesktopItem({ kind: "file", path: "user:/Desktop/report.pdf" });
  await openDesktopItem({ kind: "file", path: "user:/Desktop/song.mp3" });
  assert.equal(desktop.opened[0].url.startsWith("PDF Viewer/viewer.html#"), true);
  assert.equal(desktop.opened[1].url.startsWith("Audio Player/embedded.html#"), true);
  assert.deepEqual([desktop.opened[1].width, desktop.opened[1].height], [400, 200]);
});

await test("the default app of the owner for a note wins over jNotes", async () => {
  const desktop = fakeDesktop([]);
  fakeApps({ ".md": OFFICE });
  await openDesktopItem({ kind: "file", path: notesPath });
  assert.equal(desktop.opened[0].url.startsWith("office-app/index.html#"), true);
});

await test("a folder opens in File Manager, and an app opens by its name", async () => {
  const desktop = fakeDesktop([]);
  const apps = [];
  desktop.openModule = (name) => apps.push(name);
  assert.equal(await openDesktopItem({ kind: "folder", path: "user:/Desktop/joshu's files" }), true);
  assert.equal(desktop.opened[0].url, `SystemAO/file_system/file_explorer.html#${encodeURIComponent("user:/Desktop/joshu's files")}`);
  assert.equal(await openDesktopItem({ kind: "app", path: "user:/Desktop/Office.shortcut", app: "Office" }), true);
  assert.deepEqual(apps, ["Office"]);
});

await test("the start page of an app names the app", async () => {
  fakeDesktop([]);
  fakeApps({}, [{ ...OFFICE }]);
  assert.equal((await appOfPage("/office-app/"))?.app, "Office");
  assert.equal((await appOfPage("/office-app/index.html"))?.app, "Office");
  assert.equal(await appOfPage("/other/"), null);
});

const HTML_VIEWER = { Name: "HTML Viewer", StartDir: "", IconPath: "HTML Viewer/../img/joshu/html-viewer.png", SupportFW: false, SupportEmb: true, LaunchEmb: "HTML Viewer/index.html", InitEmbSize: [1100, 800], SupportedExt: [".html", ".htm"] };

await test("an HTML file opens in HTML Viewer, and in Code Studio when the owner chose it", async () => {
  for (const [rel, ext] of [["Projects/plan/diagram.html", ".html"], ["Projects/plan/OLD.HTM", ".htm"]]) {
    const desktop = fakeDesktop([]);
    fakeApps({ [ext]: HTML_VIEWER });
    const param = encodeURIComponent(JSON.stringify([{ filepath: `user:/Desktop/joshu's files/${rel}`, filename: rel.split("/").pop() }]));
    assert.equal(await openDesktopFile(rel), true);
    assert.equal(desktop.opened[0].url, `HTML Viewer/index.html#${param}`);
    assert.deepEqual([desktop.opened[0].width, desktop.opened[0].height], [1100, 800]);
    await openDesktopFile(rel);
    assert.equal(desktop.opened.length, 1, "an HTML file that is open is raised");
  }
  const desktop = fakeDesktop([]);
  fakeApps({ ".html": { Name: "Code Studio", StartDir: "Code Studio/index.html", SupportEmb: false } });
  await openDesktopFile("page.html");
  assert.equal(desktop.opened[0].url.startsWith("Code Studio/index.html#"), true);
});

await test("findOpenFileWindow matches the exact file", () => {
  const doc = { querySelectorAll: () => [floatWindow(`md-editor/index.html#${notesParam}`)] };
  assert.ok(findOpenFileWindow(doc, "md-editor/index.html", notesPath));
  assert.equal(findOpenFileWindow(doc, "md-editor/index.html", `${notesPath}.bak`), null);
  assert.equal(findOpenFileWindow(doc, "excalidraw/index.html", notesPath), null);
});

if (failed) {
  console.error(`test:desktop-open-file — ${failed} failed`);
  process.exit(1);
}
console.log("test:desktop-open-file — all passed");
