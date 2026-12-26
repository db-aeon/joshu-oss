#!/usr/bin/env npx tsx
/**
 * Unit tests for change office-new-files: the blank files, the routes for a new file and a new
 * name, the save after a rename, the file list, and the counts. The test stands in for the office
 * editor. The start page itself needs a real one: npm run test:office-panel -- start.
 *
 * Usage: npm run test:office-editor
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const base = fs.mkdtempSync(path.join(tmpdir(), "office-new-files-"));
const desk = path.join(base, "aroz", "files", "users", "owner", "Desktop");
fs.mkdirSync(path.join(desk, "joshu's files", "Projects"), { recursive: true });
const state = path.join(base, "state");

// The stand-in for the office editor: edited files under /cache/, and the command service.
const edited = {};
const commands = [];
let commandError = 0;
let duringDownload = async () => {};
const editor = http.createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  if (req.url === "/command") {
    commands.push(JSON.parse(raw));
    return res.end(JSON.stringify({ error: commandError }));
  }
  await duringDownload();
  const name = decodeURIComponent(req.url.replace("/cache/", ""));
  if (name in edited) res.end(edited[name]);
  else res.writeHead(404).end();
});
await new Promise((r) => editor.listen(0, "127.0.0.1", r));
const editorUrl = `http://127.0.0.1:${editor.address().port}`;
Object.assign(process.env, {
  AROZ_DATA: path.join(base, "aroz"),
  JOSHU_AROZ_USER: "owner",
  JOSHU_OFFICE_JWT_SECRET: "test-office-secret",
  JOSHU_OFFICE_EDITOR_URL: editorUrl,
  JOSHU_STATE_DIR: state,
  CUSTOMER_DOMAIN: "demo.box.example.com",
  PUBLIC_AROZ_PORT: "1", // nothing answers: no desktop session from the outside
});

const { registerOfficeRoutes } = await import("../src/office/routes.js");
const { cleanFileName, OfficeNewFiles } = await import("../src/office/newFiles.js");
const { OfficeSuggestionStore } = await import("../src/office/suggestions.js");
const { walkOfficeFiles, pageOfFiles, OfficeFileList, FILE_LIST_PAGE, FILE_LIST_MAX_DEPTH } = await import("../src/office/fileList.js");
const { JChatSessionIndex } = await import("../src/jchat/sessionIndex.js");
const { SignJWT, jwtVerify } = await import("jose");
const express = (await import("express")).default;
const secret = new TextEncoder().encode("test-office-secret");

const chats = new JChatSessionIndex(state);
async function start() {
  const app = express();
  const router = express.Router();
  router.use(express.json());
  app.use("/joshu", router);
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  const localApiBase = `http://127.0.0.1:${server.address().port}/joshu`;
  registerOfficeRoutes(router, { projectRoot: base, trustLocalhost: true, localApiBase, chats });
  return { api: `${localApiBase}/api/office`, stop: () => { server.closeAllConnections(); server.close(); } };
}
let { api, stop } = await start();

const abs = (name) => path.join(desk, name);
const names = () => fs.readdirSync(desk).filter((n) => n !== "joshu's files").sort();
const clean = () => names().forEach((n) => fs.rmSync(abs(n), { recursive: true }));
const read = (name) => fs.readFileSync(abs(name), "utf8");
const post = async (route, body, headers = {}) => {
  const res = await fetch(`${api}/${route}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
  return [res.status, await res.json()];
};
const get = async (route) => (await fetch(`${api}/${route}`)).json();
const open = (file, root = "desktop") => get(`config?root=${root}&path=${encodeURIComponent(file)}`);
const viaCaddy = { "X-Forwarded-For": "203.0.113.9" };
/** The office editor saves the open file. */
const save = async (opened, content, { status = 2, key = opened.key, filetype } = {}) => {
  edited.out = content;
  const body = { key, status, url: `${editorUrl}/cache/out`, ...(filetype ? { filetype } : {}) };
  const token = await new SignJWT(body).setProtectedHeader({ alg: "HS256" }).sign(secret);
  const res = await fetch(opened.config.editorConfig.callbackUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...body, token }) });
  return res.json();
};

