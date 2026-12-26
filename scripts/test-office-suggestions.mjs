#!/usr/bin/env npx tsx
/**
 * Unit tests for change office-companion-edits: the save conflict check, the stored suggestions,
 * the counts, the formula results, and the relay between plugin joshu-office and an Office window.
 * The office bridge itself needs a real office editor: npm run test:office-bridge.
 *
 * Usage: npm run test:office-suggestions
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

const base = fs.mkdtempSync(path.join(tmpdir(), "office-suggestions-"));
const desk = path.join(base, "aroz", "files", "users", "owner", "Desktop");
fs.mkdirSync(desk, { recursive: true });
const state = path.join(base, "state");
Object.assign(process.env, {
  AROZ_DATA: path.join(base, "aroz"),
  JOSHU_AROZ_USER: "owner",
  JOSHU_OFFICE_JWT_SECRET: "test-office-secret",
  JOSHU_STATE_DIR: state,
  CUSTOMER_DOMAIN: "demo.box.example.com",
  PUBLIC_AROZ_PORT: "1", // nothing answers: no desktop session from the outside
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const put = (name, text) => fs.writeFileSync(path.join(desk, name), text);
const read = (name) => fs.readFileSync(path.join(desk, name), "utf8");

// The stand-in for the office editor: edited files under /cache/, and the document builder.
const edited = {};
let builder = async () => ({ error: -1 });
const editor = http.createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  if (req.url === "/docbuilder") return res.end(JSON.stringify(await builder(JSON.parse(raw))));
  const name = req.url.replace("/cache/", "");
  if (name in edited) res.end(edited[name]);
  else res.writeHead(404).end();
});
await new Promise((r) => editor.listen(0, "127.0.0.1", r));
const editorUrl = `http://127.0.0.1:${editor.address().port}`;
process.env.JOSHU_OFFICE_EDITOR_URL = editorUrl;

const { OfficeSuggestionStore, KEEP_AFTER_OPEN_DAYS, KEEP_AFTER_GONE_DAYS } = await import("../src/office/suggestions.js");
const { ownerCopyName } = await import("../src/office/sessions.js");
const { formulaScript, parseResults } = await import("../src/office/formulaResults.js");
const { registerOfficeRoutes } = await import("../src/office/routes.js");
const { readOfficeChangeMode } = await import("../src/office/changeMode.js");
const { readSafetySettings, writeSafetySettings } = await import("../src/safetySettings/store.js");
const { registerSafetySettingsRoutes } = await import("../src/safetySettings/routes.js");
const { SignJWT } = await import("jose");
const express = (await import("express")).default;

async function start(options = {}) {
  const app = express();
  const router = express.Router();
  router.use(express.json({ limit: "5mb" }));
  app.use("/joshu", router);
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  const apiBase = `http://127.0.0.1:${server.address().port}/joshu`;
  registerOfficeRoutes(router, {
    projectRoot: base,
    trustLocalhost: true,
    panelTimes: { ask: 400, reconnect: 200, watch: 50 },
    localApiBase: apiBase,
    ...options,
  });
  return { api: `${apiBase}/api/office`, stop: () => { server.closeAllConnections(); server.close(); } };
}
let { api, stop } = await start();

const post = async (route, body, headers = {}) => {
  const res = await fetch(`${api}/${route}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
};
const openFile = async (name) => (await fetch(`${api}/config?root=desktop&path=${encodeURIComponent(name)}`)).json();
async function callback(opened, status, content, filetype) {
  const name = `${Math.random().toString(36).slice(2)}.bin`;
  if (content !== undefined) edited[name] = content;
  const body = { key: opened.config.document.key, status, ...(content === undefined ? {} : { url: `${editorUrl}/cache/${name}`, filetype }) };
  const token = await new SignJWT(body).setProtectedHeader({ alg: "HS256" }).sign(new TextEncoder().encode("test-office-secret"));
  const res = await fetch(opened.config.editorConfig.callbackUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...body, token }) });
  return res.json();
}
/** An Office window: reads the event stream and answers each request with `reply`. */
async function openWindow(file, key, reply, id = Math.random().toString(36).slice(2).padEnd(12, "0")) {
  const stop = new AbortController();
  const res = await fetch(`${api}/events?root=desktop&path=${encodeURIComponent(file)}&panel=${id}&key=${key ?? ""}`, { signal: stop.signal });
  assert.equal(res.status, 200);
  const events = [];
  void (async () => {
    let buffer = "";
    for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const event = /^event: (.*)$/m.exec(frame)?.[1];
        if (!event) continue;
        const data = JSON.parse(/^data: (.*)$/m.exec(frame)[1]);
        events.push({ event, data });
        if (event === "ask" && reply) {
          const answer = await reply(data);
          if (answer) await post("answer", { panel: id, n: data.n, ...answer });
        }
      }
    }
  })().catch(() => {});
  const wait = async (event, ms = 1500) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(10)) {
      const hit = events.filter((e) => e.event === event).at(-1);
      if (hit) return hit.data;
    }
    return null;
  };
  return { id, events, wait, close: () => stop.abort() };
}

