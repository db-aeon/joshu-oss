#!/usr/bin/env npx tsx
/**
 * Unit tests for change office-editor: the office editor functions of the start script
 * (scripts/lib/office-editor.sh) and the /onlyoffice/ route of the Caddyfile.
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

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const lib = path.join(repoRoot, "scripts", "lib", "office-editor.sh");
const renderCaddyfile = path.join(repoRoot, "deploy", "scripts", "render-caddyfile.sh");

function bash(script, env = {}) {
  return execFileSync("bash", ["-c", `set -euo pipefail; source "${lib}"; ${script}`], {
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
}

const base = fs.mkdtempSync(path.join(tmpdir(), "office-editor-"));

// The office editor secret: made once, then kept.
{
  const envFile = path.join(base, "instance.env");
  fs.writeFileSync(envFile, "JOSHU_NAME=Demo\n");
  bash(`office_editor_ensure_secret "${envFile}"`);
  const first = fs.readFileSync(envFile, "utf8").match(/^JOSHU_OFFICE_JWT_SECRET=([0-9a-f]+)$/m)?.[1];
  assert.ok(first && first.length === 64, "the secret is 32 bytes in hex");
  bash(`office_editor_ensure_secret "${envFile}"`);
  const text = fs.readFileSync(envFile, "utf8");
  assert.equal(text.match(/^JOSHU_OFFICE_JWT_SECRET=/gm)?.length, 1, "a second start adds no second key");
  assert.ok(text.includes(`JOSHU_OFFICE_JWT_SECRET=${first}`), "a second start keeps the secret");
  assert.ok(text.startsWith("JOSHU_NAME=Demo\n"), "the other keys stay");

  fs.writeFileSync(envFile, "JOSHU_OFFICE_JWT_SECRET=\n");
  bash(`office_editor_ensure_secret "${envFile}"`);
  assert.match(fs.readFileSync(envFile, "utf8"), /^JOSHU_OFFICE_JWT_SECRET=[0-9a-f]{64}$/m, "an empty key gets a secret");
}

// The switch: JOSHU_OFFICE_EDITOR=0 turns the office editor off; a box without the package never starts it.
{
  const prefix = path.join(base, "image");
  const docservice = path.join(prefix, "var/www/onlyoffice/documentserver/server/DocService/docservice");
  const enabled = (env) => {
    try {
      bash("office_editor_enabled", { OFFICE_EDITOR_PREFIX: prefix, ...env });
      return true;
    } catch {
      return false;
    }
  };
  assert.equal(enabled({}), false, "no package, no office editor");
  fs.mkdirSync(path.dirname(docservice), { recursive: true });
  fs.writeFileSync(docservice, "#!/bin/sh\n", { mode: 0o755 });
  assert.equal(enabled({}), true, "on by default");
  assert.equal(enabled({ JOSHU_OFFICE_EDITOR: "0" }), false, "JOSHU_OFFICE_EDITOR=0 turns it off");
  assert.equal(enabled({ JOSHU_OFFICE_EDITOR: "1" }), true);
}

// local.json: docservice on loopback, the secret in every slot, tokens on, loopback allowed, meta addresses refused, other keys kept.
{
  const prefix = path.join(base, "config");
  const confDir = path.join(prefix, "etc/onlyoffice/documentserver");
  fs.mkdirSync(confDir, { recursive: true });
  fs.writeFileSync(path.join(confDir, "local.json"), JSON.stringify({ storage: { fs: { secretString: "keep" } } }));
  bash("office_editor_write_config", { OFFICE_EDITOR_PREFIX: prefix, JOSHU_OFFICE_JWT_SECRET: "s3cret" });
  const config = JSON.parse(fs.readFileSync(path.join(confDir, "local.json"), "utf8"));
  const co = config.services.CoAuthoring;
  assert.equal(config.storage.fs.secretString, "keep");
  assert.deepEqual(co.token.enable, { browser: true, request: { inbox: true, outbox: true } });
  for (const slot of ["inbox", "outbox", "session", "browser"]) assert.equal(co.secret[slot].string, "s3cret", slot);
  assert.deepEqual(co["request-filtering-agent"], { allowPrivateIPAddress: true, allowMetaIPAddress: false });
  assert.equal(co.server.port, 8000);
  assert.equal(co.server.host, "127.0.0.1");
}

// nginx: loopback port 8793, no IPv6 listen, 1024 connections.
{
  const prefix = path.join(base, "nginx");
  fs.mkdirSync(path.join(prefix, "etc/nginx/conf.d"), { recursive: true });
  fs.writeFileSync(path.join(prefix, "etc/nginx/nginx.conf"), "worker_processes auto;\nevents {\n\tworker_connections 1048576;\n}\nhttp {\n\taccess_log /var/log/nginx/access.log;\n}\n");
  fs.writeFileSync(path.join(prefix, "etc/nginx/conf.d/ds.conf"), "server {\n  listen 0.0.0.0:8083;\n  listen [::]:8083 default_server;\n}\n");
  // The package ships only api.js.tpl; the start builds api.js with the ONLYOFFICE flush script.
  const fakeBin = path.join(prefix, "bin");
  fs.mkdirSync(fakeBin, { recursive: true });
  const flushLog = path.join(prefix, "flush.log");
  fs.writeFileSync(path.join(fakeBin, "documentserver-flush-cache.sh"), `#!/bin/sh\necho "$@" >> "${flushLog}"\n`, { mode: 0o755 });
  bash("office_editor_write_nginx", { OFFICE_EDITOR_PREFIX: prefix, PATH: `${fakeBin}:/usr/bin:/bin` });
  assert.equal(fs.readFileSync(flushLog, "utf8").trim(), "-r false");
  const nginx = fs.readFileSync(path.join(prefix, "etc/nginx/nginx.conf"), "utf8");
  const site = fs.readFileSync(path.join(prefix, "etc/nginx/conf.d/ds.conf"), "utf8");
  assert.match(nginx, /worker_connections 1024;/);
  assert.match(nginx, /^worker_processes 1;$/m);
  assert.match(nginx, /access_log off;/);
  assert.match(site, /listen 127\.0\.0\.1:8793;/);
  assert.doesNotMatch(site, /\[::\]/);
  assert.doesNotMatch(site, /0\.0\.0\.0/);
}

// Caddyfile: /onlyoffice/ goes to the nginx of the office editor, before the ArozOS catch-all.
{
  const out = path.join(base, "Caddyfile");
  execFileSync("sh", [renderCaddyfile, "/nonexistent"], {
    env: { ...process.env, JOSHU_DATA_ROOT: "/data", CADDYFILE_OUT: out },
    encoding: "utf8",
  });
  const caddyfile = fs.readFileSync(out, "utf8");
  const office = caddyfile.indexOf("handle_path /onlyoffice/*");
  assert.ok(office > 0, "the office route is there");
  assert.ok(office < caddyfile.indexOf("reverse_proxy 127.0.0.1:8787"), "before the catch-all");
  assert.match(caddyfile, /reverse_proxy 127\.0\.0\.1:8793/);
  assert.match(caddyfile, /header_up X-Forwarded-Prefix \/onlyoffice\n/);
  assert.match(caddyfile, /header_up X-Forwarded-Proto https/);
}

// ---------- Office routes (src/office/) ----------

const owner = path.join(base, "aroz", "files", "users", "owner", "Desktop");
const project = path.join(owner, "joshu's files", "Projects", "acme");
fs.mkdirSync(project, { recursive: true });
fs.writeFileSync(path.join(project, "brief.docx"), "old brief");
fs.writeFileSync(path.join(owner, "contacts.csv"), "name,company\nSam,Old\n");
fs.writeFileSync(path.join(owner, "report.pdf"), "%PDF");
process.env.AROZ_DATA = path.join(base, "aroz");
process.env.JOSHU_AROZ_USER = "owner";
process.env.JOSHU_OFFICE_JWT_SECRET = "test-office-secret";
process.env.CUSTOMER_DOMAIN = "demo.box.example.com";
process.env.PUBLIC_AROZ_PORT = "1"; // nothing answers: no desktop session from the outside

const office = await import("../src/office/officeEditor.js");
const { registerOfficeRoutes } = await import("../src/office/routes.js");
const { SignJWT, decodeJwt } = await import("jose");
const express = (await import("express")).default;
const secret = new TextEncoder().encode("test-office-secret");

// Tokens: kind, target, and age are checked.
{
  const target = { root: "files", path: "Projects/acme/brief.docx" };
  const now = Date.parse("2026-11-29T12:00:00Z");
  const token = await office.signLink(secret, "file", target, now);
  assert.deepEqual(await office.verifyLink(secret, "file", token, now + 2 * 60_000), target, "valid 2 minutes later");
  assert.equal(await office.verifyLink(secret, "file", token, now + 2 * 3600_000), null, "a file link of 2 hours ago is refused");
  assert.equal(await office.verifyLink(secret, "callback", token, now), null, "a file link is not a callback link");
  assert.equal(await office.verifyLink(new TextEncoder().encode("other"), "file", token, now), null, "another secret is refused");
  const forged = await new SignJWT({ k: "file", r: "files", p: "notes.docx" }).setProtectedHeader({ alg: "HS256" }).setExpirationTime("1h").sign(new TextEncoder().encode("other"));
  assert.equal(await office.verifyLink(secret, "file", forged, Date.now()), null, "a changed path with another signature is refused");
}

// Document key: changes with the size or the change time of the file.
{
  const target = { root: "files", path: "a.docx" };
  const a = office.documentKey(target, { size: 10, mtimeMs: 1000 });
  assert.equal(a, office.documentKey(target, { size: 10, mtimeMs: 1000 }));
  assert.notEqual(a, office.documentKey(target, { size: 11, mtimeMs: 1000 }));
  assert.notEqual(a, office.documentKey(target, { size: 10, mtimeMs: 2000 }));
  assert.match(a, /^[0-9a-f]{40}$/);
}

// Edited file links: /onlyoffice/ goes to loopback; other hosts are refused.
assert.equal(office.localEditorUrl("https://demo.box.example.com/onlyoffice/cache/files/k/output.docx?md5=x"), "http://127.0.0.1:8793/cache/files/k/output.docx?md5=x");
assert.equal(office.localEditorUrl("http://127.0.0.1:8793/cache/files/k/output.docx"), "http://127.0.0.1:8793/cache/files/k/output.docx");
assert.equal(office.localEditorUrl("https://evil.example/cache/files/x"), null);

// Health: off outside single-container mode or with JOSHU_OFFICE_EDITOR=0; never calls the probe then.
{
  const probe = async () => { throw new Error("must not probe"); };
  assert.deepEqual(await office.officeEditorHealth(() => "", probe), { state: "off" });
  assert.deepEqual(await office.officeEditorHealth((n) => (n === "JOSHU_DATA_ROOT" ? "/data" : n === "JOSHU_OFFICE_EDITOR" ? "0" : ""), probe), { state: "off" });
  const read = (n) => (n === "JOSHU_DATA_ROOT" ? "/data" : "");
  assert.deepEqual(await office.officeEditorHealth(read, async () => true), { state: "up" });
  assert.deepEqual(await office.officeEditorHealth(read, async () => false), { state: "down" });
}
// The office component never enters `healthy`: the health code reads it only into components.
{
  const health = fs.readFileSync(path.join(repoRoot, "src", "instanceHealth.ts"), "utf8");
  const healthyBlock = health.slice(health.indexOf("const coreHealthy"), health.indexOf("const report: InstanceHealthReport"));
  assert.ok(healthyBlock.length > 0 && !/office/.test(healthyBlock), "office is not part of healthy");
}

// The routes on a real HTTP server.
const app = express();
const router = express.Router();
router.use(express.json());
let apiBase = "";
registerOfficeRoutes(router, { projectRoot: base, get localApiBase() { return apiBase; } });
app.use("/joshu", router);
const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
apiBase = `http://127.0.0.1:${server.address().port}/joshu`;

// Editor config: a direct localhost request gets a signed config with loopback links.
let config;
{
  const res = await fetch(`${apiBase}/api/office/config?root=files&path=${encodeURIComponent("Projects/acme/brief.docx")}`);
  assert.equal(res.status, 200);
  config = (await res.json()).config;
  assert.equal(config.documentType, "word");
  assert.equal(config.document.fileType, "docx");
  assert.equal(config.document.title, "brief.docx");
  assert.equal(config.editorConfig.mode, "edit");
  assert.ok(config.document.url.startsWith(`${apiBase}/api/office/file?t=`));
  assert.ok(config.editorConfig.callbackUrl.startsWith(`${apiBase}/api/office/callback?t=`));
  const signed = decodeJwt(config.token);
  assert.equal(signed.document.url, config.document.url, "the token signs the config");
  const mobile = await (await fetch(`${apiBase}/api/office/config?root=files&path=${encodeURIComponent("Projects/acme/brief.docx")}&type=mobile`)).json();
  assert.equal(mobile.config.type, "mobile");
}
// Editor config: from the internet without a session, a bad path, a wrong type.
{
  const viaCaddy = { Host: "demo.box.example.com", "X-Forwarded-For": "203.0.113.9" };
  const res = await fetch(`${apiBase}/api/office/config?root=files&path=Projects/acme/brief.docx`, { headers: viaCaddy });
  assert.equal(res.status, 401);
  const body = await res.json();
  assert.deepEqual(body, { error: "desktop_session_required" });
  const bad = await fetch(`${apiBase}/api/office/config?root=files&path=${encodeURIComponent("../../secrets/instance.env")}`);
  assert.equal(bad.status, 400);
  assert.deepEqual(await bad.json(), { error: "invalid_path" });
  const pdf = await fetch(`${apiBase}/api/office/config?root=desktop&path=report.pdf`);
  assert.deepEqual([pdf.status, await pdf.json()], [400, { error: "unsupported_file_type" }]);
}
// File link: the office editor gets the bytes; a changed or foreign token gets 403 and no bytes.
{
  const res = await fetch(config.document.url);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "old brief");
  const forged = await new SignJWT({ k: "file", r: "desktop", p: "contacts.csv" }).setProtectedHeader({ alg: "HS256" }).setExpirationTime("1h").sign(new TextEncoder().encode("other"));
  const denied = await fetch(`${apiBase}/api/office/file?t=${forged}`);
  assert.equal(denied.status, 403);
  assert.doesNotMatch(await denied.text(), /Sam|old brief/);
  const viaCaddy = await fetch(config.document.url, { headers: { "X-Forwarded-For": "203.0.113.9" } });
  assert.equal(viaCaddy.status, 403, "only the office editor on loopback reads the file");
}
// Save callback: signed status 2 replaces the file; a forged one changes nothing; a failed download keeps the file.
{
  const edited = http.createServer((req, res) => {
    if (req.url === "/cache/files/k/output.docx") res.end("Budget approved");
    else res.writeHead(500).end();
  });
  await new Promise((resolve) => edited.listen(0, "127.0.0.1", resolve));
  const editedBase = `http://127.0.0.1:${edited.address().port}`;
  const file = path.join(project, "brief.docx");
  const post = async (body, key = secret) => {
    const token = await new SignJWT(body).setProtectedHeader({ alg: "HS256" }).sign(key);
    return fetch(config.editorConfig.callbackUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...body, token }) });
  };
  const forged = await post({ key: "k", status: 2, url: `${editedBase}/cache/files/k/output.docx`, filetype: "docx" }, new TextEncoder().encode("other"));
  assert.equal(forged.status, 403);
  assert.equal(fs.readFileSync(file, "utf8"), "old brief", "a forged callback changes nothing");
  const failed = await post({ key: "k", status: 2, url: `${editedBase}/cache/files/k/missing.docx`, filetype: "docx" });
  assert.deepEqual(await failed.json(), { error: 1 });
  assert.equal(fs.readFileSync(file, "utf8"), "old brief", "a failed download keeps the old file");
  const editing = await post({ key: "k", status: 1 });
  assert.deepEqual(await editing.json(), { error: 0 });
  assert.equal(fs.readFileSync(file, "utf8"), "old brief", "status 1 saves nothing");
  const saved = await post({ key: "k", status: 2, url: `${editedBase}/cache/files/k/output.docx`, filetype: "docx" });
  assert.deepEqual(await saved.json(), { error: 0 });
  assert.equal(fs.readFileSync(file, "utf8"), "Budget approved");
  assert.deepEqual(fs.readdirSync(project).sort(), ["brief.docx"], "no temporary file is left");
  edited.close();
}
// A CSV file keeps its format: the edited .xlsx goes through the Conversion API back to .csv.
{
  const file = path.join(owner, "contacts.csv");
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push(String(url));
    if (String(url) === "http://127.0.0.1:8793/converter") {
      const body = JSON.parse(init.body);
      assert.deepEqual([body.filetype, body.outputtype], ["xlsx", "csv"]);
      assert.ok(init.headers.Authorization.startsWith("Bearer "), "the conversion request is signed");
      return new Response(JSON.stringify({ endConvert: true, fileUrl: "https://demo.box.example.com/onlyoffice/cache/files/c/output.csv" }));
    }
    if (String(url) === "http://127.0.0.1:8793/cache/files/c/output.csv") return new Response("name,company\nSam,Acme\n");
    return new Response("", { status: 404 });
  };
  await office.handleSaveCallback({ fetch: fakeFetch, secret }, file, { status: 2, url: "https://demo.box.example.com/onlyoffice/cache/files/k/output.xlsx", filetype: "xlsx" });
  assert.equal(fs.readFileSync(file, "utf8"), "name,company\nSam,Acme\n");
  assert.ok(!fs.existsSync(path.join(owner, "contacts.xlsx")), "no .xlsx next to the .csv");
  assert.equal(calls[0], "http://127.0.0.1:8793/converter");
}
// File list (Office app opened without a file): only the five types, newest first, the same
// targets as a double-click, hidden folders and links skipped, and fixed limits.
{
  const { listOfficeFiles, FILE_LIST_MAX_DEPTH, FILE_LIST_MAX_FILES } = await import("../src/office/fileList.js");
  assert.deepEqual([FILE_LIST_MAX_DEPTH, FILE_LIST_MAX_FILES], [5, 200], "the limits that the spec names");
  const desk = path.join(base, "list-desktop");
  const put = (rel, minutesAgo) => {
    const abs = path.join(desk, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, rel);
    const t = new Date(Date.now() - minutesAgo * 60_000);
    fs.utimesSync(abs, t, t);
  };
  put("notes.md", 1);
  put("joshu's files/Projects/acme/brief.docx", 5);
  put("Budget/2026/plan.xlsx", 10);
  put("deck.pptx", 30);
  put("contacts.CSV", 40);
  put("report.pdf", 0);
  put("todo.txt", 0);
  put(".hidden/secret.docx", 0);
  put("a/b/c/d/e/deep5.docx", 50);
  put("a/b/c/d/e/f/deep6.docx", 0);
  fs.symlinkSync(path.join(base, "aroz"), path.join(desk, "link-out"));
  const { files, truncated } = listOfficeFiles(desk, "joshu's files");
  assert.deepEqual(
    files.map((f) => [f.root, f.path]),
    [
      ["desktop", "notes.md"],
      ["files", "Projects/acme/brief.docx"],
      ["desktop", "Budget/2026/plan.xlsx"],
      ["desktop", "deck.pptx"],
      ["desktop", "contacts.CSV"],
      ["desktop", "a/b/c/d/e/deep5.docx"],
    ],
    "newest first; no pdf, txt, hidden folder, link, or file below 5 levels of subfolders",
  );
  assert.equal(truncated, true, "the folder below the depth limit marks the list as cut");
  const brief = files[1];
  assert.deepEqual([brief.name, brief.folder], ["brief.docx", "joshu's files/Projects/acme"]);
  assert.ok(Number.isFinite(Date.parse(brief.modified)) && brief.size > 0);
  const few = listOfficeFiles(desk, "joshu's files", { maxFiles: 2 });
  assert.deepEqual([few.files.map((f) => f.name), few.truncated], [["notes.md", "brief.docx"], true], "only the newest files");
  const shallow = listOfficeFiles(desk, "joshu's files", { maxEntries: 3 });
  assert.equal(shallow.truncated, true, "the entry limit stops the walk");
  assert.deepEqual(listOfficeFiles(path.join(base, "missing"), "joshu's files"), { files: [], truncated: false });

  const local = await fetch(`${apiBase}/api/office/files`);
  assert.equal(local.status, 200);
  const listed = await local.json();
  const paths = listed.files.map((f) => `${f.root}:${f.path}`);
  assert.ok(paths.includes("desktop:contacts.csv") && paths.includes("files:Projects/acme/brief.docx"), "the route lists the owner Desktop");
  assert.ok(!paths.includes("desktop:report.pdf"), "no PDF");
  const viaCaddy = await fetch(`${apiBase}/api/office/files`, { headers: { Host: "demo.box.example.com", "X-Forwarded-For": "203.0.113.9" } });
  assert.deepEqual([viaCaddy.status, await viaCaddy.json()], [401, { error: "desktop_session_required" }]);
}
server.close();

// ---------- Office convert command (scripts/office-convert.mjs) ----------
{
  const { parseArgs, UsageError, readSecret, officeEditorOff } = await import("./office-convert.mjs");
  assert.deepEqual(parseArgs(["--headless", "--convert-to", "pdf", "--outdir", "out", "deck.pptx"]), { format: "pdf", outdir: "out", files: ["deck.pptx"] });
  assert.deepEqual(parseArgs(["-env:UserInstallation=file:///tmp/p", "--headless", "--calc", "--convert-to", "xlsx:Calc MS Excel 2007 XML", "budget.xlsx"]), { format: "xlsx", outdir: null, files: ["budget.xlsx"] });
  assert.throws(() => parseArgs(["--headless", "--convert-to", "pdf", "--accept=socket", "a.docx"]), UsageError, "unknown argument");
  assert.throws(() => parseArgs(["--convert-to", "odt", "a.docx"]), /not supported/);
  assert.throws(() => parseArgs(["--convert-to", "pdf", "a.ppt"]), /can be converted/);
  assert.throws(() => parseArgs(["--headless", "a.docx"]), /--convert-to/);
  const envFile = path.join(base, "convert.env");
  fs.writeFileSync(envFile, "JOSHU_OFFICE_EDITOR=0\nJOSHU_OFFICE_JWT_SECRET=abc\n");
  assert.equal(readSecret({}, envFile), "abc");
  assert.equal(readSecret({ JOSHU_OFFICE_JWT_SECRET: "env" }, envFile), "env");
  assert.equal(officeEditorOff({}, envFile), true);
  assert.equal(officeEditorOff({}, path.join(base, "none.env")), false);
  // With the office editor off, the command exits with a message and writes no file.
  const deck = path.join(base, "deck.pptx");
  fs.writeFileSync(deck, "pptx");
  let failed = null;
  try {
    execFileSync("node", [path.join(repoRoot, "scripts", "office-convert.mjs"), "--headless", "--convert-to", "pdf", deck], {
      cwd: base, env: { ...process.env, JOSHU_OFFICE_EDITOR: "0" }, encoding: "utf8", stdio: "pipe",
    });
  } catch (err) {
    failed = err;
  }
  assert.ok(failed && failed.status !== 0, "non-zero exit");
  assert.match(String(failed.stderr), /office editor is off/);
  assert.ok(!fs.existsSync(path.join(base, "deck.pdf")), "no PDF written");
}

// ---------- Office app (apps/office/) ----------
{
  const { configUrl, isPhone, OFFICE_APP_EXTENSIONS } = await import("../apps/office/src/editorRequest.js");
  const target = { root: "files", relativePath: "Projects/acme/brief.docx", filename: "brief.docx" };
  const desktop = new URL(configUrl(target, "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_1) Chrome/140"), "https://box");
  assert.equal(desktop.pathname, "/joshu/api/office/config");
  assert.deepEqual(Object.fromEntries(desktop.searchParams), { root: "files", path: "Projects/acme/brief.docx", type: "desktop" });
  assert.equal(new URL(configUrl(target, "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0) Mobile/15E148"), "https://box").searchParams.get("type"), "mobile");
  assert.equal(isPhone("Mozilla/5.0 (Linux; Android 16) Mobile"), true);
  assert.deepEqual([...OFFICE_APP_EXTENSIONS].sort(), Object.keys(office.OFFICE_FILE_TYPES).sort(), "the app and the routes open the same file types");
  const moduleInfo = JSON.parse(fs.readFileSync(path.join(repoRoot, "arozos/subservice/office-app/moduleInfo.json"), "utf8"));
  assert.deepEqual(moduleInfo.SupportedExt, OFFICE_APP_EXTENSIONS.map((e) => `.${e}`), "ArozOS matches file types with a dot");
  assert.equal(moduleInfo.Name, "Office");
  const jnotes = JSON.parse(fs.readFileSync(path.join(repoRoot, "arozos/subservice/md-editor/moduleInfo.json"), "utf8"));
  assert.ok(jnotes.SupportedExt.includes(".md"), "jNotes still lists .md");
  assert.equal(jnotes.Name, "jNotes", "the one-time switch of .md names jNotes by its module name");
  assert.equal(moduleInfo.IconPath, "img/joshu/office.png");
  assert.ok(fs.statSync(path.join(repoRoot, "arozos/icons/office.png")).size > 0, "the icon ships in the Joshu icon set");

  const { filesUrl, hashForTarget, targetFromListedFile, folderLabel } = await import("../apps/office/src/editorRequest.js");
  assert.equal(filesUrl(), "/joshu/api/office/files");
  const listed = { root: "files", path: "Projects/acme/100% plan.docx", name: "100% plan.docx", folder: "joshu's files/Projects/acme", size: 1, modified: "2026-11-30T09:00:00.000Z" };
  const chosen = targetFromListedFile(listed);
  assert.deepEqual(chosen, { root: "files", relativePath: "Projects/acme/100% plan.docx", filename: "100% plan.docx" });
  assert.equal(folderLabel(listed), "Desktop / joshu's files / Projects / acme");
  assert.equal(folderLabel({ ...listed, folder: "" }), "Desktop");
  // A reload after the choice opens the same file: the shared parser reads the hash back.
  const { resolveOpenTargetFromLocation } = await import("../apps/shared/fileOpen.js");
  const savedWindow = globalThis.window;
  globalThis.window = { location: { search: "", hash: hashForTarget(chosen) } };
  try {
    const back = resolveOpenTargetFromLocation(null);
    assert.deepEqual([back.root, back.relativePath], ["files", "Projects/acme/100% plan.docx"]);
  } finally {
    globalThis.window = savedWindow;
  }
}

// Desktop icon: the shortcut script writes Office.shortcut to the template and the owner Desktop.
{
  const aroz = path.join(base, "shortcuts-aroz");
  const desk = path.join(aroz, "files", "users", "owner", "Desktop");
  fs.mkdirSync(desk, { recursive: true });
  execFileSync("bash", ["-c", `set -euo pipefail; source "${path.join(repoRoot, "scripts/lib/arozos-desktop-shortcuts.sh")}"; install_all_joshu_desktop_shortcuts`], {
    env: { ...process.env, AROZ_DATA: aroz, JOSHU_HERMES_DASHBOARD_ENABLED: "false" },
    encoding: "utf8",
  });
  const expected = "module\nOffice\nOffice\nimg/joshu/office.png\n";
  assert.equal(fs.readFileSync(path.join(aroz, "system/desktop/template/Office.shortcut"), "utf8"), expected);
  assert.equal(fs.readFileSync(path.join(desk, "Office.shortcut"), "utf8"), expected, "line 3 is the module name Office");
}

// Default opener script: Office for the five types when there is no default or an ArozOS office
// app; other choices stay. For .md, jNotes is replaced once per owner; the marker lives in the
// ArozOS user preferences, so a later switch back to jNotes stays.
{
  const vm = await import("node:vm");
  const code = fs.readFileSync(path.join(repoRoot, "arozos/web-overlays-vanilla/aroz-office-defaults.js"), "utf8");
  const MARKER = "joshu/office/md-default-switched";
  /** One desktop load against a fake ArozOS. `prefs` is the preference store and survives loads. */
  const load = async (list, prefs, { prefFails = false, setFails = [] } = {}) => {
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
  const all = [".csv", ".docx", ".md", ".pptx", ".xlsx"].map((e) => [e, "Office"]);

  let prefs = new Map();
  assert.deepEqual(await load([], prefs), all, "a new box gets Office for all five");
  assert.ok(prefs.has(MARKER), "the first load writes the marker");

  prefs = new Map();
  assert.deepEqual(
    await load([[".docx", "Docs"], [".md", "jNotes"], [".xlsx", "Office"], [".pdf", "PDF Viewer"]], prefs),
    [[".csv", "Office"], [".docx", "Office"], [".md", "Office"], [".pptx", "Office"]],
    "replaces ArozOS Docs and, once, jNotes for .md; leaves .pdf",
  );
  assert.ok(prefs.has(MARKER));
  const switchedBack = [[".docx", "Office"], [".xlsx", "Office"], [".pptx", "Office"], [".csv", "Office"], [".md", "jNotes"]];
  assert.deepEqual(await load(switchedBack, prefs), [], "the owner set jNotes back: it stays after a reload");

  prefs = new Map([[MARKER, "2026-11-30T09:00:00.000Z"]]);
  assert.deepEqual(await load([[".md", "jNotes"]], prefs), all.filter(([e]) => e !== ".md"), "with the marker, jNotes stays");

  prefs = new Map();
  assert.deepEqual(await load([[".md", "Text Editor"]], prefs), all.filter(([e]) => e !== ".md"), "another app that the owner chose for .md stays");
  assert.ok(prefs.has(MARKER), "the marker is written also when .md needs no change");
  assert.deepEqual(await load([[".md", "jNotes"]], prefs), all.filter(([e]) => e !== ".md"), "a later jNotes choice stays");

  prefs = new Map();
  assert.deepEqual(await load([[".md", "jNotes"]], prefs, { prefFails: true }), all.filter(([e]) => e !== ".md"), "ArozOS refuses the preference: no switch");
  assert.equal(prefs.size, 0);

  prefs = new Map();
  await load([[".md", "jNotes"]], prefs, { setFails: [".md"] });
  assert.equal(prefs.has(MARKER), false, "a failed set writes no marker, so the next load tries again");
  assert.deepEqual(await load([[".md", "jNotes"]], prefs), all, "the next load switches .md");
  assert.ok(prefs.has(MARKER));
}

fs.rmSync(base, { recursive: true, force: true });
console.log("test-office-editor: ok");