// ---------- The blank files ----------
{
  const dir = path.join(repoRoot, "arozos", "new-files");
  assert.deepEqual(fs.readdirSync(dir).filter((n) => !n.startsWith(".")).sort(), ["Excel spreadsheet.xlsx", "PowerPoint presentation.pptx", "Word document.docx"]);
  const parts = { "Word document.docx": ["word/document.xml", "w:t"], "Excel spreadsheet.xlsx": ["xl/worksheets/sheet1.xml", "v"], "PowerPoint presentation.pptx": ["ppt/slides/slide1.xml", "a:t"] };
  for (const [name, [part, tag]] of Object.entries(parts)) {
    const zip = await JSZip.loadAsync(fs.readFileSync(path.join(dir, name)));
    const xml = await zip.file(part).async("string");
    assert.doesNotMatch(xml, new RegExp(`<${tag}[ >]`), `${name} has no text`);
  }

  // Each box start copies them to the menu "New" of the desktop, also on a box that was set up before.
  const template = path.join(base, "template");
  const data = path.join(base, "old-box");
  for (const d of [path.join(template, "web"), path.join(template, "system", "newitem"), path.join(data, "system", "newitem")]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(data, "system", "newitem", "Text Document.txt"), "");
  fs.cpSync(dir, path.join(template, "system", "newitem"), { recursive: true });
  const script = `set -euo pipefail; source "${path.join(repoRoot, "scripts/lib/arozos-desktop-shortcuts.sh")}"; sync_joshu_aroz_subservices_from_template "${template}" 2>/dev/null`;
  for (let i = 0; i < 2; i += 1) execFileSync("bash", ["-c", script], { env: { ...process.env, AROZ_DATA: data } });
  assert.deepEqual(fs.readdirSync(path.join(data, "system", "newitem")).filter((n) => !n.startsWith(".")).sort(), ["Excel spreadsheet.xlsx", "PowerPoint presentation.pptx", "Text Document.txt", "Word document.docx"]);
  const dockerfile = fs.readFileSync(path.join(repoRoot, "deploy", "Dockerfile"), "utf8");
  assert.equal(dockerfile.match(/^COPY arozos\/new-files \.\/arozos\/new-files$/gm).length, 2, "the template and the Joshu API both have the blank files");
  assert.match(dockerfile, /arozos\/new-files\/ \$\{AROZ_TEMPLATE\}\/system\/newitem\//);
}

// ---------- A new file ----------
{
  assert.deepEqual(await post("new", { kind: "document" }), [200, { root: "desktop", path: "Untitled document.docx" }]);
  assert.deepEqual(fs.readFileSync(abs("Untitled document.docx")), fs.readFileSync(path.join(repoRoot, "arozos/new-files/Word document.docx")));
  assert.ok(Date.now() - fs.statSync(abs("Untitled document.docx")).mtimeMs < 5_000, "the new file is the newest one in the list");
  assert.equal((await post("new", { kind: "spreadsheet" }))[1].path, "Untitled spreadsheet.xlsx");
  assert.equal((await post("new", { kind: "presentation" }))[1].path, "Untitled presentation.pptx");
  const opened = await open("Untitled document.docx");
  assert.deepEqual([opened.config.editorConfig.mode, opened.config.document.title, opened.panel], ["edit", "Untitled document.docx", true]);

  // A taken name: the next free number, and the taken file or folder does not change.
  fs.writeFileSync(abs("Untitled document.docx"), "my text");
  fs.mkdirSync(abs("Untitled document 2.docx"));
  assert.equal((await post("new", { kind: "document" }))[1].path, "Untitled document 3.docx");
  assert.equal(read("Untitled document.docx"), "my text");
  // Two requests at the same time give two files.
  const both = await Promise.all([post("new", { kind: "document" }), post("new", { kind: "document" })]);
  assert.deepEqual(both.map(([, b]) => b.path).sort(), ["Untitled document 4.docx", "Untitled document 5.docx"]);

  // No session, a wrong kind, and no office editor: no file.
  clean();
  assert.deepEqual(await post("new", { kind: "document" }, viaCaddy), [401, { error: "desktop_session_required" }]);
  assert.deepEqual(await post("new", { kind: "../../x" }), [400, { error: "invalid_kind" }]);
  assert.equal((await post("new", { kind: "constructor" }))[0], 400);
  delete process.env.JOSHU_OFFICE_JWT_SECRET;
  assert.deepEqual(await post("new", { kind: "document" }), [503, { error: "office_editor_off" }]);
  process.env.JOSHU_OFFICE_JWT_SECRET = "test-office-secret";
  assert.deepEqual(names(), []);
}

// ---------- An earlier file had the same name ----------
{
  const store = new OfficeSuggestionStore(state);
  const suggestion = { id: "s1", place: "1", old: "", new: "Title", reason: "", state: "open", target: {}, createdAt: new Date().toISOString() };
  await post("new", { kind: "document" });
  store.add(abs("Untitled document.docx"), [suggestion]);
  chats.add("chat-1", { id: "office-app", scope: "desktop:Untitled document.docx", label: "Untitled document.docx" });
  // The owner renames the file on the desktop, so the records of the box keep the old path.
  fs.renameSync(abs("Untitled document.docx"), abs("Letter.docx"));
  assert.equal((await post("new", { kind: "document" }))[1].path, "Untitled document.docx");
  assert.deepEqual(store.open(abs("Untitled document.docx")), [], "a new file has no office suggestion, also when it has the same bytes as the earlier one");
  assert.equal(chats.lastOfFile("office-app", "desktop:Untitled document.docx"), null, "and no chat");
  assert.deepEqual(store.open(abs("Letter.docx")).map((s) => s.id), ["s1"], "the earlier file keeps its office suggestions");
  clean();
}

// ---------- Names that the owner types ----------
assert.equal(cleanFileName("Plan 2027", ".docx"), "Plan 2027");
assert.equal(cleanFileName("Plan.DOCX", ".docx"), "Plan", "the file type is there one time only");
assert.equal(cleanFileName("Plan v1.2", ".docx"), "Plan v1.2");
assert.equal(cleanFileName('a/b\\c:d*e?"f"<g>|h', ".docx"), "a-b-c-d-e--f--g--h");
assert.equal(cleanFileName("../../etc/passwd", ".docx"), "-..-etc-passwd");
assert.equal(cleanFileName(" ..hidden ", ".docx"), "hidden");
for (const bad of ["", "   ", "...", ".docx"]) assert.equal(cleanFileName(bad, ".docx"), null);
assert.ok(Buffer.byteLength(cleanFileName("ü".repeat(400), ".docx")) <= 180);

// ---------- A new name for an open file ----------
{
  await post("new", { kind: "document" });
  const doc = await open("Untitled document.docx");
  await save(doc, "", { status: 1 });
  const store = new OfficeSuggestionStore(state);
  const suggestion = { id: "s2", place: "1", old: "", new: "Title", reason: "", state: "open", target: {}, createdAt: new Date().toISOString() };
  store.add(abs("Untitled document.docx"), [suggestion]);
  chats.add("chat-2", { id: "office-app", scope: "desktop:Untitled document.docx", label: "Untitled document.docx" });

  const rename = (body) => post("rename", { root: "desktop", path: "Untitled document.docx", key: doc.key, name: "Plan", ...body });
  assert.deepEqual(await rename({}), [200, { root: "desktop", path: "Plan.docx", title: true }]);
  const sent = commands.pop();
  assert.deepEqual([sent.c, sent.key, sent.meta], ["meta", doc.key, { title: "Plan.docx" }]);
  assert.deepEqual((await jwtVerify(sent.token, secret)).payload.meta, { title: "Plan.docx" }, "the command is signed");
  assert.deepEqual(store.list(abs("Plan.docx")).map((s) => s.id), ["s2"]);
  assert.equal(chats.lastOfFile("office-app", "desktop:Plan.docx"), "chat-2");

  // The save still has the link with the old name.
  assert.deepEqual(await save(doc, "Budget approved", { status: 6 }), { error: 0 });
  assert.deepEqual([names(), read("Plan.docx")], [["Plan.docx"], "Budget approved"], "no file with the old name comes back");
  assert.equal((await open("Plan.docx")).key, doc.key, "a reload joins the same editing session");

  // A rename while the box downloads the edited file.
  duringDownload = async () => {
    duringDownload = async () => {};
    await rename({ path: "Plan.docx", name: "Plan B" });
  };
  assert.deepEqual(await save(doc, "v2", { status: 6 }), { error: 0 });
  assert.deepEqual([names(), read("Plan B.docx")], [["Plan B.docx"], "v2"]);

  // After a restart of the Joshu API, the save still finds the file.
  stop();
  ({ api, stop } = await start());
  const url = new URL(doc.config.editorConfig.callbackUrl);
  url.port = new URL(api).port;
  doc.config.editorConfig.callbackUrl = url.toString();
  assert.deepEqual(await save(doc, "v3", { status: 6 }), { error: 0 });
  assert.deepEqual([names(), read("Plan B.docx")], [["Plan B.docx"], "v3"]);

  // Another writer changed the renamed file: the owner copy has the new name.
  fs.writeFileSync(abs("Plan B.docx"), "from a worker");
  assert.deepEqual(await save(doc, "v4"), { error: 0 });
  assert.deepEqual([read("Plan B.docx"), read("Plan B (your version).docx")], ["from a worker", "v4"]);
  // A document key that the box does not know: the path of the signed link, as before.
  assert.deepEqual(await save(doc, "v5", { key: "unknown" }), { error: 0 });
  assert.equal(read("Untitled document.docx"), "v5");
  clean();

  // A taken name, the own name, and a name that cannot be.
  fs.writeFileSync(abs("Plan.docx"), "first");
  fs.writeFileSync(abs("Untitled document.docx"), "second");
  assert.equal((await rename({}))[1].path, "Plan 2.docx");
  assert.deepEqual([read("Plan.docx"), read("Plan 2.docx")], ["first", "second"]);
  assert.equal((await rename({ path: "Plan 2.docx", name: "Plan 2" }))[1].path, "Plan 2.docx");
  assert.equal((await rename({ path: "Plan 2.docx", name: "Plan/2027" }))[1].path, "Plan-2027.docx");
  assert.deepEqual(await rename({ path: "Plan-2027.docx", name: " . " }), [400, { error: "invalid_name" }]);
  // A .csv file keeps its type, and a file in a folder stays in the folder.
  fs.mkdirSync(abs("Lists"));
  fs.writeFileSync(abs("Lists/contacts.csv"), "a,b\n");
  assert.equal((await rename({ path: "Lists/contacts.csv", name: "people" }))[1].path, "Lists/people.csv");
  fs.writeFileSync(abs("joshu's files/Projects/brief.md"), "# Brief");
  assert.deepEqual((await rename({ root: "files", path: "Projects/brief.md", name: "Goals" }))[1], { root: "files", path: "Projects/Goals.md", title: true });
  fs.rmSync(abs("joshu's files/Projects/Goals.md"));

  // The office editor does not take the new name: the file has it, and the app loads its page again.
  commandError = 1;
  assert.deepEqual(await rename({ path: "Plan.docx", name: "Last" }), [200, { root: "desktop", path: "Last.docx", title: false }]);
  commandError = 0;

  // Refused requests change no file.
  const before = names();
  assert.deepEqual(await post("rename", { root: "desktop", path: "Last.docx", name: "x" }, viaCaddy), [401, { error: "desktop_session_required" }]);
  fs.writeFileSync(path.join(base, "instance.docx"), "secret");
  for (const p of ["../../secrets/instance.env", "../../../../../instance.docx", ""]) assert.deepEqual(await rename({ path: p }), [400, { error: "invalid_path" }], p);
  fs.writeFileSync(abs("report.pdf"), "%PDF");
  assert.equal((await rename({ path: "report.pdf" }))[0], 400, "only the files of the Office app");
  fs.rmSync(abs("report.pdf"));
  assert.deepEqual(await rename({ path: "gone.docx" }), [404, { error: "not_found" }]);
  assert.deepEqual(names(), before);
  clean();
}

// ---------- The file list ----------
{
  const put = (rel, minutesAgo) => {
    fs.mkdirSync(path.dirname(abs(rel)), { recursive: true });
    fs.writeFileSync(abs(rel), rel);
    const t = new Date(Date.now() - minutesAgo * 60_000);
    fs.utimesSync(abs(rel), t, t);
  };
  assert.equal(FILE_LIST_MAX_DEPTH, 5, "the limit that the spec names");
  put("notes.md", 1);
  put("joshu's files/Projects/acme/Brief.docx", 60 * 24 * 400);
  put("Budget/2026/plan.xlsx", 10);
  put("plan.pptx", 30);
  put("Plan.CSV", 40);
  put("a/b/c/d/e/deep5.docx", 50);
  // Not in the list: other types, hidden folders, links, deep folders, and the files that only the box writes.
  for (const rel of ["HERMES.md", "report.pdf", "todo.txt", ".hidden/secret.docx", "a/b/c/d/e/f/deep6.docx", "joshu's files/connectors/mail/gmail/threads/x.md", "joshu's files/connectors/calendar/google/events/y.md", "joshu's files/Triage/z.stub.md"]) put(rel, 0);
  fs.symlinkSync(base, abs("link-out"));
  // A folder of the owner with the same name stays in the list.
  put("Triage/mine.docx", 55);
  const all = await walkOfficeFiles(desk, "joshu's files");
  assert.deepEqual(all.map((f) => `${f.root}:${f.path}`), ["desktop:notes.md", "desktop:Budget/2026/plan.xlsx", "desktop:plan.pptx", "desktop:Plan.CSV", "desktop:a/b/c/d/e/deep5.docx", "desktop:Triage/mine.docx", "files:Projects/acme/Brief.docx"]);
  assert.deepEqual([all.at(-1).name, all.at(-1).folder], ["Brief.docx", "joshu's files/Projects/acme"]);
  const found = (query) => pageOfFiles(all, query).files.map((f) => f.name);
  assert.deepEqual(found({ search: "brie" }), ["Brief.docx"]);
  assert.deepEqual(found({ search: "PLAN", kind: "spreadsheets" }), ["plan.xlsx", "Plan.CSV"]);
  assert.deepEqual(found({ kind: "documents" }), ["notes.md", "deep5.docx", "mine.docx", "Brief.docx"]);
  assert.deepEqual(found({ kind: "presentations" }), ["plan.pptx"]);
  assert.deepEqual(found({ search: "zzzz" }), []);
  assert.deepEqual(await walkOfficeFiles(path.join(base, "missing"), "joshu's files"), []);

  // The route: the same answer, a new file at once, and no list without a session.
  assert.deepEqual((await get("files?q=brie&kind=documents")).files.map((f) => f.name), ["Brief.docx"]);
  await post("new", { kind: "spreadsheet" });
  assert.equal((await get("files")).files[0].name, "Untitled spreadsheet.xlsx", "a new file is in the list at once");
  const denied = await fetch(`${api}/files`, { headers: { Host: "demo.box.example.com", ...viaCaddy } });
  assert.deepEqual([denied.status, await denied.json()], [401, { error: "desktop_session_required" }]);
  clean();

  fs.rmSync(abs("joshu's files/Projects/acme"), { recursive: true });
  // 450 files come in pages, each one time. 30,000 mail mirrors do not slow the list.
  for (let i = 0; i < 450; i += 1) put(`many/file ${i}.docx`, i);
  const threads = abs("joshu's files/connectors/mail/gmail/threads");
  for (let i = 0; i < 30_000; i += 1) fs.writeFileSync(path.join(threads, `${i}.md`), "");
  const list = new OfficeFileList();
  const started = Date.now();
  let ticks = 0;
  const timer = setInterval(() => (ticks += 1), 1);
  const first = await list.page(desk, "joshu's files");
  clearInterval(timer);
  assert.ok(Date.now() - started < 1_000, "the first page comes within 1 second");
  assert.ok(ticks > 0, "another request runs during the walk");
  const pages = [first];
  while (pages.at(-1).more) pages.push(await list.page(desk, "joshu's files", { offset: pages.length * FILE_LIST_PAGE }));
  assert.deepEqual(pages.map((p) => p.files.length), [200, 200, 50]);
  const listed = pages.flatMap((p) => p.files.map((f) => f.name));
  assert.deepEqual(listed, Array.from({ length: 450 }, (_, i) => `file ${i}.docx`), "newest first, each one time");
  clean();
}

// ---------- The counts ----------
{
  const log = path.join(state, "office", "use.jsonl");
  const lines = () => fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  fs.rmSync(log);
  await post("new", { kind: "document" });
  const doc = await open("Untitled document.docx");
  await post("rename", { root: "desktop", path: "Untitled document.docx", key: doc.key, name: "Plan" });
  await open("Plan.docx");
  assert.deepEqual(lines().map((l) => [l.type, l.kind]), [["docx", "created"], ["docx", "opened"], ["docx", "opened"]], "the same day is not a later day");
  // The owner made the file yesterday.
  const store = path.join(state, "office", "new-files.json");
  fs.writeFileSync(store, fs.readFileSync(store, "utf8").replace(/("[^"]*Plan\.docx"):"[^"]+"/, '$1:"2026-01-01"'));
  await open("Plan.docx");
  await open("Plan.docx");
  assert.equal(lines().filter((l) => l.kind === "reopened").length, 1, "one line, also after a second open");
  for (const line of lines()) assert.deepEqual(Object.keys(line).sort(), ["at", "kind", "type"]);
  assert.doesNotMatch(fs.readFileSync(log, "utf8"), /Plan|Untitled/);

  // After 60 days without a second open, the entry goes away.
  const files = new OfficeNewFiles(path.join(base, "days"), (at) => at.toISOString().slice(0, 10));
  files.add("/a.docx", new Date("2026-01-01T09:00:00Z"));
  files.add("/b.docx", new Date("2026-03-15T09:00:00Z"));
  assert.equal(files.reopened("/a.docx", new Date("2026-03-16T09:00:00Z")), false);
  assert.equal(files.reopened("/b.docx", new Date("2026-03-15T23:00:00Z")), false);
  assert.equal(files.reopened("/b.docx", new Date("2026-03-16T09:00:00Z")), true);
}

stop();
editor.close();
fs.rmSync(base, { recursive: true, force: true });
console.log("test-office-new-files: ok");
process.exit(0);