// ---------- Saves and other writers (requirement "No save replaces a change of another writer") ----------

// No other writer: each save goes to the file, and a reload during the session keeps the document key.
{
  put("budget.xlsx", "v1");
  const opened = await openFile("budget.xlsx");
  assert.equal(opened.panel, true);
  assert.deepEqual(await callback(opened, 1), { error: 0 });
  await callback(opened, 6, "v2", "xlsx");
  assert.equal(read("budget.xlsx"), "v2");
  const again = await openFile("budget.xlsx");
  assert.equal(again.key, opened.key, "a reload joins the open session after a save");
  await callback(opened, 2, "v3", "xlsx");
  assert.equal(read("budget.xlsx"), "v3");
  assert.notEqual((await openFile("budget.xlsx")).key, opened.key, "a closed session is not used again");
  assert.ok(!fs.readdirSync(desk).some((f) => f.includes("your version")), "no owner copy");
}
// The office editor refuses the key because it closes the session: the next open waits for the
// last save and gets a new key, also when the file did not change.
{
  put("again.docx", "v1");
  const opened = await openFile("again.docx");
  await callback(opened, 1);
  const reopen = async (key) => (await fetch(`${api}/config?root=desktop&path=again.docx&outdated=${key}`)).json();
  const waiting = reopen(opened.key);
  await sleep(250);
  await callback(opened, 2, "v2", "docx");
  const next = await waiting;
  assert.notEqual(next.key, opened.key);
  assert.equal(read("again.docx"), "v2");
  const third = await reopen(next.key);
  assert.notEqual(third.key, next.key);
  await callback(third, 1);
  await callback(third, 2, "v3", "docx");
  assert.equal(read("again.docx"), "v3", "a save with the new key goes to the file");
  assert.equal(fs.existsSync(path.join(desk, "again (your version).docx")), false);
}

// Another writer: the file keeps its content, and all later saves go to one owner copy.
{
  const opened = await openFile("budget.xlsx");
  const window = await openWindow("budget.xlsx", opened.key);
  await callback(opened, 1);
  put("budget.xlsx", "from the worker");
  put("budget (your version).xlsx", "an older copy");
  assert.deepEqual(await window.wait("changed"), { ownerCopy: "budget (your version 2).xlsx" }, "the window hears it at once, with the free name");
  await callback(opened, 6, "owner 1", "xlsx");
  await callback(opened, 2, "owner 2", "xlsx");
  assert.equal(read("budget.xlsx"), "from the worker");
  assert.equal(read("budget (your version 2).xlsx"), "owner 2");
  assert.equal(read("budget (your version).xlsx"), "an older copy");
  const fresh = await openFile("budget.xlsx");
  assert.notEqual(fresh.key, opened.key, "a new open shows the version of the worker");
  window.close();
}
// Another writer, with no open window and a .csv file: the save itself finds it. The check survives a restart.
{
  put("leads.csv", "a,b\n");
  const opened = await openFile("leads.csv");
  assert.equal(opened.panel, false, "no Office panel for a CSV file");
  assert.equal(opened.config.editorConfig.plugins, undefined);
  put("leads.csv", "a,b\n1,2\n");
  stop();
  ({ api, stop } = await start());
  opened.config.editorConfig.callbackUrl = opened.config.editorConfig.callbackUrl.replace(/^.*\/api\/office/, api);
  await callback(opened, 2, "a,b\n3,4\n", "csv");
  assert.equal(read("leads.csv"), "a,b\n1,2\n");
  assert.equal(read("leads (your version).csv"), "a,b\n3,4\n");
  assert.equal(ownerCopyName(path.join(desk, "leads.csv")), "leads (your version 2).csv");
}
// The phone gets no bridge; a Word file on a computer gets it in the signed config.
{
  put("brief.docx", "brief");
  const mobile = await (await fetch(`${api}/config?root=desktop&path=brief.docx&type=mobile`)).json();
  assert.equal(mobile.panel, false);
  assert.equal(mobile.config.editorConfig.plugins, undefined);
  const { config } = await openFile("brief.docx");
  assert.equal(config.editorConfig.plugins.autostart.length, 1);
  assert.match(config.editorConfig.plugins.pluginsData[0], /^http:\/\/127\.0\.0\.1:\d+\/office-app\/bridge\/config\.json$/);
}

