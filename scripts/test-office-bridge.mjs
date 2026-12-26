#!/usr/bin/env npx tsx
/**
 * Tests the office bridge (apps/office/public/bridge/) with a real office editor (change
 * office-companion-edits). Run it before each change of ONLYOFFICE_VERSION in deploy/Dockerfile,
 * and after each change of the bridge. It needs the container that scripts/office-dev-server.mjs
 * describes and Google Chrome, so it does not run in CI.
 *
 * Usage: JOSHU_OFFICE_JWT_SECRET=<secret of the container> npm run test:office-bridge [-- word|blank|cell|slide|format|long]
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";
import { SAMPLES, startOfficeDev } from "./office-dev-server.mjs";

const only = process.argv.slice(2);
const dev = await startOfficeDev({ port: Number(process.env.OFFICE_DEV_PORT ?? 3043) });
const browser = await chromium.launch({ channel: "chrome", headless: !process.env.HEADED });
const author = "Mina";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PAGE = `<!DOCTYPE html><html><body style="margin:0"><div style="height:100vh"><div id="editor"></div></div>
<script src="/onlyoffice/web-apps/apps/api/documents/api.js"></script><script type="module">
const q = new URLSearchParams(location.search);
const { config } = await (await fetch("/joshu/api/office/config?root=desktop&path=" + encodeURIComponent(q.get("file")))).json();
let n = 0; const waiting = new Map();
window.state = { ready: false, changes: 0, dirty: false };
window.addEventListener("message", (e) => {
  if (!e.data || e.data.to !== "joshu-office-panel") return;
  if (e.data.ready) { window.bridge = e.source; window.state.ready = true; return; }
  waiting.get(e.data.n)?.(e.data);
});
window.call = (op, args) => new Promise((resolve) => { waiting.set(++n, resolve); bridge.postMessage({ to: "joshu-office-bridge", n, op, args }, location.origin); });
// Runs a function in the document, as the owner would change it.
window.inDoc = (body) => new Promise((resolve) => bridge.Asc.plugin.callCommand(new Function("try { " + body + " } catch (e) { return 'ERROR ' + e }"), false, true, resolve));
window.docEditor = new DocsAPI.DocEditor("editor", { ...config, events: {
  onDocumentStateChange: (e) => { window.state.dirty = e.data; window.state.changes++; },
  onDownloadAs: (e) => window.gotCopy?.(e.data.url) } });
</script></body></html>`;

/** Opens a file in the editor and gives the calls to the bridge. */
async function open(file) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.route("**/office-app/test.html*", (route) => route.fulfill({ contentType: "text/html", body: PAGE }));
  await page.goto(`${dev.origin}/office-app/test.html?file=${encodeURIComponent(file)}`);
  await page.waitForFunction(() => window.state?.ready, null, { timeout: 60_000 });
  await sleep(1500);
  const suggestions = [];
  const call = async (op, args) => {
    const r = await page.evaluate(([o, a]) => window.call(o, a), [op, args]);
    if (r.error) throw new Error(`${op}: ${r.error}`);
    return r.result;
  };
  return {
    page, suggestions, call,
    read: (args = {}) => call("read", { ...args, author }),
    doc: (body) => page.evaluate((b) => window.inDoc(b), body),
    /** Asks for changes, and keeps the open suggestions as the box does. */
    async suggest(changes, selection) {
      const asked = changes.map((c, i) => ({ reason: "", ...c, id: `t${Date.now().toString(36)}${i}${Math.random().toString(36).slice(2, 6)}` }));
      const got = await call("suggest", { changes: asked, selection, author, open: suggestions.filter((s) => s.state === "open") });
      for (const id of got.withdrawn) suggestions.find((s) => s.id === id).state = "withdrawn";
      for (const r of got.results) if (r.ok) suggestions.push({ id: r.id, state: "open", ...r.suggestion });
      return got.results.map((r) => (r.ok ? suggestions.find((s) => s.id === r.id) : r));
    },
    async decide(s, decision) {
      const r = await call("decide", { s, decision });
      s.state = r.state;
      s.undo = r.undo;
      return r;
    },
    async undo(s) {
      const r = await call("undo", { s });
      s.state = r.state;
      return r;
    },
    copy: () => page.evaluate(() => new Promise((resolve, reject) => { window.gotCopy = resolve; setTimeout(() => reject(new Error("the editor gave no copy in 15 seconds")), 15_000); window.docEditor.downloadAs(); })),
    /** Closes the page and waits until the box has the saved file. */
    async close() {
      const abs = path.join(dev.desktop, file);
      const before = fs.statSync(abs).mtimeMs;
      await sleep(1500);
      await page.close();
      for (let i = 0; i < 120 && fs.statSync(abs).mtimeMs === before; i++) await sleep(250);
      assert.notEqual(fs.statSync(abs).mtimeMs, before, `${file} was saved`);
    },
  };
}
const part = (file, name) => execFileSync("unzip", ["-p", path.join(dev.desktop, file), name], { encoding: "utf8", maxBuffer: 1 << 28 });
const reset = (type, file) => fs.copyFileSync(path.join(SAMPLES, `sample.${type}`), path.join(dev.desktop, file));
/** The number of the paragraph that holds a text. */
const placeOf = (content, text) => {
  const line = content.split("\n").find((l) => l.includes(text));
  assert.ok(line, `no paragraph with ${text} in\n${content}`);
  return /^\[([^\]]+)\]/.exec(line)[1];
};

