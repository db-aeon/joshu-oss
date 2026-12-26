#!/usr/bin/env node
/**
 * HTML Viewer, the desktop app that shows an HTML file as a page (spec arozos-desktop): the sandbox
 * of the page, the reading of the file, and the links that open.
 *
 * Usage: npm run test:html-viewer
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const appDir = path.join(repoRoot, "arozos/web-overlays-vanilla/HTML Viewer");
const page = fs.readFileSync(path.join(appDir, "index.html"), "utf8");
const code = fs.readFileSync(path.join(appDir, "viewer.js"), "utf8");

// The module: ArozOS runs init.agi at start.
{
  let module;
  vm.runInNewContext(fs.readFileSync(path.join(appDir, "init.agi"), "utf8"), { JSON, registerModule: (json) => (module = JSON.parse(json)) });
  assert.equal(module.Name, "HTML Viewer");
  assert.deepEqual(module.SupportedExt, [".html", ".htm"]);
  assert.equal(module.LaunchEmb, "HTML Viewer/index.html");
  assert.ok(fs.existsSync(path.join(repoRoot, path.posix.normalize(module.IconPath).replace("img/joshu/", "arozos/icons/"))), "the icon is in the repository");
}

// The sandbox: exactly one permission. Each other one lets a script in the page reach the box with
// the session of the owner, or leave the frame.
{
  const frames = [...page.matchAll(/<iframe\b[^>]*>/g)].map((match) => match[0]);
  assert.equal(frames.length, 1);
  assert.equal(/\bsandbox="([^"]*)"/.exec(frames[0])?.[1], "allow-scripts");
  assert.ok(!/\.sandbox\b|setAttribute/.test(code), "the script does not change the sandbox");
}

const htmlAnswer = (body, { type = "text/html; charset=utf-8", ok = true, url = "https://box.example/media/?file=x" } = {}) => ({
  ok,
  url,
  headers: { get: () => type },
  arrayBuffer: async () => Uint8Array.from(Buffer.from(body)).buffer,
});

/** Opens HTML Viewer on a fake desktop. Returns the parts of its page, and what it opened. */
async function openViewer(files, answer) {
  const elements = { page: { hidden: true, contentWindow: {} }, message: { hidden: false }, notice: { hidden: true } };
  const listeners = [];
  const viewer = { ...elements, requested: [], opened: [], title: null };
  const window = {
    location: { hostname: "box.example" },
    addEventListener: (type, fn) => type === "message" && listeners.push(fn),
    open: (...args) => viewer.opened.push(args),
  };
  vm.runInNewContext(code, {
    window,
    document: { getElementById: (id) => elements[id] },
    fetch: async (url) => (viewer.requested.push(url), answer),
    ao_module_loadInputFiles: () => files,
    ao_module_setWindowTitle: (title) => (viewer.title = title),
    setTimeout: () => 0,
    clearTimeout: () => {},
    URL, TextDecoder, Uint8Array, JSON, Error, String, encodeURIComponent,
  });
  viewer.send = (data, source = elements.page.contentWindow) => listeners.forEach((fn) => fn({ data, source }));
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
  return viewer;
}

const filepath = "user:/Desktop/joshu's files/a & b.html";
const files = [{ filepath, filename: "a & b.html" }];
const source = '<!DOCTYPE html><p title="é">Hello</p>';

// Reading the file.
{
  const viewer = await openViewer(files, htmlAnswer(source));
  assert.deepEqual(viewer.requested, [`../media/?file=${encodeURIComponent(filepath)}`]);
  assert.equal(viewer.title, "HTML Viewer - a & b.html");
  assert.ok(viewer.page.srcdoc.startsWith("<script>(function forwardLinks("), "the link script comes first");
  assert.ok(viewer.page.srcdoc.endsWith(`</script>${source}`), "the file follows unchanged");
  assert.equal(viewer.page.srcdoc.split("</script>").length, 2, "the link script does not end early");
  assert.equal(viewer.page.hidden, false);
  assert.equal(viewer.message.hidden, true);
}
for (const [name, bytes] of [
  ["windows-1252 in a meta element", Buffer.from('<meta charset="windows-1252"><p>caf\xe9</p>', "latin1")],
  ["windows-1252 in http-equiv", Buffer.from('<meta http-equiv="Content-Type" content="text/html; charset=windows-1252"><p>caf\xe9</p>', "latin1")],
  ["UTF-16 with a byte order mark", Buffer.from("\ufeff<p>café</p>", "utf16le")],
  ["UTF-8 with a byte order mark", Buffer.from("\ufeff<p>café</p>")],
  ["an unknown character set", Buffer.from('<meta charset="no-such-set"><p>café</p>')],
]) {
  const viewer = await openViewer(files, htmlAnswer(bytes));
  assert.ok(viewer.page.srcdoc.endsWith("<p>café</p>"), name);
}

// A file that does not open: the window says so and shows no page.
for (const [name, answer] of [
  ["ArozOS answers an error as JSON", htmlAnswer('{"error":"File not exists"}', { type: "application/json" })],
  ["ArozOS answers 500", htmlAnswer("500", { ok: false })],
  ["the session ended: the sign-in page", htmlAnswer("<title>Login</title>", { url: "https://box.example/login.html?redirect=/media/" })],
]) {
  const viewer = await openViewer(files, answer);
  assert.equal(viewer.page.srcdoc, undefined, name);
  assert.equal(viewer.page.hidden, true, name);
  assert.match(viewer.message.textContent, /did not open/, name);
}
{
  const viewer = await openViewer(null, htmlAnswer(source));
  assert.deepEqual(viewer.requested, [], "without a file, the app reads nothing");
  assert.match(viewer.message.textContent, /double-click/);
}

// Links: only a website outside the box opens.
{
  const type = "joshu-html-viewer-link";
  const open = async (url, source) => {
    const viewer = await openViewer(files, htmlAnswer("x"));
    viewer.send({ type, url }, source);
    return { opened: viewer.opened, notice: !viewer.notice.hidden };
  };
  for (const url of ["https://example.com/a?b=c#d", "http://example.com/", "mailto:maya@example.com"]) {
    assert.deepEqual(await open(url), { opened: [[url, "_blank", "noopener,noreferrer"]], notice: false }, url);
  }
  for (const url of [
    "https://box.example/media?file=user:/Desktop/evil.html",
    "http://BOX.example:8080/",
    "https://box.example./media?file=x",
    "https://user@box.example/",
    "javascript:alert(1)",
    "data:text/html,x",
    "blob:https://box.example/1",
    "file:///etc/passwd",
    "page2.html",
    "",
    undefined,
    { toString: () => "https://box.example/" },
  ]) {
    assert.deepEqual(await open(url), { opened: [], notice: true }, String(url));
  }
  assert.deepEqual(await open("https://example.com/", {}), { opened: [], notice: false }, "another window cannot send a link");
}

console.log("test-html-viewer: ok");
