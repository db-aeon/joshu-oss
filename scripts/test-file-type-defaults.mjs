#!/usr/bin/env node
/**
 * The desktop script that sets the default apps of file types (aroz-file-type-defaults.js): Office
 * for office files (spec office-editor), jNotes for Markdown files (spec jnotes), and Photo for image
 * files and HTML Viewer for HTML files (spec arozos-desktop).
 *
 * Usage: npm run test:file-type-defaults
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const code = fs.readFileSync(path.join(repoRoot, "arozos/web-overlays-vanilla/aroz-file-type-defaults.js"), "utf8");
const MARKER = "joshu/jnotes/md-default-switched";

/**
 * One desktop load against a fake ArozOS. Returns the defaults that the script set, in the order of
 * the file types. `list` holds the saved defaults, and `prefs` is the preference store and survives
 * loads.
 */
const loadDesktop = async (list, prefs, { prefFails = false, setFails = [] } = {}) => {
  const sets = [];
  const fetchStub = async (url) => {
    const u = new URL(url, "https://box");
    const params = u.searchParams;
    if (u.pathname === "/system/file_system/preference") {
      if (prefFails) return { ok: true, text: async () => '{"error":"Permission Denied"}' };
      if (params.has("value")) {
        prefs.set(params.get("key"), params.get("value"));
        return { ok: true, text: async () => '"OK"' };
      }
      const value = prefs.get(params.get("key"));
      return { ok: true, text: async () => (value === undefined ? '{"error":"Key not found."}' : value) };
    }
    if (params.get("opr") === "list") return { json: async () => list };
    if (setFails.includes(params.get("ext"))) return { json: async () => ({ error: "Given module not exists." }) };
    sets.push([params.get("ext"), params.get("module")]);
    return { json: async () => "OK" };
  };
  const context = { fetch: fetchStub, URLSearchParams, Array, String, Promise, Date, JSON, Error, SyntaxError, setTimeout: (fn) => fn(), document: { readyState: "complete" }, window: {} };
  vm.runInNewContext(code, context);
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
  return sets.sort();
};

/** The defaults that one desktop load sets for `app`. */
const loadFor = (app) => async (...args) => (await loadDesktop(...args)).filter(([, set]) => set === app);

// Office: the four office file types when there is no default or an ArozOS office app; other choices
// stay. Office does not take .md.
{
  const load = loadFor("Office");
  const all = [".csv", ".docx", ".pptx", ".xlsx"].map((e) => [e, "Office"]);
  assert.deepEqual(await load([], new Map()), all, "a new box gets Office for all four");
  assert.deepEqual(
    await load([[".docx", "Docs"], [".xlsx", "Office"], [".pdf", "PDF Viewer"], [".csv", "Code Studio"]], new Map()),
    [[".docx", "Office"], [".pptx", "Office"]],
    "replaces ArozOS Docs; leaves .pdf and the choice of the owner for .csv",
  );
}

// jNotes: .md when there is no default, or when the default is ArozOS Docs or a hidden stock editor.
// Office is replaced once per owner; the marker lives in the ArozOS user preferences, so a later
// switch back to Office stays.
{
  const load = loadFor("jNotes");
  const md = [[".md", "jNotes"]];

  let prefs = new Map();
  assert.deepEqual(await load([], prefs), md, "a new box gets jNotes for .md");
  assert.ok(prefs.has(MARKER), "the first load writes the marker");

  prefs = new Map([["joshu/office/md-default-switched", "2026-11-30T09:00:00.000Z"]]);
  assert.deepEqual(await load([[".md", "Office"]], prefs), md, "replaces Office once, also after the earlier switch to Office");
  assert.ok(prefs.has(MARKER));
  assert.deepEqual(await load([[".md", "Office"]], prefs), [], "the owner set Office back: it stays after a reload");

  prefs = new Map();
  assert.deepEqual(await load([[".md", "Code Studio"]], prefs), [], "another app that the owner chose for .md stays");
  assert.ok(prefs.has(MARKER), "the marker is written also when .md needs no change");
  assert.deepEqual(await load([[".md", "Office"]], prefs), [], "a later Office choice stays");

  for (const stock of ["Docs", "MDEditor", "NotepadA"]) {
    assert.deepEqual(await load([[".md", stock]], new Map([[MARKER, "x"]])), md, `jNotes replaces the stock app ${stock}`);
  }

  prefs = new Map();
  assert.deepEqual(await load([[".md", "Office"]], prefs, { prefFails: true }), [], "ArozOS refuses the preference: no switch");
  assert.equal(prefs.size, 0);

  prefs = new Map();
  await load([[".md", "Office"]], prefs, { setFails: [".md"] });
  assert.equal(prefs.has(MARKER), false, "a failed set writes no marker, so the next load tries again");
  assert.deepEqual(await load([[".md", "Office"]], prefs), md, "the next load switches .md");
  assert.ok(prefs.has(MARKER));
}