// ---------- The stored suggestions ----------

const suggestion = (id, extra = {}) => ({ id, place: "Budget, B5", old: "a", new: "b", reason: "", state: "open", target: {}, createdAt: "2026-12-12T09:00:00Z", ...extra });
{
  const store = new OfficeSuggestionStore(path.join(base, "store"));
  const file = path.join(desk, "plan.pptx");
  put("plan.pptx", "plan");
  store.open(file);
  store.add(file, [suggestion("s1"), suggestion("s2")]);
  assert.equal(store.list(file).length, 2);
  assert.equal(store.decide(file, "s1", "approved"), true);
  assert.deepEqual([store.list(file)[0].state, store.list(file)[0].decision], ["open", "approved"], "the decision is stored before the bridge applies it");
  assert.equal(store.finish(file, "s1", "undone"), false, "only an approved suggestion can be undone");
  assert.equal(store.finish(file, "s1", "approved", { undo: [{ k: "text" }] }).id, "s1");
  assert.deepEqual(store.list(file)[0].undo, [{ k: "text" }]);
  assert.equal(store.finish(file, "s1", "denied"), false, "a decided suggestion does not change");
  assert.equal(store.decide(file, "nobody", "approved"), false);
  assert.equal(store.finish(file, "s1", "undone").id, "s1");
  assert.deepEqual([store.list(file)[0].state, store.list(file)[0].undo], ["undone", undefined], "the old version is in the file again, so its data goes away");

  // A renamed file keeps its suggestions, also after a save. A copy of a file does not take them.
  put("plan.pptx", "plan saved");
  store.saved(file);
  put("a copy.pptx", "plan saved");
  assert.deepEqual(store.open(path.join(desk, "a copy.pptx")), []);
  fs.renameSync(file, path.join(desk, "plan 2027.pptx"));
  const moved = path.join(desk, "plan 2027.pptx");
  assert.deepEqual(store.open(moved).map((s) => [s.id, s.state]), [["s1", "undone"], ["s2", "open"]]);
  assert.deepEqual(store.list(file), []);

  // Clean up: 90 days after the last open, or 30 days after the file is gone.
  const day = 24 * 3600_000;
  const at = (days) => new Date(Date.now() + days * day);
  store.cleanUp(at(KEEP_AFTER_OPEN_DAYS - 1));
  assert.equal(store.list(moved).length, 2);
  fs.rmSync(moved);
  store.cleanUp(at(1));
  store.cleanUp(at(KEEP_AFTER_GONE_DAYS));
  assert.equal(store.list(moved).length, 2, "still there 29 days after the file went away");
  store.cleanUp(at(KEEP_AFTER_GONE_DAYS + 2));
  assert.equal(store.list(moved).length, 0);
  put("old.docx", "old");
  store.add(path.join(desk, "old.docx"), [suggestion("s3")]);
  store.cleanUp(at(KEEP_AFTER_OPEN_DAYS + 1));
  assert.equal(store.list(path.join(desk, "old.docx")).length, 0);

  // Only the last 50 decided suggestions stay; open ones always stay.
  put("long.docx", "long");
  const long = path.join(desk, "long.docx");
  store.add(long, [suggestion("keep"), ...Array.from({ length: 60 }, (_, i) => suggestion(`d${i}`, { state: "denied" }))]);
  assert.deepEqual([store.list(long).length, store.list(long)[0].id, store.list(long).at(-1).id], [51, "keep", "d59"]);
}

