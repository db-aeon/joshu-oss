#!/usr/bin/env npx tsx
/**
 * Hermes gateway restarts wait while turns are in flight or the owner is on a
 * live call (canary box 2026-09-26: five restarts under live turns), and go
 * ahead once idle or after the deferral cap.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { mock } from "node:test";

const home = await mkdtemp(path.join(tmpdir(), "joshu-hermes-home-"));
process.env.HERMES_HOME = home;

const { HermesApiRunner } = await import("../src/hermesApi.ts");

/** The control socket of Hermes, with the answers of the test. */
async function fakeControlSocket(answers) {
  const server = net.createServer((conn) => {
    conn.on("error", () => undefined);
    conn.once("data", (chunk) => {
      const { verb } = JSON.parse(String(chunk));
      conn.end(`${JSON.stringify({ ok: true, id: 1, result: answers[verb] ?? {} })}\n`);
    });
  });
  await new Promise((resolve) => server.listen(path.join(home, "gateway.sock"), resolve));
  return server;
}

function newRunner(apiBaseUrl = "http://127.0.0.1:1") {
  const runner = new HermesApiRunner({ binary: "hermes", apiBaseUrl, apiKey: "test", autoStartGateway: true });
  const calls = { stops: 0, starts: 0 };
  runner["ensureJoshuHermesConfig"] = async () => undefined;
  runner["releaseStaleGbrainMcp"] = async () => undefined;
  runner["startMcpGatewayWatchdog"] = () => undefined;
  runner["stopGatewayDaemon"] = async () => void (calls.stops += 1);
  runner["waitForApiPortFree"] = async () => true;
  runner["startGateway"] = () => {
    if (runner["gateway"]) return;
    calls.starts += 1;
    runner["gateway"] = { exitCode: null, killed: false, kill: () => undefined };
  };
  return { runner, calls };
}

/** Change gateway-restart-on-real-fault. */
async function testGatewayWork() {
  // One small server answers for every MCP server, so the runner finds them ready.
  const mcp = http.createServer((_req, res) => res.end(JSON.stringify({ ok: true, ready: true })));
  await new Promise((resolve) => mcp.listen(0, "127.0.0.1", resolve));
  const mcpUrl = `http://127.0.0.1:${mcp.address().port}`;
  process.env.GBRAIN_MCP_HTTP_URL = mcpUrl;
  process.env.JOSHU_CONNECTORS_MCP_HTTP_URL = mcpUrl;
  delete process.env.COMPOSIO_API_KEY;

  const answers = { "active-work": { active_agents: 1 }, status: { gateway_state: "starting" } };
  const control = await fakeControlSocket(answers);
  try {
    // A jChat turn runs in the gateway, and the Joshu API itself has no turn in flight.
    {
      const { runner, calls } = newRunner();
      runner["health"] = async () => runner["gateway"] !== undefined;
      runner["startGateway"]();
      calls.starts = 0;
      await runner.prepareGatewayAfterMcpBoot();
      assert.equal(calls.stops, 0, "the boot nudge waits for the turn");
      assert.equal(runner["gatewayMcpReloadPending"], true, "and stays pending");

      await runner.ensureGatewayReady();
      assert.equal(calls.stops, 0);
      assert.equal(runner["gatewayMcpReloadPending"], true, "a deferred reload is not lost");

      answers["active-work"].active_agents = 0;
      await runner["reloadGatewayWhenMcpReady"]();
      assert.equal(calls.stops, 1, "the gateway restarts once it is idle");
      assert.equal(runner["gatewayMcpReloadPending"], false);
      await runner["reloadGatewayWhenMcpReady"]();
      assert.equal(calls.stops, 1, "and only once");
    }

    // A slow or failed health answer of the connectors MCP asks for no reload.
    {
      const { runner, calls } = newRunner();
      runner["health"] = async () => runner["gateway"] !== undefined;
      runner["startGateway"]();
      process.env.JOSHU_CONNECTORS_MCP_HTTP_URL = "http://127.0.0.1:1";
      await runner["reloadGatewayWhenMcpReady"]();
      await runner.ensureGatewayReady();
      process.env.JOSHU_CONNECTORS_MCP_HTTP_URL = mcpUrl;
      await runner["reloadGatewayWhenMcpReady"]();
      assert.equal(calls.stops, 0);

      runner.reloadGatewayAfterMcpRestart("gbrain MCP");
      assert.equal(runner["gatewayMcpReloadPending"], false, "gbrain needs no gateway restart");
    }

    // A gateway that starts slowly keeps its process, also after the old 45 s limit.
    {
      const { runner, calls } = newRunner();
      const startedAt = Date.now();
      mock.timers.enable({ apis: ["Date"], now: startedAt });
      let probes = 0;
      runner["health"] = async () => {
        probes += 1;
        mock.timers.setTime(startedAt + probes * 40_000);
        return probes > 4;
      };
      await runner.ensureGatewayReady();
      mock.timers.reset();
      assert.equal(calls.starts, 1);
      assert.equal(calls.stops, 0, "no replace while Hermes still starts");
    }

    // Hermes says that its start is finished, and nothing listens on the api_server port: replace.
    {
      answers.status.gateway_state = "degraded";
      const { runner, calls } = newRunner();
      const startedAt = Date.now();
      mock.timers.enable({ apis: ["Date"], now: startedAt });
      let probes = 0;
      runner["health"] = async () => {
        probes += 1;
        mock.timers.setTime(startedAt + probes * 12_000);
        return calls.stops > 0;
      };
      await runner.ensureGatewayReady();
      mock.timers.reset();
      assert.equal(calls.stops, 1);
      assert.equal(calls.starts, 2);
    }
  } finally {
    await new Promise((resolve) => control.close(resolve));
    mcp.closeAllConnections();
    await new Promise((resolve) => mcp.close(resolve));
  }
}

