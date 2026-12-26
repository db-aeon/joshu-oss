#!/usr/bin/env npx tsx
/**
 * Change gateway-start-after-stop (issue #431): a new Hermes gateway starts only after the
 * process of the stopped gateway ended, and a start that comes during a stop is not lost.
 *
 * The test runs the real HermesApiRunner with a small program in place of the hermes binary.
 * The program does what Hermes does on a box: it closes the api_server port, removes
 * gateway.pid, and can then live on for a while. A new gateway refuses to start in that time.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

const tmp = mkdtempSync(path.join(tmpdir(), "joshu-gateway-stop-"));
const home = path.join(tmp, "home");
mkdirSync(home);
process.env.HERMES_HOME = home;

/** One small server answers for every MCP server, so the runner finds them ready. */
const mcp = http.createServer((_req, res) => res.end(JSON.stringify({ ok: true, ready: true })));
await new Promise((resolve) => mcp.listen(0, "127.0.0.1", resolve));
const mcpUrl = `http://127.0.0.1:${mcp.address().port}`;
process.env.GBRAIN_MCP_HTTP_URL = mcpUrl;
process.env.JOSHU_CONNECTORS_MCP_HTTP_URL = mcpUrl;
delete process.env.COMPOSIO_API_KEY;

/** A free port for the api_server of the fake gateway. */
const port = await new Promise((resolve) => {
  const probe = http.createServer().listen(0, "127.0.0.1", () => {
    const { port: free } = probe.address();
    probe.close(() => resolve(free));
  });
});

const binary = path.join(tmp, "hermes");
const optionsFile = path.join(home, "fake-options.json");
const eventsFile = path.join(home, "fake-events.log");
writeFileSync(
  binary,
  `#!${process.execPath}
const fs = require("node:fs");
const http = require("node:http");
const home = ${JSON.stringify(home)};
const pidFile = home + "/gateway.pid";
const hostRecord = home + "/host-record";
const event = (text) => fs.appendFileSync(${JSON.stringify(eventsFile)}, text + " " + process.pid + "\\n");
const read = (file) => { try { return JSON.parse(fs.readFileSync(file, "utf8")).pid; } catch { return 0; } };
const alive = (pid) => { try { return pid > 0 && (process.kill(pid, 0), true); } catch { return false; } };
if (process.argv[3] === "stop") {
  const pid = read(pidFile);
  if (!alive(pid)) process.exit(1);
  process.kill(pid, "SIGTERM");
  const since = Date.now();
  setInterval(() => { if (!alive(pid) || Date.now() - since > 1000) process.exit(0); }, 50);
} else {
  if (alive(read(hostRecord)) && read(pidFile) !== read(hostRecord)) {
    event("refused");
    process.exit(1);
  }
  const { drainMs = 0, lingerMs = 0 } = JSON.parse(fs.readFileSync(${JSON.stringify(optionsFile)}, "utf8"));
  const record = JSON.stringify({ pid: process.pid });
  fs.writeFileSync(hostRecord, record);
  fs.writeFileSync(pidFile, record);
  const server = http.createServer((_req, res) => res.end("ok")).listen(${port}, "127.0.0.1", () => event("ready"));
  let stopping = false;
  process.on("SIGTERM", () => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => {
      event("drained");
      server.closeAllConnections();
      server.close();
      fs.rmSync(pidFile, { force: true });
      setTimeout(() => process.exit(0), lingerMs);
    }, drainMs);
  });
}
`,
);
chmodSync(binary, 0o755);

const { HermesApiRunner } = await import("../src/hermesApi.ts");

function newRunner(options) {
  writeFileSync(optionsFile, JSON.stringify(options));
  writeFileSync(eventsFile, "");
  const runner = new HermesApiRunner({
    binary,
    apiBaseUrl: `http://127.0.0.1:${port}`,
    apiKey: "test",
    autoStartGateway: true,
  });
  runner["ensureJoshuHermesConfig"] = async () => undefined;
  runner["releaseStaleGbrainMcp"] = async () => undefined;
  runner["startMcpGatewayWatchdog"] = () => undefined;
  return runner;
}

const events = (name) =>
  readFileSync(eventsFile, "utf8").split("\n").filter((line) => line.startsWith(`${name} `)).map((line) => Number(line.split(" ")[1]));

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** On Linux an ended child keeps its PID until Node reads its exit code, some milliseconds later. */
async function ended(pid) {
  for (let i = 0; i < 50 && alive(pid); i += 1) await sleep(20);
  return !alive(pid);
}