// ---------- The relay of the tools ----------

const tool = (name, panel, args = {}, headers) => post("tool", { tool: name, panel, args }, headers);
{
  const opened = await openFile("brief.docx");
  const window = await openWindow("brief.docx", opened.key, ({ op, args }) => {
    if (op === "read") return { result: { paragraphs: ["hello"] } };
    if (op !== "suggest") return { error: "unknown operation" };
    return { result: { results: args.changes.map((c) => (c.old === "missing" ? { id: c.id, ok: false, error: "not found" } : { id: c.id, ok: true, suggestion: { place: "Paragraph 2", old: c.old, new: c.new, reason: c.reason, target: {} } })) } };
  });
  assert.deepEqual(await window.wait("suggestions"), { suggestions: [] });
  const got = await tool("read", window.id);
  assert.deepEqual(got.body, { ok: true, file: "brief.docx", paragraphs: ["hello"] });
  const made = await tool("suggest", window.id, { changes: [{ old: "x", new: "y", reason: "why" }, { old: "missing", new: "z" }] });
  assert.deepEqual(made.body.results, [{ change: 1, made: true, place: "Paragraph 2" }, { change: 2, made: false, error: "not found" }]);
  await sleep(50);
  const listed = (await window.wait("suggestions")).suggestions;
  assert.deepEqual(listed.map((s) => [s.old, s.new, s.reason, s.state]), [["x", "y", "why", "open"]], "the window gets the list");

  assert.equal((await tool("suggest", window.id, { changes: [] })).body.ok, false);
  assert.equal((await tool("suggest", window.id, { changes: Array(41).fill({ old: "x", new: "y" }) })).body.ok, false);
  assert.equal((await tool("decide", window.id, { id: listed[0].id })).status, 400, "there is no tool for a decision");
  const outside = await tool("read", window.id, {}, { "X-Forwarded-For": "203.0.113.9" });
  assert.equal(outside.status, 403, "the tools answer only on localhost");
  assert.equal((await post("answer", { panel: "another0000", n: "x", result: {} })).status, 404);

  // The decision is stored first, then the state; the next open of the file gives both.
  const id = listed[0].id;
  const place = { root: "desktop", path: "brief.docx", id };
  assert.deepEqual(await post("suggestions/decide", { ...place, decision: "approved" }), { status: 200, body: { ok: true } });
  const second = await openWindow("brief.docx", opened.key);
  assert.equal((await second.wait("suggestions")).suggestions[0].decision, "approved");
  second.close();
  assert.equal((await post("suggestions/decide", { ...place, decision: "maybe" })).status, 400);
  assert.equal((await post("suggestions/finish", { ...place, state: "open" })).status, 400);
  assert.equal((await post("suggestions/finish", { ...place, state: "approved" })).status, 200);
  assert.equal((await post("suggestions/finish", { ...place, state: "denied" })).status, 409);

  window.close();
  await sleep(50);
  assert.match((await tool("read", window.id)).body.error, /not open in Office/, "a closed window");
  assert.match((await tool("read", "nosuchpanel1")).body.error, /not open in Office/);
}
// A window that does not answer in time: the tool says so, and a late answer is still stored.
{
  let late;
  const window = await openWindow("brief.docx", "", (ask) => { late = ask; return null; });
  const result = await tool("suggest", window.id, { changes: [{ old: "x", new: "late" }] });
  assert.match(result.body.error, /did not answer in time/);
  await post("answer", { panel: window.id, n: late.n, result: { results: [{ id: late.args.changes[0].id, ok: true, suggestion: { place: "p", old: "x", new: "late", reason: "", target: {} } }] } });
  await sleep(50);
  assert.equal(window.events.filter((e) => e.event === "suggestions").at(-1).data.suggestions.at(-1).new, "late");
  window.close();
}

