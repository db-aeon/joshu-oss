/**
 * The public app service (change public-apps, design.md, D4). One process of the box that holds the
 * supervisor, the public app gate, and the outbound proxy of each public app.
 *
 * The Joshu API is the only writer of the public app registry. This service reads the registry and
 * brings the running public apps in line with it. It writes its status to a file for the Joshu API.
 * It never changes the state of a public app.
 */
import { mkdirSync, renameSync, writeFileSync } from "node:fs";

import { loadConfig } from "./config.js";
import { CookieSigner, loadGateKey } from "./cookies.js";
import { Gate, createGateServer } from "./gate.js";
import { runHostTest } from "./hostTest.js";
import { registryReader } from "./registryReader.js";
import { gateKeyFile, publicAppsStateDir, registryFile, statusFile, visitorsFile } from "./shared/paths.js";
import type { HostCheck, ServiceStatus } from "./shared/status.js";
import { Supervisor } from "./supervisor.js";
import { VisitorCounter } from "./visitors.js";

const REGISTRY_POLL_MS = 1_000;
const STATUS_WRITE_MS = 15_000;

function log(line: string): void {
  console.log(`[public-app-service] ${line}`);
}

async function main(): Promise<void> {
  const config = loadConfig();
  const stateDir = publicAppsStateDir(config.joshuStateDir);
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(config.appsRoot, { recursive: true, mode: 0o755 });

  const registryPath = registryFile(config.joshuStateDir);
  const registry = registryReader(registryPath, log);

  let host: HostCheck = { ok: false, reason: "The host test has not finished.", checkedAt: new Date().toISOString() };
  const visitors = new VisitorCounter(visitorsFile(config.joshuStateDir));

  let statusTimer: ReturnType<typeof setTimeout> | null = null;
  const writeStatus = (): void => {
    if (statusTimer) clearTimeout(statusTimer);
    statusTimer = null;
    const apps: ServiceStatus["apps"] = {};
    for (const [name, status] of Object.entries(supervisor.status())) apps[name] = { ...status, visitorsToday: visitors.today(name) };
    const status: ServiceStatus = { version: 1, updatedAt: new Date().toISOString(), pid: process.pid, host, apps };
    try {
      const file = statusFile(config.joshuStateDir);
      const temp = `${file}.${process.pid}.tmp`;
      writeFileSync(temp, `${JSON.stringify(status, null, 2)}\n`, { mode: 0o600 });
      renameSync(temp, file);
    } catch (error) {
      log(`cannot write the status file: ${(error as Error).message}`);
    }
  };
  const statusSoon = (): void => {
    if (statusTimer) return;
    statusTimer = setTimeout(writeStatus, 200);
  };

  const supervisor = new Supervisor({
    config,
    log,
    hostOk: () => host.ok,
    boxHostnames: () => ({ desktopHostname: config.desktopHostname, appsDomain: config.appsDomain, appHostnames: registry.current().apps.map((a) => a.hostname) }),
    onChange: statusSoon,
  });

  const gate = new Gate({
    registry: () => registry.current(),
    appsRoot: config.appsRoot,
    signer: new CookieSigner(loadGateKey(gateKeyFile(config.joshuStateDir))),
    isFailing: (name) => supervisor.status()[name]?.failing === true,
    countVisitor: (name, visitor) => visitors.count(name, visitor),
    log,
  });
  const server = createGateServer(gate, log);
  server.listen(config.gatePort, "127.0.0.1", () => log(`public app gate listens on 127.0.0.1:${config.gatePort}`));

  // The gate answers before the host test ends, so a visitor gets the wait page and not an error of Caddy.
  writeStatus();
  supervisor.endLeftovers(registry.current());
  host = await runHostTest(config);
  log(host.ok ? "host test passed" : `host test FAILED, no public app starts: ${host.reason}`);
  supervisor.start();
  supervisor.reconcile(registry.current());
  writeStatus();

  const poll = setInterval(() => {
    // Each tick, also without a change of the file: a preview link can end, and then its public app stops.
    supervisor.reconcile(registry.current());
  }, REGISTRY_POLL_MS);
  const heartbeat = setInterval(writeStatus, STATUS_WRITE_MS);

  let ending = false;
  const end = (signal: string): void => {
    if (ending) return;
    ending = true;
    log(`${signal}: stopping the public apps`);
    clearInterval(poll);
    clearInterval(heartbeat);
    server.close();
    server.closeAllConnections?.();
    void supervisor.shutdown().finally(() => {
      visitors.flush();
      writeStatus();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 8_000).unref();
  };
  process.on("SIGTERM", () => end("SIGTERM"));
  process.on("SIGINT", () => end("SIGINT"));
}

main().catch((error) => {
  console.error(`[public-app-service] fatal: ${(error as Error).stack ?? error}`);
  process.exit(1);
});