const tests = {};
tests.word = async () => {
  reset("docx", "brief.docx");
  let w = await open("brief.docx");
  const { content } = await w.read();
  const before = content;
  const changesAtStart = await w.page.evaluate(() => window.state.dirty);
  assert.equal(changesAtStart, false, "a read does not change the file");

  // Suggestions: one date, two in one paragraph, a spelling error, a whole paragraph, a new paragraph.
  const date = placeOf(content, "third quarter");
  const budget = placeOf(content, "$48,000");
  const made = await w.suggest([
    { place: date, old: "by the end of the third quarter", new: "by September 30", reason: "You gave a date." },
    { place: budget, old: "", new: "Parking is free for the first two months." },
    { place: date, old: "words that are not there", new: "x" },
    { place: "999", old: "a", new: "b" },
  ]);
  assert.deepEqual(made.map((r) => Boolean(r.state)), [true, true, false, false]);
  assert.match(made[2].error, /not found/);
  const [quarter, parking] = made;
  assert.deepEqual([quarter.old, quarter.new], ["by the end of the third quarter", "by September 30"]);
  assert.equal((await w.read()).content, before, "the companion reads the text without the open suggestions");
  assert.deepEqual((await w.call("status", { list: [quarter, parking] })).map((s) => s.state), ["open", "open"]);
  assert.equal(await w.call("show", { s: quarter }), true);
  assert.match(await w.doc("return Api.GetDocument().GetRangeBySelect().GetText()"), /September 30/);

  // A new request for the same place replaces the open one, with the old content of the file.
  const [october] = await w.suggest([{ place: date, old: "September 30", new: "October 15" }]);
  assert.equal(quarter.state, "withdrawn");
  assert.deepEqual([october.old, october.new], ["by the end of the third quarter", "by October 15"]);

  // Deny a new paragraph: no empty paragraph stays.
  const count = "return Api.GetDocument().GetAllParagraphs().length";
  const withNew = await w.doc(count);
  assert.equal((await w.decide(parking, "denied")).state, "denied");
  assert.equal(await w.doc(count), withNew - 1);
  assert.equal((await w.read()).content, before);

  // Approve a new paragraph, then the date with words that the owner typed inside.
  const [again] = await w.suggest([{ place: budget, old: "", new: "Parking is free." }]);
  assert.equal((await w.decide(again, "approved")).state, "approved");
  assert.match((await w.read()).content, /Parking is free\./);
  await w.doc(`const r = Api.GetDocument().Search("October", true)[0]; r.Select(); Api.GetDocument().MoveCursorRight(1, false); return 1`);
  await w.page.mouse.move(700, 400);
  await w.doc(`Api.GetDocument().EnterText(" late"); return 1`);
  assert.equal((await w.decide(october, "approved")).state, "approved");
  const after = (await w.read()).content;
  assert.match(after, /by October late 15/);
  assert.doesNotMatch(after, /third quarter/);

  // The owner decides in the document itself.
  const name = placeOf(after, "$48,000");
  const [self] = await w.suggest([{ place: name, old: "$48,000", new: "$50,000" }]);
  await w.call("show", { s: self });
  await w.page.evaluate(() => new Promise((r) => bridge.Asc.plugin.executeMethod("AcceptReviewChanges", [false], r)));
  assert.equal((await w.call("status", { list: [self] }))[0].state, "approved");
  self.state = "approved";
  const [self2] = await w.suggest([{ place: name, old: "$50,000", new: "$52,000" }]);
  await w.call("show", { s: self2 });
  await w.page.evaluate(() => new Promise((r) => bridge.Asc.plugin.executeMethod("RejectReviewChanges", [false], r)));
  assert.equal((await w.call("status", { list: [self2] }))[0].state, "denied");
  self2.state = "denied";
  for (const s of [self, self2]) await w.call("clean", { s });
  // The owner rejects a new paragraph in the document: the empty paragraph goes away too.
  const alone = await w.doc(count);
  const [self3] = await w.suggest([{ place: name, old: "", new: "One more line." }]);
  await w.call("show", { s: self3 });
  await w.page.evaluate(() => new Promise((r) => bridge.Asc.plugin.executeMethod("RejectReviewChanges", [false], r)));
  assert.equal((await w.call("status", { list: [self3] }))[0].state, "denied");
  self3.state = "denied";
  await w.call("clean", { s: self3 });
  assert.equal(await w.doc(count), alone, "no empty paragraph is left");

  // Several new paragraphs at one place keep their order, also with a second request before the decision.
  const lines = ["Timeline", "September 23: boxes arrive.", "September 30: move day.", "October 14: keys returned."];
  const section = await w.suggest([{ place: name, old: "", new: lines[0], format: { style: "Heading 2" } }, ...lines.slice(1, 3).map((l) => ({ place: name, old: "", new: l }))]);
  section.push(...(await w.suggest([{ place: name, old: "", new: lines[3] }])));
  const inOrder = async () => (await w.read()).content.split("\n").map((l) => l.replace(/^\[[^\]]+\] /, "")).filter((l) => lines.some((x) => l.endsWith(x)));
  for (const i of [2, 0, 3, 1]) assert.equal((await w.decide(section[i], "approved")).state, "approved");
  assert.deepEqual(await inOrder(), ["(Heading 2) Timeline", ...lines.slice(1)]);
  assert.match((await w.suggest([{ place: name, old: "", new: "x", format: { style: "No such style" } }]))[0].error, /no style/);
  for (const l of lines) {
    const [s] = await w.suggest([{ place: placeOf((await w.read()).content, l), old: l, new: "" }]);
    assert.equal((await w.decide(s, "approved")).state, "approved");
  }
  assert.equal(await w.doc(count), alone);

  // A suggestion stays after a close, also when the owner has "Track changes" on.
  const [keep] = await w.suggest([{ place: name, old: "$50,000", new: "$51,000" }]);
  await w.close();
  let xml = part("brief.docx", "word/document.xml");
  assert.deepEqual([...new Set([...xml.matchAll(/w:author="([^"]+)"/g)].map((m) => m[1]))], [author], "only the open suggestion is a tracked change, by the companion");
  // The editor also writes a mark around an empty run. It goes away with the decision.
  const marked = [...xml.matchAll(/<w:(ins|del) [^>]*>(.*?)<\/w:\1>/gs)].filter((m) => /<w:(t|delText)\b/.test(m[2])).map((m) => m[1]);
  assert.deepEqual(marked, ["del", "ins"]);
  w = await open("brief.docx");
  assert.equal((await w.call("status", { list: [keep] }))[0].state, "open");
  await w.doc("Api.GetDocument().SetTrackRevisions(true); return 1");
  assert.equal((await w.decide(keep, "approved")).state, "approved");
  assert.equal(await w.doc("return Api.GetDocument().IsTrackRevisions()"), true);
  await w.doc("Api.GetDocument().SetTrackRevisions(false); return 1");

  // Delete a whole paragraph, then a change in the selection only.
  const now = (await w.read()).content;
  const park = placeOf(now, "Parking is free.");
  const [gone] = await w.suggest([{ place: park, old: "Parking is free.", new: "" }]);
  const n = await w.doc(count);
  assert.equal((await w.decide(gone, "approved")).state, "approved");
  assert.equal(await w.doc(count), n - 1, "the paragraph is gone");
  await w.doc(`Api.GetDocument().Search("by October late 15", true)[0].Select(); return 1`);
  await sleep(300);
  const selection = await w.call("selection", {});
  assert.deepEqual([selection.text, selection.places.length], ["by October late 15", 1]);
  const limited = await w.suggest([
    { place: selection.places[0], old: "by October late 15", new: "in October" },
    { place: name, old: "$51,000", new: "$1" },
    { place: selection.places[0], old: "", new: "More." },
  ], selection);
  assert.deepEqual(limited.map((r) => Boolean(r.state)), [true, false, false], "only the selected text can change");
  assert.equal((await w.decide(limited[0], "approved")).state, "approved");
  await w.close();
  xml = part("brief.docx", "word/document.xml");
  assert.doesNotMatch(xml, /<w:(ins|del) /, "no tracked change is left in the saved file");
  assert.doesNotMatch(xml, /JoshuChange_/, "no bookmark is left");
  const bold = /<w:r>(?:(?!<\/w:r>).)*<w:b\b(?:(?!<\/w:r>).)*\$51,000/s;
  assert.match(xml, bold, "the approved amount is bold, as the old one was");
};

// A first draft in a blank Word file (change office-new-files): the first line of the draft is the first line of the file.
tests.blank = async () => {
  const put = (file) => fs.copyFileSync(new URL("../arozos/new-files/Word document.docx", import.meta.url), path.join(dev.desktop, file));
  put("blank.docx");
  let w = await open("blank.docx");
  const all = () => w.doc(`return Api.GetDocument().GetAllParagraphs().map((p) => (p.GetStyle() ? p.GetStyle().GetName() : "") + "|" + p.GetText().trim()).join("\\n")`);
  const blank = await all();
  const first = await w.read();
  assert.equal(first.content, "");
  const [, place] = /the place (\S+),/.exec(first.note);
  const lines = [["Office move", "Title"], ["We move on September 30."], ["Movers", "Heading 1"], ["Book them by August."], ["Internet", "Heading 1"], ["Order the line now."]];
  const draft = lines.map(([text, style]) => ({ place, old: "", new: text, format: style && { style } }));
  const check = async () => {
    const got = (await all()).split("\n").map((l) => l.split("|"));
    assert.deepEqual(got.map(([, text]) => text), [...lines.map(([text]) => text), ""]);
    for (const [i, [, style]] of lines.entries()) if (style) assert.equal(got[i][0], style);
  };

  // Deny all: the file is blank again, and the companion can read and write it.
  for (const s of await w.suggest(draft)) assert.equal((await w.decide(s, "denied")).state, "denied");
  assert.equal(await all(), blank);
  assert.equal((await w.read()).note, first.note);

  // Two requests before the decision, and Approve all. Then Undo of all.
  const made = [...(await w.suggest(draft.slice(0, 4))), ...(await w.suggest(draft.slice(4)))];
  assert.ok(made.every((s) => s.state === "open"), JSON.stringify(made));
  for (const s of made) assert.equal((await w.decide(s, "approved")).state, "approved");
  await check();
  for (const s of [...made].reverse()) assert.equal((await w.undo(s)).state, "undone");
  assert.equal((await all()).split("\n").length, 1);

  // The window closed before the editor had the draft: the next open makes it again, above the empty paragraph.
  const lost = await w.suggest(draft);
  await w.page.close();
  await sleep(1_000);
  put("blank 2.docx");
  w = await open("blank 2.docx");
  assert.deepEqual(await w.call("restore", { list: lost }), []);
  for (const s of lost) assert.equal((await w.decide(s, "approved")).state, "approved");
  await check();
  assert.ok((await w.call("restore", { list: lost })).every((s) => s.state === "approved"), "an approved draft is not made two times");
  await check();
  await w.close();
};

tests.cell = async () => {
  reset("xlsx", "budget.xlsx");
  const styles = (xml) => Object.fromEntries([...xml.matchAll(/<c r="([A-Z]+\d+)"(?: s="(\d+)")?/g)].map((m) => [m[1], m[2]]));
  let w = await open("budget.xlsx");
  const before = await w.read();
  assert.match(before.content, /B5: =SUM\(B2:B3\) \[\$36,000\]/);
  assert.deepEqual(before.sheets, ["Budget (A1:D5)", "Notes (A1)"]);
  assert.match((await w.read({ sheet: "Budget", range: "D2:D3" })).content, /^D2: =C2-B2 \[\$400\]\nD3: /);
  assert.match((await w.read({ sheet: "Nothing" })).note, /no sheet/);

  const made = await w.suggest([
    { place: "Budget!B5", old: "=SUM(B2:B3)", new: "=SUM(B2:B4)", reason: "Row 4 was missing." },
    { place: "Budget!D4", old: "0", new: "=C4-B4" },
    { place: "Budget!E2:E5", new: "=D2/$B$5" },
    { place: "Budget!C2:C3", new: [["9500"], ["26000"]] },
    { place: "Budget!B5", old: "=SUM(B1:B9)", new: "1" },
    { place: "Budget!B5:B6", new: [["1"]] },
    { place: "B5", new: "1" },
  ]);
  assert.deepEqual(made.map((r) => Boolean(r.state)), [true, true, true, true, false, false, false]);
  assert.match(made[4].error, /the cell holds "=SUM\(B2:B3\)"/);
  const [total, diff, share, values] = made;
  assert.equal(total.place, "Budget, B5");
  assert.equal(share.new, "E2: =D2/$B$5\nE3: =D3/$B$5\nE4: =D4/$B$5\nE5: =D5/$B$5");
  assert.equal((await w.read()).content, before.content, "a suggestion does not change the file");
  assert.equal(await w.page.evaluate(() => window.state.dirty), false);
  assert.equal(await w.call("show", { s: share }), true);
  assert.equal((await w.call("selection", {})).range, "E2:E5");
  const url = await w.copy();
  assert.match(url, /^http/, "the editor gives a copy for the formula results");

  // Deny changes nothing. A second suggestion for a cell replaces the first one.
  assert.equal((await w.decide(values, "denied")).state, "denied");
  const [second] = await w.suggest([{ place: "Budget!D4", new: "=B4-C4" }]);
  assert.equal(diff.state, "withdrawn");
  assert.equal((await w.decide(second, "denied")).state, "denied");
  const [third] = await w.suggest([{ place: "Budget!D4", new: "=C4-B4" }]);

  assert.equal((await w.decide(total, "approved")).state, "approved");
  assert.equal((await w.decide(share, "approved")).state, "approved");
  assert.match((await w.read()).content, /B5: =SUM\(B2:B4\) \[\$50,000\]/);
  // The owner changed the cell after the suggestion.
  await w.doc(`Api.GetActiveSheet().GetRange("D4").SetValue("7"); return 1`);
  const refused = await w.decide(third, "approved");
  assert.deepEqual([refused.state, refused.note], ["refused", "D4 changed after the suggestion. It now holds $7."]);

  // The owner has a cell open, with text in it.
  const [name] = await w.suggest([{ place: "Budget!A2", old: "Movers", new: "Moving company" }]);
  await w.doc(`Api.GetActiveSheet().GetRange("A7").Select(); return 1`);
  const frame = w.page.frames().find((f) => /spreadsheeteditor/.test(f.url()));
  await frame.locator("#editor_sdk").click({ position: { x: 400, y: 400 } });
  await w.page.keyboard.type("typed by the owner");
  assert.equal((await w.decide(name, "approved")).state, "approved");
  const all = (await w.read()).content;
  assert.match(all, /A2: Moving company/);
  assert.match(all, /typed by the owner/);

  // The owner still types in the cell of the suggestion, and then a cell moves because of a new row.
  const [busy] = await w.suggest([{ place: "Budget!A4", old: "Network", new: "Network and Wi-Fi" }]);
  await w.call("show", { s: busy });
  await w.page.keyboard.type("Cabling");
  assert.equal((await w.decide(busy, "approved")).state, "refused");
  assert.match((await w.read()).content, /A4: Cabling/);
  await w.doc(`Api.GetActiveSheet().GetRange("D4").SetValue("0"); return 1`);
  const [moved] = await w.suggest([{ place: "Budget!D4", old: "0", new: "=C4-B4" }]);
  await w.doc(`Api.GetActiveSheet().GetRange("A4:H4").Insert("down"); return 1`);
  const shifted = (await w.read()).content;
  assert.match(shifted, /A5: Cabling/);
  assert.equal((await w.decide(moved, "approved")).state, "refused");
  assert.equal((await w.read()).content, shifted, "no cell changes");
  await w.doc(`Api.GetActiveSheet().GetRange("A4:H4").Delete("up"); return 1`);

  // Only the selected cells can change.
  await w.doc(`Api.GetActiveSheet().GetRange("B2:C3").Select(); return 1`);
  const selection = await w.call("selection", {});
  assert.deepEqual([selection.label, selection.range], ["Budget, B2:C3", "B2:C3"]);
  const limited = await w.suggest([{ place: "Budget!B2", new: "9100" }, { place: "Budget!B4", new: "1" }], selection);
  assert.deepEqual(limited.map((r) => Boolean(r.state)), [true, false]);
  assert.equal((await w.decide(limited[0], "approved")).state, "approved");

  const old = styles(part("budget.xlsx", "xl/worksheets/sheet1.xml"));
  await w.close();
  const xml = part("budget.xlsx", "xl/worksheets/sheet1.xml");
  assert.match(xml, /<c r="B5"[^>]*><f>SUM\(B2:B4\)<\/f>/);
  assert.match(xml, /<c r="E3"[^>]*><f>D3\/\$B\$5<\/f>/);
  const look = (cell) => execFileSync("python3", ["-I", "-c", `
import sys
import zipfile, re
z = zipfile.ZipFile(sys.argv[1]); s = z.read("xl/styles.xml").decode(); x = z.read("xl/worksheets/sheet1.xml").decode()
i = int(re.search('<c r="%s"[^>]* s="(\\\\d+)"' % sys.argv[2], x).group(1))
xf = re.findall(r"<xf [^>]*>", re.search(r"<cellXfs.*?</cellXfs>", s, re.S).group(0))[i]
fmt = re.search(r'numFmtId="(\\d+)"', xf).group(1); m = re.search(r'numFmtId="%s" formatCode="([^"]+)"' % fmt, s)
print(m.group(1) if m else fmt)`, path.join(dev.desktop, "budget.xlsx"), cell], { encoding: "utf8" }).trim();
  assert.match(look("B5"), /\$/, "the approved cell keeps its number format");
  assert.ok(old.B5);
};

tests.slide = async () => {
  reset("pptx", "plan.pptx");
  let w = await open("plan.pptx");
  const before = await w.read();
  assert.equal(before.slides, 2);
  const made = await w.suggest([
    { place: "1.2", old: "$48,000", new: "$50,000" },
    { place: "1.3", old: "by the end of the third quarter", new: "by September 30" },
    { place: "2.1", old: "and and", new: "and" },
    { place: "1.3", old: "", new: "Parking is free." },
    { place: "2.5", old: "TBD", new: "Alex" },
    { place: "1.2", old: "not there", new: "x" },
  ]);
  assert.deepEqual(made.map((r) => Boolean(r.state)), [true, true, true, true, true, false]);
  const [budget, date, twice, line, cellText] = made;
  assert.equal(budget.place, "Slide 1");
  assert.equal((await w.read()).content, before.content, "a suggestion does not change the file");
  assert.equal(await w.call("show", { s: twice }), true);
  assert.equal(await w.doc("return Api.GetPresentation().GetCurSlideIndex()"), 1);

  const [second] = await w.suggest([{ place: "1.3", old: "by the end of the third quarter", new: "by October 15" }]);
  assert.equal(date.state, "withdrawn");
  assert.equal((await w.decide(second, "denied")).state, "denied");
  for (const s of [budget, twice, line, cellText]) assert.deepEqual([(await w.decide(s, "approved")).state], ["approved"]);
  const after = (await w.read()).content;
  for (const text of ["The total budget is $50,000, which", "Risks and next steps", "Parking is free.", "Alex", "third quarter"]) assert.ok(after.includes(text), `${text} in\n${after}`);

  // Several new lines at one place keep their order, in any order of Approve.
  const at = placeOf(after, "Parking is free.");
  const list = await w.suggest(["First line.", "Second line.", "Third line."].map((l) => ({ place: at, old: "", new: l })));
  for (const i of [1, 0, 2]) assert.equal((await w.decide(list[i], "approved")).state, "approved");
  assert.match((await w.read()).content.replace(/\[[^\]]+\] (\([^)]*\) )?/g, ""), /Parking is free\.\nFirst line\.\nSecond line\.\nThird line\./);

  // Two suggestions in one paragraph: the second still fits after the first is approved.
  const p = placeOf(after, "$50,000");
  const two = await w.suggest([{ place: p, old: "movers", new: "the movers" }, { place: p, old: "network", new: "network setup" }]);
  assert.equal((await w.decide(two[0], "approved")).state, "approved");
  assert.equal((await w.decide(two[1], "approved")).state, "approved");
  // The owner moved the slide, and then changed the text.
  const [moved] = await w.suggest([{ place: placeOf(after, "Risks and next steps"), old: "next steps", new: "what is next" }]);
  await w.doc("const p = Api.GetPresentation(); p.GetSlideByIndex(1).MoveTo(0); return 1");
  assert.equal((await w.decide(moved, "approved")).state, "approved");
  const [gone] = await w.suggest([{ place: placeOf((await w.read()).content, "third quarter"), old: "third quarter", new: "fall" }]);
  await w.doc(`const x = Api.GetPresentation().GetSlideByIndex(1).GetAllDrawings(); for (const d of x) { const c = d.GetDocContent && d.GetDocContent(); for (let i = 0; c && i < c.GetElementsCount(); i++) { const e = c.GetElement(i); if (/third quarter/.test(e.GetText())) e.Delete(); } } return 1`);
  const refused = await w.decide(gone, "approved");
  assert.equal(refused.state, "refused");
  assert.match(refused.note, /changed after the suggestion/);

  await w.close();
  const text = [1, 2].map((n) => part("plan.pptx", `ppt/slides/slide${n}.xml`)).join("\n");
  assert.match(text, /\$50,000/);
  assert.match(text, /<a:rPr[^>]* b="1"[^>]*>(?:(?!<\/a:r>).)*<a:t>\$50,000/s, "the approved amount is bold, as the old one was");
  assert.doesNotMatch(text, /and and/);
  w = await open("plan.pptx");
  assert.match((await w.read()).content, /what is next/);
  await w.page.close();
};