// ---------- The setting "Changes in Office" ----------
{
  const answer = ({ args }) => ({ result: { results: args.changes.map((c) => ({ id: c.id, ok: true, suggestion: { place: "Paragraph 2", old: c.old ?? "", new: c.new ?? "", format: c.format && { old: "Normal text", new: "Heading 2" }, reason: "", target: {} } })) } });
  const window = await openWindow("brief.docx", "", answer);
  const other = await openWindow("budget.xlsx", "");
  assert.deepEqual(await other.wait("setting"), { changes: "ask" }, "the owner is asked until they change it");
  assert.equal((await post("setting", { changes: "maybe" })).status, 400);
  assert.equal((await post("setting", { changes: "apply" })).status, 200);
  await sleep(50);
  assert.deepEqual(await other.wait("setting"), { changes: "apply" }, "the windows of other files follow");
  assert.equal(readOfficeChangeMode(base), "apply");

  // The tool answers after the panel made the changes, and says which ones are in the file.
  const asked = tool("suggest", window.id, { changes: [{ old: "x", new: "made" }, { old: "y", new: "refused" }, { format: { style: "Heading 2" } }] });
  let list;
  for (let i = 0; i < 50 && !(list?.length >= 3); i++) {
    await sleep(20);
    list = (await window.wait("suggestions")).suggestions.filter((s) => s.auto === window.id);
  }
  assert.deepEqual(list.map((s) => s.decision), ["approved", "approved", "approved"], "the panel makes them without a click");
  const place = (i) => ({ root: "desktop", path: "brief.docx", id: list[i].id });
  await post("suggestions/finish", { ...place(0), state: "approved", undo: [{ k: "text" }] });
  await post("suggestions/finish", { ...place(1), state: "refused", note: "This text changed." });
  await post("suggestions/finish", { ...place(2), state: "approved", undo: [{ k: "format" }] });
  const { body } = await asked;
  assert.deepEqual(body.results.map((r) => [r.made, r.error]), [[true, undefined], [false, "This text changed."], [true, undefined]]);
  assert.match(body.note, /in the file now/);
  assert.equal((await post("suggestions/finish", { ...place(0), state: "undone" })).status, 200);
  assert.equal((await post("suggestions/finish", { ...place(1), state: "undone" })).status, 409);

  // The Safety app has the same setting, and a command of the companion on the box cannot change it.
  writeSafetySettings({ office: { changes: "off" } }, base);
  assert.equal(readSafetySettings(base).office.changes, "off");
  await sleep(50);
  assert.deepEqual(await window.wait("setting"), { changes: "off" }, "an open window follows the Safety app");
  const refused = (await tool("suggest", window.id, { changes: [{ old: "x", new: "y" }] })).body;
  assert.equal(refused.ok, false);
  assert.match(refused.error, /Safety app/);
  const app = express();
  app.use(express.json());
  registerSafetySettingsRoutes(app, { projectRoot: base });
  const safety = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  const put = await fetch(`http://127.0.0.1:${safety.address().port}/api/safety-settings`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ office: { changes: "apply" } }) });
  assert.equal(put.status, 403);
  safety.close();
  assert.equal(readOfficeChangeMode(base), "off");
  writeSafetySettings({ office: { changes: "ask" } }, base);
  writeSafetySettings({ office: { changes: "all" } }, base);
  assert.equal(readOfficeChangeMode(base), "ask", "an unknown value changes nothing");
  window.close();
  other.close();
}

