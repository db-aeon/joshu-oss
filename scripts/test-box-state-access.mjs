#!/usr/bin/env npx tsx
/**
 * Unit tests: who can use the AI keys of Welcome and the routes of the Box State page, and what the
 * answers of the Box State page hold (spec box-setup-access).
 *
 * Usage: npm run test:box-state-access
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import express from "express";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "joshu-box-state-"));
const desktop = path.join(tmp, "aroz/files/users/owner@example.com/Desktop");
fs.mkdirSync(desktop, { recursive: true });
fs.mkdirSync(path.join(tmp, "hermes"));

// A fake ArozOS that knows one session cookie, so the real session check runs.
const arozos = http.createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(req.url === "/system/auth/checkLogin" && req.headers.cookie === "ao_auth=owner-session"));
});
await new Promise((resolve) => arozos.listen(0, "127.0.0.1", resolve));
Object.assign(process.env, {
  AROZ_DATA: path.join(tmp, "aroz"),
  JOSHU_AROZ_USER: "owner@example.com",
  HERMES_HOME: path.join(tmp, "hermes"),
  CUSTOMER_DOMAIN: "box.example.com",
  PUBLIC_AROZ_PORT: String(arozos.address().port),
  JOSHU_SNAPSHOT_DIR: path.join(tmp, "snapshots"),
  GBRAIN_HOME: path.join(tmp, "gbrain"),
  // Nothing listens on port 1, so the snapshot of the test has no database dump.
  HINDSIGHT_API_DATABASE_URL: "postgresql://hindsight:db-password@127.0.0.1:1/hindsight",
});
for (const name of ["JOSHU_FILES_ROOT", "OPENROUTER_API_KEY", "GEMINI_API_KEY", "HINDSIGHT_API_LLM_API_KEY", "HINDSIGHT_API_EMBEDDINGS_GEMINI_API_KEY", "INSTANCE_AGENT_TOKEN", "JOSHU_SNAPSHOT_GCS_BUCKET", "JOSHU_SNAPSHOT_BOX_ID", "JOSHU_SNAPSHOT_STORAGE"]) delete process.env[name];

const { registerBoxSecretsRoutes } = await import("../src/boxSecrets/routes.js");
const { registerBoxStateRoutes } = await import("../src/boxStateApi.js");
const { readBoxSecretsOverrides } = await import("../src/boxSecrets/localEnv.js");

const router = express.Router();
router.use(express.json());
registerBoxStateRoutes(router);
let restarts = 0;
const runner = { getGatewayStatus: async () => null, restartGateway: async () => void (restarts += 1) };
registerBoxSecretsRoutes(router, { projectRoot: tmp, runner });
const app = express();
app.use("/joshu", router);
const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

/** `fetch` cannot set Host and Sec-Fetch-Site, so this uses node:http, as Caddy would send it. */
function call(method, route, headers, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: server.address().port, path: `/joshu/api${route}`, method, headers: { "content-type": "application/json", ...headers } },
      (res) => {
        let text = "";
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => resolve({ status: res.statusCode, text }));
      },
    );
    req.on("error", reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}
const proxied = { host: "box.example.com", "x-forwarded-for": "203.0.113.9" };
const owner = { ...proxied, "sec-fetch-site": "same-origin", cookie: "ao_auth=owner-session" };
const strangers = {
  "no session": proxied,
  "a made-up cookie": { ...owner, cookie: "ao_auth=made-up-value" },
  "a request from another site": { ...owner, "sec-fetch-site": "cross-site" },
};
const keys = { OPENROUTER_API_KEY: "sk-or-v1-fake-test-key" };

for (const [who, headers] of Object.entries(strangers)) {
  for (const [method, route, body] of [["GET", "/box-secrets/status"], ["GET", "/box-secrets/local"], ["PUT", "/box-secrets", keys], ["POST", "/box/factory-apply", {}], ["GET", "/box/status"], ["GET", "/box/snapshots"], ["POST", "/box/snap", {}]]) {
    assert.equal((await call(method, route, headers, body)).status, 403, `${who}: ${method} ${route}`);
  }
}
assert.deepEqual(readBoxSecretsOverrides(tmp), {}, "a refused request saves no key");
assert.equal(restarts, 0, "a refused request restarts nothing");
const snapshotDir = process.env.JOSHU_SNAPSHOT_DIR;
assert.ok(!fs.existsSync(snapshotDir), "a refused request makes no snapshot");

for (const [who, headers] of [["owner", owner], ["the box itself", {}]]) {
  assert.equal((await call("GET", "/box-secrets/status", headers)).status, 200, who);
  const applied = await call("POST", "/box/factory-apply", headers, {});
  assert.equal(applied.status, 200, `${who}: ${applied.text}`);
}
const saved = await call("PUT", "/box-secrets", owner, keys);
assert.equal(saved.status, 200, saved.text);
assert.equal(readBoxSecretsOverrides(tmp).OPENROUTER_API_KEY, keys.OPENROUTER_API_KEY);
assert.ok(!saved.text.includes(keys.OPENROUTER_API_KEY), "the answer holds no key");
assert.equal(restarts, 1);

