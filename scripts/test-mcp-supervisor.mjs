#!/usr/bin/env npx tsx
/**
 * The MCP supervisor (change gateway-restart-on-real-fault): a slow health answer starts nothing and
 * restarts no gateway; a stopped server starts at once; only a new process asks for a gateway reload.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import http from "node:http";
import { createMcpSupervisorTick } from "../src/mcpSupervisor.ts";
import { probeMcpHttpHealth, readMcpHttpHealth } from "../src/mcpDependencyHealth.ts";

const LABEL = "connectors MCP";

function supervisor(answers, { onStart } = {}) {
  const starts = [];
  const restarted = [];
  const queue = [...answers];
  const tick = createMcpSupervisorTick({
    projectRoot: ".",
    minRestartIntervalMs: 0,
    dependencies: () => [{ label: LABEL, healthUrl: "http://test/health", required: true }],
    probe: async () => queue.shift(),
    startService: async (label) => {
      starts.push(label);
      await onStart?.();
    },
    onServiceRestarted: (label) => restarted.push(label),
  });
  return { starts, restarted, run: async () => { while (queue.length) await tick(); } };
}

const ready = (pid) => ({ state: "ready", pid });
const failing = { state: "failing" };
const stopped = { state: "stopped" };

// One or two slow answers: no start script, no gateway reload.
{
  const s = supervisor([ready(10), failing, ready(10), failing, failing, ready(10)]);
  await s.run();
  assert.deepEqual(s.starts, []);
  assert.deepEqual(s.restarted, []);
}

// Three failed probes in a row run the start script. The script keeps the running process, so no reload.
{
  const s = supervisor([ready(10), failing, failing, failing, ready(10)]);
  await s.run();
  assert.deepEqual(s.starts, [LABEL]);
  assert.deepEqual(s.restarted, [], "the same process came back");
}

// The Joshu API is slow, the server itself runs: never a start, however long it takes.
{
  const s = supervisor([ready(10), ...Array(10).fill({ state: "waiting", pid: 10 }), ready(10)]);
  await s.run();
  assert.deepEqual(s.starts, []);
  assert.deepEqual(s.restarted, []);
}

// A stopped server starts on the first probe, and its new process asks for one reload.
{
  const s = supervisor([ready(10), stopped, ready(11), ready(11)]);
  await s.run();
  assert.deepEqual(s.starts, [LABEL]);
  assert.deepEqual(s.restarted, [LABEL]);
}

// The first good probe after the start of the Joshu API is no restart.
{
  const s = supervisor([stopped, ready(10)]);
  await s.run();
  assert.deepEqual(s.restarted, []);
}

// A start that takes long does not stop the checks of the other servers.
{
  let release;
  const blocked = new Promise((resolve) => (release = resolve));
  const probed = [];
  const tick = createMcpSupervisorTick({
    projectRoot: ".",
    dependencies: () => ["slow", "other"].map((label) => ({ label, healthUrl: label, required: true })),
    probe: async (url) => {
      probed.push(url);
      return url === "slow" ? stopped : ready(1);
    },
    startService: () => blocked,
  });
  const first = tick();
  await new Promise((r) => setImmediate(r));
  await tick();
  assert.deepEqual(probed, ["slow", "other", "other"]);
  release();
  await first;
}

// The health answers on the wire.
{
  let reply;
  const server = http.createServer((_req, res) => reply(res));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}/health`;
  const json = (status, body) => (res) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));

  reply = json(200, { ok: true, ready: true, pid: 7, joshu: { ok: true } });
  assert.deepEqual(await readMcpHttpHealth(url), { state: "ready", pid: 7 });
  assert.equal(await probeMcpHttpHealth(url), true);
  reply = json(503, { ok: false, ready: false, pid: 7, joshu: { ok: false } });
  assert.deepEqual(await readMcpHttpHealth(url), { state: "waiting", pid: 7 });
  assert.equal(await probeMcpHttpHealth(url), false, "not ready to serve tools");
  reply = json(503, { ok: false });
  assert.deepEqual(await readMcpHttpHealth(url), { state: "failing" });
  reply = () => {};
  assert.deepEqual(await readMcpHttpHealth(url, 30), { state: "failing" }, "no answer in time");
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  assert.deepEqual(await readMcpHttpHealth(url), { state: "stopped" });
}

// No second loop: box start has no watchdog of its own for these servers.
const vpsStart = readFileSync(new URL("../deploy/scripts/vps-start.sh", import.meta.url), "utf8");
assert.doesNotMatch(vpsStart, /connectors MCP unhealthy|composio MCP guard unhealthy/);

console.log("test-mcp-supervisor: ok");