// ---------- Only the owner decides ----------
{
  const routes = [["setting", { changes: "apply" }], ["answer", {}], ["suggestions/decide", { root: "desktop", path: "brief.docx", id: "x", decision: "approved" }], ["suggestions/finish", { root: "desktop", path: "brief.docx", id: "x", state: "approved" }], ["formula-results", {}]];
  const before = fs.readFileSync(path.join(state, "office", "suggestions", fs.readdirSync(path.join(state, "office", "suggestions"))[0]), "utf8");
  const internet = { Host: "demo.box.example.com", "X-Forwarded-For": "203.0.113.9" };
  for (const [route, body] of routes) assert.equal((await post(route, body, internet)).status, 401, `${route} from the internet`);
  assert.equal((await fetch(`${api}/events?root=desktop&path=brief.docx&panel=abcdefgh1234`, { headers: internet })).status, 401);
  // On a box, a localhost request can come from the companion, so it is not the owner either.
  stop();
  ({ api, stop } = await start({ trustLocalhost: undefined }));
  for (const [route, body] of routes) assert.equal((await post(route, body)).status, 401, `${route} from localhost`);
  assert.equal((await fetch(`${api}/events?root=desktop&path=brief.docx&panel=abcdefgh1234`)).status, 401);
  assert.equal(fs.readFileSync(path.join(state, "office", "suggestions", fs.readdirSync(path.join(state, "office", "suggestions"))[0]), "utf8"), before);
  stop();
  ({ api, stop } = await start());
}

// ---------- The results of suggested formulas ----------
{
  const changes = [{ id: "f1", sheet: "Budget", cells: [{ at: "B5", old: "=SUM(B2:B3)", new: "=SUM(B2:B4)" }] }, { id: "f2", sheet: "No \"such\" sheet", cells: [{ at: "A1", old: "", new: "=1/0" }] }];
  // The script runs against a small stand-in of the document builder API.
  const run = (script) => {
    const cells = { B5: "=SUM(B2:B3)" };
    const out = {};
    const shown = { "=SUM(B2:B3)": "$36,000", "=SUM(B2:B4)": "$50,000" };
    const cell = (store, at) => ({ SetValue: (v) => { store[at] = v; }, GetText: () => shown[store[at]] ?? store[at] });
    const Api = {
      GetSheet: (name) => (name === "Budget" ? { GetRange: (at) => cell(cells, at) } : null),
      AddSheet: () => {},
      GetActiveSheet: () => ({ GetRange: (at) => cell(out, at) }),
    };
    const builderApi = { OpenFile: (url) => { builderApi.url = url; }, SaveFile: () => {}, CloseFile: () => {} };
    new Function("Api", "builder", script)(Api, builderApi);
    assert.equal(cells.B5, "=SUM(B2:B3)", "the old formula is back before the next suggestion");
    return { url: builderApi.url, csv: Object.keys(out).sort().map((at) => `"${out[at].replace(/"/g, '""')}"`).join("\n") };
  };
  assert.deepEqual(parseResults(run(formulaScript("http://x/copy.xlsx", changes, "r1")).csv), { f1: ["$50,000"] }, "a sheet that is gone gives no result");

  edited["copy.xlsx"] = "copy of the open file";
  const seen = [];
  builder = async ({ url }) => {
    const { url: copyUrl, csv } = run(await (await fetch(url)).text());
    assert.equal(await (await fetch(copyUrl)).text(), "copy of the open file");
    seen.push(url, copyUrl);
    edited["out.csv"] = csv;
    return { end: true, urls: { "out.csv": `${editorUrl}/cache/out.csv` } };
  };
  const good = await post("formula-results", { copyUrl: `${editorUrl}/cache/copy.xlsx`, changes });
  assert.deepEqual(good, { status: 200, body: { results: { f1: ["$50,000"] } } });
  for (const url of seen) assert.equal((await fetch(url)).status, 404, "the copy and the script are gone after the call");
  builder = async () => ({ error: -4 });
  assert.equal((await post("formula-results", { copyUrl: `${editorUrl}/cache/copy.xlsx`, changes })).status, 502);
  assert.equal((await post("formula-results", { copyUrl: "https://evil.example/x.xlsx", changes })).status, 400);
}

// ---------- Counts without content ----------
{
  const lines = fs.readFileSync(path.join(state, "office", "use.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  for (const line of lines) assert.deepEqual(Object.keys(line).sort(), ["at", "kind", "type"]);
  const docx = lines.filter((l) => l.type === "docx").map((l) => l.kind);
  for (const kind of ["opened", "made", "approved", "applied", "undone"]) assert.ok(docx.includes(kind), kind);
  assert.doesNotMatch(JSON.stringify(lines), /brief|late|why/);
}

stop();
editor.close();
fs.rmSync(base, { recursive: true, force: true });
console.log("test-office-suggestions: ok");
process.exit(0);