const ok = async (w, s) => assert.deepEqual([(await w.decide(s, "approved")).state, Boolean(s.undo)], ["approved", true]);
const back = async (w, s) => { const r = await w.undo(s); assert.equal(r.state, "undone", r.note); };
const stays = async (w, s) => { const r = await w.undo(s); assert.equal(r.state, "approved"); assert.match(r.note, /changed after that/); };

/** Changes of the format, and Undo, in the three kinds of file. */
tests.format = async () => {
  // ---- Word
  reset("docx", "look.docx");
  let w = await open("look.docx");
  const full = () => w.doc(`const strip = (x) => { if (Array.isArray(x)) return x.map(strip); if (x && typeof x === "object") return Object.fromEntries(Object.entries(x).filter(([k]) => !/^(bFromDocument|footnotes|endnotes|changes)$/.test(k)).map(([k, v]) => [k, strip(v)])); return x; };
    return JSON.stringify(Api.GetDocument().GetAllParagraphs().map((p) => { const j = strip(JSON.parse(p.ToJSON())); const runs = []; for (const r of j.content.filter((r) => r.type === "run" && r.content.length)) { const key = JSON.stringify(r.rPr), last = runs[runs.length - 1]; if (last && last[0] === key) last[1] += r.content.join(""); else runs.push([key, r.content.join("")]); } return [p.GetStyle() ? p.GetStyle().GetName() : "Normal", p.GetJc(), runs]; }))`);
  const start = await full();
  const { content } = await w.read({ formats: true });
  assert.match(content, /"\$48,000" bold/);
  const budget = placeOf(content, "$48,000"), date = placeOf(content, "third quarter"), costs = placeOf(content, "Costs");
  const made = await w.suggest([
    { place: date, format: { style: "Heading 2" } },
    { place: budget, old: "total budget", format: { bold: true, color: "#C00000", size: 14, font: "Georgia", underline: true, italic: true, highlight: "yellow" } },
    { place: costs, format: { align: "center" } },
    { place: budget, old: "$48,000", format: { bold: true } },
    { place: budget, format: { fill: "#FFFFFF" } },
    { place: budget, format: { style: "Nothing" } },
  ]);
  assert.deepEqual(made.map((r) => Boolean(r.state)), [true, true, true, false, false, false], JSON.stringify(made));
  assert.match(made[3].error, /already has this format/);
  assert.match(made[4].error, /not possible in this kind of file/);
  assert.deepEqual(made[0].format, { old: "Normal text", new: "Heading 2" });
  assert.deepEqual([made[1].place, made[1].format.new], ['"total budget"', "Georgia, 14 pt, bold, italic, underlined, text color #C00000, yellow highlight"]);
  assert.deepEqual(made[2].format, { old: "Aligned left", new: "Centered" });
  assert.equal(await full(), start, "a suggestion for the format does not change the file");
  assert.deepEqual((await w.call("status", { list: made.slice(0, 3) })).map((s) => s.state), ["open", "open", "open"]);
  assert.equal(await w.call("show", { s: made[1] }), true);
  for (const s of made.slice(0, 3)) await ok(w, s);
  const look = (await w.read({ formats: true })).content;
  assert.match(look, /\(Heading 2\) The team will move/);
  assert.match(look, /"total budget" georgia, 14 pt, bold, italic, underlined, text color #C00000, yellow highlight/);
  assert.match(look, /\(Heading 2; centered\) Costs/);
  for (const s of [made[1], made[0], made[2]]) await back(w, s);
  assert.equal(await full(), start, "Undo puts back each format");

  // New words with a format, in one change, and Undo of words, also after another change in the paragraph.
  const [amount, both] = await w.suggest([{ place: budget, old: "The total budget is $48,000, which", new: "We spend $50,000, which" }, { place: date, old: "new office", new: "new building", format: { bold: true } }]);
  await ok(w, amount);
  await ok(w, both);
  assert.match((await w.read({ formats: true })).content, /"new building" bold/);
  const [later] = await w.suggest([{ place: budget, old: "network setup", new: "network" }]);
  await ok(w, later);
  await back(w, amount);
  await back(w, later);
  await back(w, both);
  assert.equal(await full(), start, "Undo puts back the words with their format");

  // Paragraphs: a new one and a removed one.
  const [line] = await w.suggest([{ place: budget, old: "", new: "Timeline", format: { style: "Heading 2", color: "#0000FF" } }]);
  await ok(w, line);
  assert.match((await w.read({ formats: true })).content, /\(Heading 2; text color #0000FF\) Timeline/);
  await back(w, line);
  const text = (await w.read()).content;
  for (const words of [/ The total budget.*/, / Office move: project brief/, / The main ris.*/, / Movers/].map((r) => r.exec(text)[0].trim().replace(/^\([^)]*\) /, ""))) {
    const [gone] = await w.suggest([{ place: placeOf((await w.read()).content, words), old: words, new: "" }]);
    assert.ok(gone.state, gone.error);
    await ok(w, gone);
    assert.ok(!(await w.read()).content.includes(words));
    await back(w, gone);
    assert.equal(await full(), start, `Undo brings back "${words}"`);
  }

  // The owner changed the place: their version stays.
  const [mine] = await w.suggest([{ place: placeOf((await w.read()).content, "Costs"), old: "Costs", new: "Prices" }]);
  await ok(w, mine);
  await w.doc(`const p = Api.GetDocument().GetAllParagraphs().find((p) => /Prices/.test(p.GetText())); p.AddText(" in dollars"); return 1`);
  await stays(w, mine);
  assert.match((await w.read()).content, /Prices in dollars/);
  const [mark] = await w.suggest([{ place: placeOf((await w.read()).content, "Prices"), format: { italic: true } }]);
  await ok(w, mark);
  await w.doc(`const p = Api.GetDocument().GetAllParagraphs().find((p) => /Prices/.test(p.GetText())); p.SetItalic(false); return 1`);
  await stays(w, mark);

  // Undo works after a close.
  const beforeClose = await full();
  const [kept] = await w.suggest([{ place: placeOf((await w.read()).content, "$48,000"), old: "$48,000", format: { color: "#C00000" } }]);
  const [word] = await w.suggest([{ place: placeOf((await w.read()).content, "third quarter"), old: "third quarter", new: "fall" }]);
  await ok(w, kept);
  await ok(w, word);
  await w.close();
  assert.doesNotMatch(part("look.docx", "word/document.xml"), /<w:(ins|del|rPrChange|pPrChange) /, "a change of the format is not a tracked change");
  w = await open("look.docx");
  await back(w, word);
  await back(w, kept);
  const words = (t) => JSON.parse(t).map(([style, jc, runs]) => [style, jc, runs.map((r) => r[1]).join("")]);
  assert.deepEqual(words(await full()), words(beforeClose));
  assert.match((await w.read({ formats: true })).content, /"\$48,000" bold[);]/);
  await w.page.close();

  // ---- Excel
  reset("xlsx", "look.xlsx");
  w = await open("look.xlsx");
  await w.doc(`const s = Api.GetActiveSheet(); s.GetRange("B3").SetAlignHorizontal("right"); s.GetRange("B4").SetBold(true); s.GetRange("F2").SetValue("9000"); s.GetRange("F3").SetValue("27000"); return 1`);
  const cells = () => w.doc(`const s = Api.GetActiveSheet(); const c = (x) => (x && x.GetRGB ? JSON.stringify(x.GetRGB()) : String(x)); return ["A1","A2","B2","B3","B4","B5","D2","F2","F3"].map((a) => { const r = s.GetRange(a), f = r.GetCharacters(1, 1).GetFont(); return [a, r.GetFormula(), r.GetText(), r.GetNumberFormat(), f.GetName(), f.GetSize(), !!f.GetBold(), !!f.GetItalic(), f.GetUnderline(), c(f.GetColor()), c(r.GetFillColor())].join("|"); }).join("\\n")`);
  const aligns = () => w.page.evaluate(() => { const e = [...document.querySelectorAll("iframe")].map((x) => x.contentWindow).find((x) => x.Asc?.editor).Asc.editor; return ["B2", "B3", "B4"].map((a) => { e.asc_findCell(a); return e.asc_getCellInfo().asc_getXfs().asc_getHorAlign(); }); });
  const first = await cells(), firstAligns = await aligns();
  assert.deepEqual(firstAligns, [null, 0, null]);
  assert.match((await w.read({ formats: true })).content, /B5: =SUM\(B2:B3\) \[\$36,000\] \{bold, number format/);
  const changes = await w.suggest([
    { place: "Budget!F2:F3", format: { number_format: "$#,##0" } },
    { place: "Budget!B2:B4", format: { align: "center", bold: true, fill: "#FFE699", color: "#C00000", italic: true, underline: true, size: 14, font: "Georgia" } },
    { place: "Budget!B5", old: "=SUM(B2:B3)", new: "=SUM(B2:B4)", format: { number_format: "0.00" } },
    { place: "Budget!D2", new: "12%" },
    { place: "Budget!B5", format: { bold: true } },
    { place: "Budget!A:A", format: { bold: true } },
    { place: "Budget!A1", format: { style: "Heading 1" } },
  ]);
  assert.deepEqual(changes.map((r) => Boolean(r.state)), [true, true, true, true, false, true, false], JSON.stringify(changes));
  assert.deepEqual([changes[0].place, changes[0].old, changes[0].new, changes[0].format], ["Budget, F2:F3", "", "", { old: "Shown as 9000", new: "Shown as $9,000" }]);
  assert.equal(changes[5].place, "Budget, A1:A5");
  assert.equal(await cells(), first);
  // The total is approved first. The format of the same cells still fits.
  const order = [changes[2], changes[0], changes[1], changes[3], changes[5]];
  for (const s of order) await ok(w, s);
  assert.deepEqual(await aligns(), [2, 2, 2]);
  assert.match(await cells(), /F2\|9000\|\$9,000\|/);
  assert.match(await cells(), /B5\|=SUM\(B2:B4\)\|50000\.00\|/);
  for (const s of order) await back(w, s);
  assert.equal(await cells(), first, "Undo puts back each cell");
  assert.deepEqual(await aligns(), firstAligns);
  const [typed, bold] = await w.suggest([{ place: "Budget!B5", new: "=SUM(B2:B4)" }, { place: "Budget!A2", format: { bold: true } }]);
  await ok(w, typed);
  await ok(w, bold);
  await w.doc(`const s = Api.GetActiveSheet(); s.GetRange("B5").SetValue("100"); s.GetRange("A2").SetBold(false); return 1`);
  await stays(w, typed);
  await stays(w, bold);
  const [later2] = await w.suggest([{ place: "Budget!F2:F3", format: { number_format: "$#,##0" } }]);
  await ok(w, later2);
  await w.close();
  w = await open("look.xlsx");
  await back(w, later2);
  assert.match(await cells(), /F2\|9000\|9000\|General/);
  await w.page.close();

  // ---- PowerPoint
  reset("pptx", "look.pptx");
  w = await open("look.pptx");
  const deck = () => w.doc(`const p = Api.GetPresentation(), out = []; for (let i = 0; i < p.GetSlidesCount(); i++) for (const d of p.GetSlideByIndex(i).GetAllDrawings()) { const c = d.GetDocContent && d.GetDocContent(); for (let k = 0; c && k < c.GetElementsCount(); k++) { const j = JSON.parse(c.GetElement(k).ToJSON()), runs = []; for (const r of j.content.filter((r) => r.type === "run" && r.content.length)) { const key = JSON.stringify(r.rPr), last = runs[runs.length - 1]; if (last && last[0] === key) last[1] += r.content.join(""); else runs.push([key, r.content.join("")]); } out.push([j.pPr, runs]); } } return JSON.stringify(out)`);
  const startDeck = await deck();
  const slides = (await w.read({ formats: true })).content;
  assert.match(slides, /"\$48,000" 28 pt, bold/);
  const p = placeOf(slides, "$48,000"), title = placeOf(slides, "Office move");
  const looks = await w.suggest([
    { place: p, old: "budget", format: { bold: true, color: "#C00000", size: 40, highlight: "yellow", underline: true, italic: true, font: "Georgia" } },
    { place: title, format: { align: "center", bold: true } },
    { place: p, old: "$48,000", new: "$50,000", format: { italic: true } },
    { place: p, old: "", new: "Parking is free.", format: { bold: true } },
    { place: placeOf(slides, "third quarter"), old: slides.split("\n").find((l) => l.includes("third quarter")).replace(/^\[[^\]]+\] (\([^)]*\) )?/, ""), new: "" },
    { place: title, format: { style: "Heading 1" } },
  ]);
  assert.deepEqual(looks.map((r) => Boolean(r.state)), [true, true, true, true, true, false], JSON.stringify(looks));
  assert.match(looks[0].place, /^Slide 1, "budget"$/);
  assert.equal(await deck(), startDeck);
  for (const s of looks.slice(0, 5)) await ok(w, s);
  const after = (await w.read({ formats: true })).content;
  assert.match(after, /"budget" georgia, 40 pt, bold, italic, underlined, text color #C00000, yellow highlight/);
  assert.match(after, /\(centered; bold\) Office move/);
  assert.match(after, /"\$50,000" 28 pt, bold, italic/);
  assert.match(after, /bold\) Parking is free\./);
  for (const s of [looks[4], looks[1], looks[3], looks[0], looks[2]]) await back(w, s);
  assert.equal(await deck(), startDeck, "Undo puts back each slide");
  const [changed] = await w.suggest([{ place: placeOf((await w.read()).content, "$48,000"), old: "$48,000", new: "$50,000" }]);
  await ok(w, changed);
  await w.doc(`const c = Api.GetPresentation().GetSlideByIndex(0).GetAllShapes()[1].GetDocContent().GetElement(0); for (let i = 0; i < c.GetElementsCount(); i++) { const r = c.GetElement(i); if (/50,000/.test(r.GetText())) { r.ClearContent(); r.AddText("$60,000"); } } return 1`);
  await stays(w, changed);
  await w.page.close();
};

