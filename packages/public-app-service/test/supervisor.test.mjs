import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import { RestartPolicy, Supervisor, isOwnSocket, readStartCommand } from "../dist/supervisor.js";

const FOREVER = "console.log('up ' + process.env.CARRIER_KEY); setInterval(() => {}, 1000)";
const CRASH = "console.error('boom'); process.exit(3)";

let dir;
let supervisor;
let launches;
let children;
let memory;
let hostOk;
let logs;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await sleep(10);
  }
  assert.fail(`timeout: ${what}; log: ${logs.join(" | ")}`);
}

function writeApp(name, command, secrets) {
  const code = path.join(dir, "a", name, "app");
  mkdirSync(code, { recursive: true });
  if (command !== null) writeFileSync(path.join(code, "joshu-app.json"), JSON.stringify({ start: command }));
  if (secrets) writeFileSync(path.join(dir, "a", name, "secrets.env"), secrets);
}

function registry(...apps) {
  return {
    version: 1,
    nextUid: 20010,
    openDeletes: [],
    apps: apps.map((a, i) => ({ name: "pallets", uid: 20000 + i, hostname: `box-${a.name ?? "pallets"}.pub.example.com`, state: "online", access: "anyone", previewLinks: [], restartNonce: 0, createdAt: "", ...a })),
  };
}

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "pa-sv-"));
  launches = [];
  children = new Map();
  memory = new Map();
  hostOk = true;
  logs = [];
  supervisor = new Supervisor({
    config: { joshuStateDir: path.join(dir, "s"), appsRoot: path.join(dir, "a"), gatePort: 0, memoryMb: 512, sandboxScript: "", bridgeScript: "", desktopHostname: "", appsDomain: "" },
    log: (line) => logs.push(line),
    hostOk: () => hostOk,
    boxHostnames: () => ({ desktopHostname: "", appsDomain: "", appHostnames: [] }),
    timings: { backoffFirstMs: 10, backoffMaxMs: 40, failWindowMs: 60_000, failLimit: 5, memoryCheckMs: 20, memoryOverChecks: 3, probeStartingMs: 10, probeRunningMs: 10, stopGraceMs: 300 },
    system: {
      launch: (input) => {
        launches.push(input);
        const child = spawn(process.execPath, ["-e", input.command], { env: input.env, stdio: ["ignore", "pipe", "pipe"] });
        children.set(input.app.uid, child);
        return child;
      },
      giveFolder: async () => undefined,
      probe: async (paths) => isOwnSocket(paths.outSock),
      memoryMb: (uid) => memory.get(uid) ?? 10,
      signalAll: (uid, signal) => {
        const child = children.get(uid);
        if (!child || child.exitCode !== null || child.signalCode !== null) return 0;
        child.kill(signal);
        return 1;
      },
    },
  });
  supervisor.start();
});

afterEach(async () => {
  await supervisor.shutdown();
  rmSync(dir, { recursive: true, force: true });
});

test("an online public app starts in its folder with its own variables, and stops when it goes offline", async () => {
  writeApp("pallets", FOREVER, "CARRIER_KEY=abc123456\n");
  process.env.HERMES_API_KEY = "box-secret-value";
  supervisor.reconcile(registry({}));
  await until(() => supervisor.status().pallets?.answering, "the app answers");
  delete process.env.HERMES_API_KEY;
  assert.equal(launches.length, 1);
  assert.equal(launches[0].command, FOREVER);
  assert.equal(launches[0].env.CARRIER_KEY, "abc123456");
  assert.equal(launches[0].env.HERMES_API_KEY, undefined, "no variable of the box");
  assert.equal(launches[0].env.PORT, "8080");
  assert.equal(supervisor.status().pallets.running, true);
  supervisor.reconcile(registry({}));
  await sleep(50);
  assert.equal(launches.length, 1, "a second pass starts nothing");

  const kept = () => {
    try {
      return readFileSync(path.join(dir, "s", "public-apps", "output", "pallets.log"), "utf8").includes("up ");
    } catch {
      return false;
    }
  };
  await until(kept, "the output is kept");
  const output = readFileSync(path.join(dir, "s", "public-apps", "output", "pallets.log"), "utf8");
  assert.ok(output.includes("up [secret]") && !output.includes("abc123456"), output);

  supervisor.reconcile(registry({ state: "offline" }));
  await until(() => supervisor.status().pallets.running === false, "the app stops");
  await sleep(60);
  assert.equal(launches.length, 1, "a stopped app does not start again");
  assert.equal(isOwnSocket(path.join(dir, "a", "pallets", "run", "out.sock")), false, "the outbound proxy is closed");
});

test("a public app in preview runs only while a preview link is live", async () => {
  writeApp("pallets", FOREVER);
  supervisor.reconcile(registry({ state: "preview" }));
  await sleep(50);
  assert.equal(launches.length, 0);
  supervisor.reconcile(registry({ state: "preview", previewLinks: [{ tokenHash: "x", expiresAt: new Date(Date.now() + 60_000).toISOString() }] }));
  await until(() => supervisor.status().pallets?.running, "the app starts");
  supervisor.reconcile(registry({ state: "preview", previewLinks: [{ tokenHash: "x", expiresAt: new Date(Date.now() - 1).toISOString() }] }));
  await until(() => supervisor.status().pallets.running === false, "the app stops when the link ends");
});