// Photo: the five image types when there is no default, or when the default is a hidden stock app.
// Each other default is a choice of the owner and stays.
{
  const loadImages = (list) => loadFor("Photo")(list, new Map());
  const allImages = [".gif", ".jpeg", ".jpg", ".png", ".webp"].map((e) => [e, "Photo"]);

  assert.deepEqual(await loadImages([]), allImages, "a new box gets Photo for all five image types");
  assert.deepEqual(await loadImages(allImages), [], "a second load sets nothing");
  assert.deepEqual(
    await loadImages([[".png", "Code Studio"]]),
    allImages.filter(([e]) => e !== ".png"),
    "another app that the owner chose for .png stays",
  );
  for (const hidden of ["Image Paste", "Paint", "Pixel Studio", "Raw Editor"]) {
    assert.deepEqual(await loadImages([[".png", hidden], ...allImages.filter(([e]) => e !== ".png")]), [[".png", "Photo"]], `Photo replaces the hidden app ${hidden}`);
  }
}

// HTML Viewer: .html and .htm. It replaces a hidden stock app, and once per owner Code Studio for
// .html, because ArozOS offered no other app before.
{
  const KEY = "joshu/html-viewer/html-default-switched";
  const loadHtml = async (...args) => (await loadDesktop(...args)).filter(([, app]) => app === "HTML Viewer");
  const both = [".htm", ".html"].map((e) => [e, "HTML Viewer"]);

  const codeStudio = [[".html", "Code Studio"], [".htm", "HTML Viewer"]];

  let store = new Map();
  assert.deepEqual(await loadHtml([], store), both, "a new box gets HTML Viewer for both types");
  assert.ok(store.has(KEY), "the first load writes the marker");
  assert.deepEqual(await loadHtml(both, store), [], "a second load sets nothing");
  assert.deepEqual(await loadHtml(codeStudio, store), [], "a later Code Studio choice stays");

  store = new Map([[MARKER, "2026-11-30T09:00:00.000Z"]]);
  assert.deepEqual(await loadHtml([[".html", "Code Studio"]], store), both, "the first load replaces Code Studio; the marker of .md does not count");

  store = new Map();
  assert.deepEqual(await loadHtml(codeStudio, store, { prefFails: true }), [], "ArozOS refuses the preference: no switch");
  await loadHtml(codeStudio, store, { setFails: [".html"] });
  assert.equal(store.has(KEY), false, "a failed set writes no marker");

  assert.deepEqual(await loadHtml([[".html", "Some App"], [".htm", "Some App"]], new Map()), [], "another app that the owner chose stays");
  for (const hidden of ["MDEditor", "NotepadA", "Web Builder"]) {
    assert.deepEqual(await loadHtml([[".html", hidden], [".htm", hidden]], new Map([[KEY, "x"]])), both, `HTML Viewer replaces the hidden app ${hidden}`);
  }
}

console.log("test-file-type-defaults: ok");