/** A document of about 120 pages: the companion reads it in parts, and no call takes long. */
tests.long = async () => {
  reset("docx", "long.docx");
  const w = await open("long.docx");
  await w.doc(`const d = Api.GetDocument(); for (let i = 0; i < 900; i++) { const p = Api.CreateParagraph(); p.AddText("Paragraph " + i + ". " + "The provider confirms the date before the team moves the desks and the screens. ".repeat(5)); d.Push(p); } return 1`);
  await sleep(3000);
  let from, parts = 0, text = "", slowest = 0;
  do {
    const t = Date.now();
    const r = await w.read({ from });
    slowest = Math.max(slowest, Date.now() - t);
    assert.ok(r.content.length <= 20100);
    text += r.content; from = r.next_from; parts++;
  } while (from !== undefined);
  assert.match(text, /Paragraph 899\./);
  const t = Date.now();
  const [s] = await w.suggest([{ place: placeOf(text, "Paragraph 700."), old: "Paragraph 700.", new: "Part 700." }]);
  const made = Date.now() - t;
  const t2 = Date.now();
  assert.equal((await w.decide(s, "approved")).state, "approved");
  console.log(`long document: ${parts} parts, slowest read ${slowest} ms, suggest ${made} ms, approve ${Date.now() - t2} ms`);
  assert.ok(slowest < 5000 && made < 5000);
  await w.page.close();
};

let failed = 0;
for (const [name, run] of Object.entries(tests)) {
  if (only.length && !only.includes(name)) continue;
  try {
    await run();
    console.log(`PASS ${name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL ${name}\n${err.stack}`);
  }
}
await browser.close();
dev.stop();
process.exit(failed ? 1 : 0);