// The Box State page: the status, a new snapshot, and the list, for the owner and for the box itself.
fs.writeFileSync(path.join(desktop, "note.txt"), "hello");
const warnings = [];
console.warn = (line) => warnings.push(String(line));
for (const [who, headers] of [["owner", owner], ["the box itself", {}]]) {
  const status = await call("GET", "/box/status", headers);
  assert.equal(status.status, 200, `${who}: ${status.text}`);
  assert.deepEqual(Object.keys(JSON.parse(status.text)).sort(), ["paths", "releaseVersion", "storage", "user"]);
  assert.ok(!status.text.includes("db-password") && !status.text.includes("postgresql:"), "no database address in the status");
  const snap = await call("POST", "/box/snap", headers, { label: who });
  assert.equal(snap.status, 200, `${who}: ${snap.text}`);
  assert.equal(JSON.parse(snap.text).memoryIncluded, false, "the answer tells that the database dump failed");
  assert.ok(fs.existsSync(path.join(snapshotDir, `${JSON.parse(snap.text).snapshotId}.tar.gz`)), "the snapshot is on the disk");
}

assert.ok(warnings.some((line) => line.includes("pg_dump skipped")), "the log tells that the dump failed");
assert.ok(!warnings.join("\n").includes("db-password"), "no database password in the log");

// A snapshot that fails, for example on a full disk, leaves no files behind.
const filesBefore = fs.readdirSync(snapshotDir).sort();
const fakeBin = path.join(tmp, "bin");
fs.mkdirSync(fakeBin);
fs.writeFileSync(path.join(fakeBin, "tar"), '#!/bin/sh\necho part > "$2"\necho "No space left on device" >&2\nexit 1\n', { mode: 0o755 });
const oldPath = process.env.PATH;
process.env.PATH = `${fakeBin}:${oldPath}`;
assert.equal((await call("POST", "/box/snap", owner, {})).status, 500);
process.env.PATH = oldPath;
assert.deepEqual(fs.readdirSync(snapshotDir).sort(), filesBefore, "a failed snapshot frees its space");

// A shared snapshot from the box of another owner.
const otherBox = {
  schemaVersion: 1, snapshotId: "2026-01-01T00-00-00-000Z", label: "seed", createdAt: "2026-01-01T00:00:00.000Z", releaseVersion: "0.1.0",
  joshuArozUser: "other-owner@example.com", gbrainStrategy: "rebuild", storageBackend: "gcs", storageBoxId: "shared",
  storageKey: "gs://bucket/boxes/shared/2026-01-01T00-00-00-000Z.tar.gz", components: [{ name: "archive", path: "a", sha256: "0", bytes: 12 }],
};
fs.writeFileSync(path.join(snapshotDir, `${otherBox.snapshotId}.json`), JSON.stringify(otherBox));
const list = await call("GET", "/box/snapshots", owner);
assert.equal(list.status, 200, list.text);
const { snapshots } = JSON.parse(list.text);
assert.deepEqual(snapshots.map((snapshot) => snapshot.label), ["the box itself", "owner", "seed"]);
assert.ok(snapshots[0].bytes > 0);
const allowed = ["bytes", "createdAt", "label", "memoryIncluded", "releaseVersion", "snapshotId", "storageBackend", "storageBoxId"];
for (const snapshot of snapshots) assert.deepEqual(Object.keys(snapshot).filter((key) => !allowed.includes(key)), []);
assert.ok(!list.text.includes("other-owner"), "no email of another owner in the list");

// Only a command on the box shares a snapshot, restores one, or resets the box.
const before = fs.readdirSync(snapshotDir).length;
for (const [route, body] of [["snap", { shared: true }], ["restore", { snapshotId: snapshots[0].snapshotId }], ["factory-reset", { mode: "soft" }], ["factory-reset", { mode: "hard", confirm: true }]]) {
  assert.equal((await call("POST", `/box/${route}`, owner, body)).status, 403, `owner: ${route}`);
}
assert.equal(fs.readdirSync(snapshotDir).length, before);
assert.equal(fs.readFileSync(path.join(desktop, "note.txt"), "utf8"), "hello", "the files of the owner stay");
// The box itself gets past the check: the route asks for the snapshot id.
assert.equal((await call("POST", "/box/restore", {}, {})).status, 400);

// The page offers no button for a route that refuses the browser.
const page = fs.readFileSync(new URL("../arozos/system-setting/box-state.html", import.meta.url), "utf8");
for (const route of ["/restore", "/factory-reset"]) assert.ok(!page.includes(`"${route}"`), `the page calls ${route}`);
assert.ok(!page.includes("shared:"), "the page asks for no shared snapshot");

server.close();
arozos.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log("box state access: ok");
process.exit(0);