test("a public app that ends starts again with a growing wait, is failing after 5 ends, and starts again after a restart request", async () => {
  writeApp("pallets", CRASH);
  supervisor.reconcile(registry({}));
  await until(() => supervisor.status().pallets?.failing, "the mark failing");
  assert.equal(launches.length, 5);
  const status = supervisor.status().pallets;
  assert.equal(status.running, false);
  assert.equal(status.lastExit.code, 3);
  assert.equal(status.lastExit.reason, "exit");
  supervisor.reconcile(registry({}));
  await sleep(120);
  assert.equal(launches.length, 5, "a failing app waits for a restart request");

  writeApp("pallets", FOREVER);
  supervisor.reconcile(registry({ restartNonce: 1 }));
  await until(() => supervisor.status().pallets.answering, "the app runs after the restart request");
  assert.equal(supervisor.status().pallets.failing, false);
  assert.equal(supervisor.status().pallets.restartNonce, 1);
  assert.equal(launches.length, 6);
});

test("a restart request stops the running process and starts a new one", async () => {
  writeApp("pallets", FOREVER);
  supervisor.reconcile(registry({}));
  await until(() => supervisor.status().pallets?.running, "first start");
  const first = children.get(20000);
  supervisor.reconcile(registry({ restartNonce: 1 }));
  await until(() => launches.length === 2 && supervisor.status().pallets.running, "second start");
  assert.notEqual(first.exitCode ?? first.signalCode, null, "the first process ended");
  assert.notEqual(children.get(20000), first);
});

test("a public app over its memory share for three checks is restarted, and the status says why", async () => {
  writeApp("pallets", FOREVER);
  supervisor.reconcile(registry({}));
  await until(() => supervisor.status().pallets?.running, "start");
  memory.set(20000, 700);
  await until(() => supervisor.status().pallets.lastExit?.reason === "memory", "the restart for memory");
  memory.set(20000, 10);
  await until(() => launches.length === 2 && supervisor.status().pallets.running, "the app runs again");
  assert.match(readFileSync(path.join(dir, "s", "public-apps", "output", "pallets.log"), "utf8") + logs.join("\n"), /memory share of 512 MB/);
});

test("without a start command the public app does not start, and the output says what to write", async () => {
  writeApp("pallets", null);
  supervisor.reconcile(registry({}));
  await until(() => supervisor.status().pallets?.failing, "failing");
  assert.equal(launches.length, 0);
  assert.match(readFileSync(path.join(dir, "s", "public-apps", "output", "pallets.log"), "utf8"), /joshu-app\.json/);
});

test("a failed step of the app sandbox is recorded as a failed start with its own reason", async () => {
  writeApp("pallets", "process.exit(70)");
  supervisor.reconcile(registry({}));
  await until(() => supervisor.status().pallets?.failing, "failing");
  assert.equal(supervisor.status().pallets.lastExit.reason, "sandbox");
  assert.match(readFileSync(path.join(dir, "s", "public-apps", "output", "pallets.log"), "utf8"), /could not build the app sandbox/);
});

test("no public app starts when the host test failed", async () => {
  writeApp("pallets", FOREVER);
  hostOk = false;
  supervisor.reconcile(registry({}));
  await sleep(80);
  assert.equal(launches.length, 0);
  assert.equal(supervisor.status().pallets.running, false);
});

test("a public app that leaves the registry stops, and other public apps keep running", async () => {
  writeApp("pallets", FOREVER);
  writeApp("quotes", FOREVER);
  supervisor.reconcile(registry({}, { name: "quotes" }));
  await until(() => supervisor.status().pallets?.running && supervisor.status().quotes?.running, "both start");
  supervisor.reconcile(registry({}));
  await until(() => children.get(20001).exitCode !== null || children.get(20001).signalCode !== null, "quotes stops");
  assert.equal(supervisor.status().quotes, undefined);
  assert.equal(supervisor.status().pallets.running, true);
});

test("restart policy", () => {
  let now = 0;
  const policy = new RestartPolicy({ backoffFirstMs: 1000, backoffMaxMs: 60_000, failWindowMs: 600_000, failLimit: 5 }, () => now);
  const waits = [];
  for (let i = 0; i < 4; i += 1) {
    const r = policy.recordEnd(100);
    assert.equal(r.failing, false);
    waits.push(r.waitMs);
    now += r.waitMs;
  }
  assert.deepEqual(waits, [1000, 2000, 4000, 8000]);
  assert.equal(policy.recordEnd(100).failing, true);
  policy.reset();
  assert.deepEqual(policy.recordEnd(100), { failing: false, waitMs: 1000 });
  // Ends that are far apart never give the mark failing, and the wait stays under the maximum.
  const slow = new RestartPolicy({ backoffFirstMs: 1000, backoffMaxMs: 60_000, failWindowMs: 600_000, failLimit: 5 }, () => now);
  for (let i = 0; i < 20; i += 1) {
    const r = slow.recordEnd(200_000);
    assert.equal(r.failing, false);
    assert.ok(r.waitMs <= 60_000);
    now += 200_000;
  }
  assert.equal(slow.recordEnd(700_000).waitMs <= 60_000, true);
});

test("start command reader", () => {
  writeApp("x", "node server.js");
  assert.deepEqual(readStartCommand(path.join(dir, "a", "x", "app", "joshu-app.json")), { command: "node server.js" });
  writeFileSync(path.join(dir, "a", "x", "app", "joshu-app.json"), "{not json");
  assert.ok(readStartCommand(path.join(dir, "a", "x", "app", "joshu-app.json")).problem);
  writeFileSync(path.join(dir, "a", "x", "app", "joshu-app.json"), '{"start": 5}');
  assert.ok(readStartCommand(path.join(dir, "a", "x", "app", "joshu-app.json")).problem);
});