try {
  const runner = new HermesApiRunner({
    binary: "hermes",
    apiBaseUrl: "http://127.0.0.1:1",
    apiKey: "test",
    autoStartGateway: false,
  });
  const defer = (reason) => runner["deferGatewayRestartIfBusy"](reason);

  assert.equal(await defer("idle"), false, "idle gateway restarts right away");

  runner["inFlightTurns"] = 1;
  assert.equal(await defer("MCP catalog refresh"), true, "a turn in flight defers the restart");
  runner["inFlightTurns"] = 0;
  assert.equal(await defer("MCP catalog refresh"), false, "turn finished — restart now (ends the deferral window)");

  let onCall = true;
  runner.addGatewayBusyProbe(async () => (onCall ? "owner is on a live call" : undefined));
  mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-09-27T00:15:00Z") });
  assert.equal(await defer("cloud browser CDP"), true, "a live call defers the restart");
  mock.timers.setTime(Date.parse("2026-09-27T00:20:00Z"));
  assert.equal(await defer("cloud browser CDP"), true, "still deferring inside the cap");
  mock.timers.setTime(Date.parse("2026-09-27T00:26:00Z"));
  assert.equal(await defer("cloud browser CDP"), false, "after the cap the restart goes ahead");
  onCall = false;
  assert.equal(await defer("MCP catalog refresh"), false, "idle again");
  mock.timers.reset();

  // applyConfigAndAwaitGatewayRestart (change slack-connect): resolves only when a
  // new gateway process answers, tells the caller once while a busy gateway waits,
  // and keeps the busy wait (it never restarts by itself).
  runner["applyConfigAndReloadGatewayInBackground"] = async () => undefined;
  runner["health"] = async () => true;
  assert.deepEqual(
    await runner.applyConfigAndAwaitGatewayRestart("test", { pollMs: 1 }),
    { restarted: false },
    "auto-start off: nothing to wait for",
  );
  runner["gatewayAutoStart"] = true;
  runner["inFlightTurns"] = 1;
  const waiting = [];
  const restart = runner.applyConfigAndAwaitGatewayRestart("Slack settings", {
    pollMs: 2,
    onWaiting: (busy) => waiting.push(busy),
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(waiting, ["1 Hermes turn(s) in flight"], "onWaiting gets the busy reason once");
  runner["inFlightTurns"] = 0;
  runner["gatewayStartCount"] += 1;
  assert.deepEqual(await restart, { restarted: true }, "resolves after a new gateway process answers");
  assert.deepEqual(
    await runner.applyConfigAndAwaitGatewayRestart("no start", { pollMs: 1, timeoutMs: 15 }),
    { restarted: false },
    "times out when no new gateway process starts",
  );
  runner["gatewayAutoStart"] = false;

  await testGatewayWork();
  console.log("test-gateway-restart-guard: ok");
} finally {
  mock.timers.reset();
  await rm(home, { recursive: true, force: true });
}