function within(ms, promise, what) {
  let timer;
  const limit = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${what}: not done after ${ms / 1000} s`)), ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Stop the gateway of a test for good, so the next test starts with none. */
async function end(runner) {
  const pid = runner["gateway"]?.pid;
  runner["gatewayAutoStart"] = false;
  if (pid && alive(pid)) process.kill(pid, "SIGKILL");
  while (pid && alive(pid)) await sleep(20);
  rmSync(path.join(home, "gateway.pid"), { force: true });
}

const quiet = console.warn;
try {
  console.warn = () => undefined;

  // The old process lives 4 s after it removed gateway.pid. The next start waits, so it is not refused.
  {
    const runner = newRunner({ lingerMs: 4_000 });
    await runner.ensureGatewayReady();
    const [first] = events("ready");
    await within(30_000, runner.prepareGatewayAfterMcpBoot(), "restart after the MCP boot");
    assert.deepEqual(events("refused"), [], "no start while the old process lives");
    assert.equal(await ended(first), true);
    assert.equal(events("ready").length, 2, "one new gateway");
    await end(runner);
  }

  // A jChat window connects again while the gateway stops. Its start must not count the old process as the new one.
  {
    const runner = newRunner({ lingerMs: 3_000 });
    await runner.ensureGatewayReady();
    const restart = runner.prepareGatewayAfterMcpBoot();
    while (existsSync(path.join(home, "gateway.pid"))) await sleep(20);
    await within(30_000, Promise.all([runner.ensureGatewayReady(), restart]), "start during a stop");
    assert.equal(events("ready").length, 2, "one new gateway for both callers");
    assert.equal(runner["gatewayRuns"](), true, "the Joshu API knows the new process");
    await end(runner);
  }

  // Auto-start goes off during a stop: a caller that waits gets an error and starts nothing.
  {
    const runner = newRunner({ lingerMs: 1_000 });
    await runner.ensureGatewayReady();
    const off = runner.setGatewayEnabled(false);
    const wait = assert.rejects(runner.ensureGatewayReady(), /not running/);
    await within(20_000, Promise.all([off, wait]), "stop with auto-start off");
    assert.equal(events("ready").length, 1);
    await end(runner);
  }

  // A gateway that still has its PID record drains a turn. It gets more than the 10 s of a finished stop.
  // After the record is gone, a process that never ends gets SIGKILL.
  {
    const runner = newRunner({ drainMs: 12_000, lingerMs: 600_000 });
    await runner.ensureGatewayReady();
    const [first] = events("ready");
    const startedAt = Date.now();
    await within(60_000, runner["stopGateway"](), "stop of a process that never ends");
    assert.deepEqual(events("drained"), [first], "the drain finished before SIGKILL");
    assert.equal(await ended(first), true, "SIGKILL ended the process");
    assert.ok(Date.now() - startedAt >= 21_000, "10 s of grace after the drain");
    await end(runner);
  }

  // A signal ends the gateway, so it has no exit code. The next caller gets a new gateway.
  {
    const runner = newRunner({});
    await runner.ensureGatewayReady();
    process.kill(events("ready")[0], "SIGKILL");
    while (runner["gateway"].signalCode === null) await sleep(20);
    await within(20_000, runner.ensureGatewayReady(), "start after a kill");
    assert.equal(events("ready").length, 2);
    await end(runner);
  }

  // gateway.pid names an unrelated process: no signal, and no wait for it.
  {
    const runner = newRunner({});
    const unrelated = spawn(process.execPath, ["-e", "setInterval(() => {}, 1 << 30)"], { stdio: "ignore" });
    writeFileSync(path.join(home, "gateway.pid"), JSON.stringify({ pid: unrelated.pid }));
    await within(8_000, runner["waitForGatewayExit"](unrelated.pid), "wait for an unrelated process");
    assert.equal(alive(unrelated.pid), true);
    unrelated.kill("SIGKILL");
    await end(runner);
  }

  console.log("test-gateway-stop-wait: ok");
} finally {
  console.warn = quiet;
  for (const file of ["host-record", "gateway.pid"]) {
    try {
      process.kill(JSON.parse(readFileSync(path.join(home, file), "utf8")).pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  mcp.closeAllConnections();
  mcp.close();
  rmSync(tmp, { recursive: true, force: true });
}
// An HTTP connection of a failed start may still be open.
process.exit(process.exitCode ?? 0);
