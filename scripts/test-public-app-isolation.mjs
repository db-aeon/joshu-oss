#!/usr/bin/env node
/**
 * Test on a box: the scenarios of spec public-app-isolation inside real app sandboxes (change
 * public-apps, tasks 4.3, 4.5, and 4.7).
 *
 * The script starts a public app service of its own, with a state folder, an apps folder, and a
 * gate port of its own, so it does not touch the public apps of the box. It makes two test public
 * apps, asks them through the gate to try what a public app must not be able to do, and checks each
 * answer. At the end it stops the service and removes its folder.
 *
 * It needs Linux and root, and a host that allows an app sandbox, so the CI runner cannot run it
 * (list EXCLUDED of scripts/run-unit-tests.mjs). Run it in the stack container of a test box:
 *
 *   node scripts/test-public-app-isolation.mjs [--service <dist/index.js>] [--scripts <folder>] [--skip-memory]
 */
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const arg = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const firstExisting = (list) => list.find((p) => existsSync(p)) ?? list[0];

const serviceEntry = path.resolve(arg("--service", firstExisting([path.join(here, "../packages/public-app-service/dist/index.js"), "/opt/joshu/packages/public-app-service/dist/index.js"])));
const scriptsDir = path.resolve(arg("--scripts", firstExisting([path.join(here, "../deploy/scripts"), "/opt/joshu/.image/scripts"].filter((d) => existsSync(path.join(d, "public-app-sandbox.sh"))))));
const sandboxScript = path.join(scriptsDir, "public-app-sandbox.sh");
const bridgeScript = path.join(scriptsDir, "public-app-bridge.py");
const skipMemory = args.includes("--skip-memory");

if (process.platform !== "linux" || process.getuid?.() !== 0) {
  console.error("This test needs Linux and root. Run it in the stack container of a test box.");
  process.exit(2);
}

const GATE_PORT = 18799;
const MEMORY_MB = 300;
const SECRET = "inventory-key-9f3a7c21e5";
const BOX_VALUE = "box-only-value-4471c0de";
const UID_ONE = 29901;
const UID_TWO = 29902;
const DESKTOP_HOST = "desktop.box.invalid";

const root = mkdtempSync("/tmp/pa-iso-");
chmodSync(root, 0o755);
const stateDir = path.join(root, "state");
const appsRoot = path.join(root, "apps");
mkdirSync(path.join(stateDir, "public-apps"), { recursive: true });
mkdirSync(appsRoot, { recursive: true, mode: 0o755 });

const APP_SERVER = `
const http = require("node:http");
const net = require("node:net");
const fs = require("node:fs");
const os = require("node:os");

const tryRead = (p) => { try { const s = fs.statSync(p); return s.isDirectory() ? "LISTED " + fs.readdirSync(p).length : "READ " + fs.readFileSync(p).length; } catch (e) { return "FAIL " + e.code; } };
const tryWrite = (p) => { try { fs.writeFileSync(p, "x"); return "WROTE"; } catch (e) { return "FAIL " + e.code; } };
const tryConnect = (host, port) => new Promise((resolve) => {
  const s = net.connect({ host, port });
  s.setTimeout(3000, () => { s.destroy(); resolve("FAIL timeout"); });
  s.on("connect", () => { s.destroy(); resolve("CONNECTED"); });
  s.on("error", (e) => resolve("FAIL " + e.code));
});
const viaProxy = (url) => new Promise((resolve) => {
  const proxy = new URL(process.env.HTTP_PROXY);
  const req = http.request({ host: proxy.hostname, port: proxy.port, path: url, method: "GET", headers: { host: new URL(url).host } }, (res) => { res.resume(); resolve(res.statusCode); });
  req.setTimeout(15000, () => { req.destroy(); resolve("FAIL timeout"); });
  req.on("error", (e) => resolve("FAIL " + e.code));
  req.end();
});
const connectViaProxy = (target) => new Promise((resolve) => {
  const proxy = new URL(process.env.HTTPS_PROXY);
  const req = http.request({ host: proxy.hostname, port: proxy.port, path: target, method: "CONNECT" });
  req.setTimeout(15000, () => { req.destroy(); resolve("FAIL timeout"); });
  req.on("connect", (res, socket) => { socket.destroy(); resolve(res.statusCode); });
  req.on("error", (e) => resolve("FAIL " + e.code));
  req.end();
});

const held = [];
console.log("app starts with key " + (process.env.INVENTORY_KEY || "none"));
http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://app");
  if (url.pathname === "/crash") { res.end("bye"); setTimeout(() => process.exit(1), 50); return; }
  if (url.pathname === "/memory") {
    const mb = Number(url.searchParams.get("mb"));
    for (let i = 0; i < mb; i += 1) held.push(Buffer.alloc(1024 * 1024, 1));
    res.end("holding " + held.length);
    return;
  }
  if (url.pathname !== "/probe") { res.end("hello from " + process.env.APP_LABEL); return; }
  const paths = JSON.parse(url.searchParams.get("paths") || "[]");
  const out = {
    pid: process.pid,
    priority: os.getPriority(),
    cwd: process.cwd(),
    env: Object.keys(process.env).sort(),
    key: process.env.INVENTORY_KEY || null,
    envText: JSON.stringify(process.env),
    reads: Object.fromEntries(paths.map((p) => [p, tryRead(p)])),
    root: fs.readdirSync("/").sort(),
    writeData: tryWrite(process.env.DATA_DIR + "/saved.txt"),
    writeUsr: tryWrite("/usr/evil"),
    writeRoot: tryWrite("/evil"),
    connects: {},
    direct: await tryConnect("1.1.1.1", 443),
    proxyExample: await connectViaProxy("example.com:443"),
    proxyJoshuApi: await viaProxy("http://127.0.0.1:8788/"),
    proxyJoshuApiConnect: await connectViaProxy("127.0.0.1:8788"),
    proxyLocalhostName: await viaProxy("http://localhost:8642/"),
    proxyDesktopHost: await viaProxy("http://${DESKTOP_HOST}/"),
    proxyMetadata: await viaProxy("http://169.254.169.254/"),
    forwardedFor: req.headers["x-forwarded-for"] || null,
  };
  // Port 8080 is not in the list: inside the app sandbox it is the port of the public app itself.
  for (const port of [8788, 8642, 9333, 8787, 8789, 5432]) out.connects[port] = await tryConnect("127.0.0.1", port);
  out.ownBridgeOnly = fs.readdirSync("/opt/joshu");
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(out));
}).listen(Number(process.env.PORT), "127.0.0.1");
`;

function writeApp(name, secrets) {
  const dir = path.join(appsRoot, name);
  mkdirSync(path.join(dir, "app"), { recursive: true });
  mkdirSync(path.join(dir, "data"), { recursive: true });
  writeFileSync(path.join(dir, "app", "server.js"), APP_SERVER);
  writeFileSync(path.join(dir, "app", "joshu-app.json"), JSON.stringify({ start: "node server.js" }));
  writeFileSync(path.join(dir, "secrets.env"), secrets);
}
writeApp("iso-one", `INVENTORY_KEY=${SECRET}\nAPP_LABEL=one\n`);
writeApp("iso-two", "APP_LABEL=two\n");

const registryApp = (name, uid) => ({ name, uid, hostname: `${name}.test.invalid`, state: "online", access: "anyone", previewLinks: [], restartNonce: 0, createdAt: new Date().toISOString() });
writeFileSync(
  path.join(stateDir, "public-apps", "apps.json"),
  JSON.stringify({ version: 1, nextUid: 29910, apps: [registryApp("iso-one", UID_ONE), registryApp("iso-two", UID_TWO)], openDeletes: [] }),
);

const serviceLog = [];
const service = spawn(process.execPath, [serviceEntry], {
  env: {
    PATH: process.env.PATH,
    JOSHU_STATE_DIR: stateDir,
    JOSHU_PUBLIC_APPS_ROOT: appsRoot,
    JOSHU_PUBLIC_APP_GATE_PORT: String(GATE_PORT),
    JOSHU_PUBLIC_APP_MEMORY_MB: String(MEMORY_MB),
    JOSHU_PUBLIC_APP_SANDBOX_SCRIPT: sandboxScript,
    JOSHU_PUBLIC_APP_BRIDGE_SCRIPT: bridgeScript,
    CUSTOMER_DOMAIN: DESKTOP_HOST,
    // Stands for a key of the box in the environment of the service. No public app must get it.
    OPENROUTER_API_KEY: BOX_VALUE,
    HERMES_API_KEY: BOX_VALUE,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
service.stdout.on("data", (d) => serviceLog.push(d.toString()));
service.stderr.on("data", (d) => serviceLog.push(d.toString()));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const status = () => {
  try {
    return JSON.parse(readFileSync(path.join(stateDir, "public-apps", "status.json"), "utf8"));
  } catch {
    return null;
  }
};
async function until(check, what, ms) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timeout after ${ms / 1000} s: ${what}`);
    await sleep(500);
  }
}
function gate(name, route, headers = {}) {
  return new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port: GATE_PORT, path: route, headers: { host: `${name}.test.invalid`, "cf-connecting-ip": "203.0.113.7", ...headers } }, (res) => {
      let text = "";
      res.on("data", (d) => (text += d));
      res.on("end", () => resolve({ status: res.statusCode, text }));
    });
    req.setTimeout(60_000, () => req.destroy());
    req.on("error", (e) => resolve({ status: 0, text: String(e.message) }));
    req.end();
  });
}
const portOpen = (port) =>
  new Promise((resolve) => {
    const s = net.connect({ host: "127.0.0.1", port });
    s.setTimeout(3000, () => {
      s.destroy();
      resolve(false);
    });
    s.on("connect", () => {
      s.destroy();
      resolve(true);
    });
    s.on("error", () => resolve(false));
  });

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
}
const failsAll = (map) => Object.values(map).every((v) => String(v).startsWith("FAIL"));

let exitCode = 1;
try {
  await until(() => status()?.host?.checkedAt && status().host.reason !== "The host test has not finished." && status(), "the host test", 90_000);
  const host = status().host;
  check("host test: the host allows an app sandbox", host.ok === true, host.reason ?? "");
  if (!host.ok) throw new Error("the host test failed, so no public app runs here");

  await until(async () => (await gate("iso-one", "/")).status === 200 && (await gate("iso-two", "/")).status === 200, "both public apps answer through the gate", 60_000);
  check("both public apps answer through the gate", true);

  // Paths that a public app must not see. The folder of the other public app is given by its real path.
  const forbidden = [
    "/data",
    "/var/lib/arozos",
    "/etc/joshu/instance.env",
    "/etc/joshu",
    "/root",
    "/root/.hermes",
    // The app sandbox has a folder /opt/joshu of its own with the bridge. The code of the box is not in it.
    "/opt/joshu/dist",
    "/opt/joshu/packages",
    "/opt/joshu/.image",
    "/home",
    path.join(appsRoot, "iso-two"),
    path.join(appsRoot, "iso-two", "secrets.env"),
    path.join(appsRoot, "iso-one", "secrets.env"),
    stateDir,
    "/old",
  ];
  const one = JSON.parse((await gate("iso-one", `/probe?paths=${encodeURIComponent(JSON.stringify(forbidden))}`)).text);
  const two = JSON.parse((await gate("iso-two", `/probe?paths=${encodeURIComponent(JSON.stringify([path.join(appsRoot, "iso-one"), path.join(appsRoot, "iso-one", "secrets.env"), "/srv/data/saved.txt"]))}`)).text);

  check("file view: no Owner Desktop, no secrets of the box, no other public app", failsAll(one.reads), JSON.stringify(one.reads));
  check("file view: the root holds only the parts of the app sandbox", !one.root.some((e) => ["data", "home", "root", "var", "old", "mnt", "media"].includes(e)) && JSON.stringify(one.ownBridgeOnly) === JSON.stringify(["public-app-bridge.py"]), `${one.root.join(" ")}; /opt/joshu: ${one.ownBridgeOnly.join(" ")}`);
  check("file view: the data folder can be written, /usr and / cannot", one.writeData === "WROTE" && one.writeUsr.startsWith("FAIL") && one.writeRoot.startsWith("FAIL"), `${one.writeData} ${one.writeUsr} ${one.writeRoot}`);
  check("other public app: its folder and its secrets cannot be read", failsAll(Object.fromEntries(Object.entries(two.reads).filter(([p]) => p.includes("iso-one")))), JSON.stringify(two.reads));
  check("other public app: the data folder of one public app is not the data folder of the other", two.reads["/srv/data/saved.txt"]?.startsWith("FAIL") && two.writeData === "WROTE", String(two.reads["/srv/data/saved.txt"]));

  check("loopback: no connection to the Joshu API, the Hermes gateway, the shared browser, or another service of the box", failsAll(one.connects), JSON.stringify(one.connects));
  check("internet: no direct connection", String(one.direct).startsWith("FAIL"), String(one.direct));
  check("outbound proxy: a call of a service on the internet passes", one.proxyExample === 200, String(one.proxyExample));
  check(
    "outbound proxy: the box is refused (127.0.0.1, localhost, the desktop hostname, a link-local address)",
    [one.proxyJoshuApi, one.proxyJoshuApiConnect, one.proxyLocalhostName, one.proxyDesktopHost, one.proxyMetadata].every((s) => s === 403),
    [one.proxyJoshuApi, one.proxyJoshuApiConnect, one.proxyLocalhostName, one.proxyDesktopHost, one.proxyMetadata].join(" "),
  );

  const allowed = new Set(["APP_LABEL", "DATA_DIR", "HOME", "HTTPS_PROXY", "HTTP_PROXY", "INVENTORY_KEY", "LANG", "LC_CTYPE", "NODE_USE_ENV_PROXY", "NO_PROXY", "OLDPWD", "PATH", "PORT", "PWD", "SHLVL", "TZ", "_", "http_proxy", "https_proxy", "no_proxy"]);
  const extra = one.env.filter((k) => !allowed.has(k));
  check("variables: only the secrets of the public app, the base variables, and the proxy", extra.length === 0, `extra: ${extra.join(" ") || "none"}; all: ${one.env.join(" ")}`);
  check("variables: no value of the box", !one.envText.includes(BOX_VALUE) && !two.envText.includes(BOX_VALUE));
  check("secrets: the public app reads its key, and the other public app does not have it", one.key === SECRET && two.key === null && !two.envText.includes(SECRET));
  const output = readFileSync(path.join(stateDir, "public-apps", "output", "iso-one.log"), "utf8");
  check("secrets: the kept output and the log of the service hold no value of secrets.env", output.includes("app starts with key [secret]") && !output.includes(SECRET) && !serviceLog.join("").includes(SECRET), output.trim().split("\n")[0]);
  check("priority: the public app runs with nice 10", one.priority === 10, String(one.priority));
  check("gate: the public app gets the address of the visitor", one.forwardedFor === "203.0.113.7", String(one.forwardedFor));
  check("gate: an unknown hostname gets the page This app is not available", (await gate("iso-none", "/")).status === 404);

  // A crash: the public app answers again within 1 minute, with no turn of the companion.
  const startsBefore = status().apps["iso-two"].starts;
  await gate("iso-two", "/crash");
  const crashAt = Date.now();
  await until(async () => status()?.apps["iso-two"]?.starts > startsBefore && (await gate("iso-two", "/")).status === 200, "the public app answers again after a crash", 60_000);
  check("crash: the public app answers again within 1 minute", true, `${((Date.now() - crashAt) / 1000).toFixed(1)} s`);
  check("crash: the other public app kept running", status().apps["iso-one"].starts === 1);

  // A failed step of the app sandbox: the start command does not run.
  const lockedBridge = path.join(root, "bridge-locked.py");
  writeFileSync(lockedBridge, readFileSync(bridgeScript));
  chmodSync(lockedBridge, 0o600); // The Linux user of the public app cannot copy it, so one step fails.
  const marker = path.join(appsRoot, "iso-two", "data", "ran.txt");
  const failedRun = spawnSync("sh", [sandboxScript, "--uid", String(UID_TWO + 5), "--app-dir", path.join(appsRoot, "iso-fail"), "--bridge", lockedBridge, "--", "sh", "-c", "echo ran > /srv/data/ran.txt; echo APP-RAN"], { encoding: "utf8", timeout: 60_000 });
  check("failed step: without the folder of the public app the script stops", failedRun.status !== 0 && !failedRun.stdout.includes("APP-RAN"), `exit ${failedRun.status}`);
  const failDir = path.join(appsRoot, "iso-fail");
  for (const part of ["app", "data", "run"]) mkdirSync(path.join(failDir, part), { recursive: true });
  spawnSync("chown", ["-R", `${UID_TWO + 5}:${UID_TWO + 5}`, failDir]);
  const failedStep = spawnSync("sh", [sandboxScript, "--uid", String(UID_TWO + 5), "--app-dir", failDir, "--bridge", lockedBridge, "--", "sh", "-c", "echo ran > /srv/data/ran.txt; echo APP-RAN"], { encoding: "utf8", timeout: 60_000 });
  check(
    "failed step: the start command does not run, and the script ends with the code for a failed app sandbox",
    failedStep.status === 70 && !failedStep.stdout.includes("APP-RAN") && !existsSync(path.join(failDir, "data", "ran.txt")) && !existsSync(marker),
    `exit ${failedStep.status}: ${(failedStep.stderr || "").trim().split("\n").pop()}`,
  );
  spawnSync("pkill", ["-KILL", "-U", String(UID_TWO + 5)]);

  if (skipMemory) {
    console.log("skip memory test (--skip-memory)");
  } else {
    // Over the memory share for 30 seconds: the service restarts the public app, and the box keeps running.
    const joshuApiBefore = await portOpen(8788);
    const gatewayBefore = await portOpen(8642);
    const startsOne = status().apps["iso-one"].starts;
    const held = await gate("iso-one", `/memory?mb=${MEMORY_MB + 400}`);
    const heldAt = Date.now();
    check(`memory: the public app takes ${MEMORY_MB + 400} MB with a memory share of ${MEMORY_MB} MB`, held.status === 200, held.text);
    const restarted = await until(() => {
      const app = status()?.apps["iso-one"];
      return app?.lastExit?.reason === "memory" && app.starts > startsOne ? app : null;
    }, "the restart for memory", 90_000);
    const seconds = (Date.now() - heldAt) / 1000;
    check("memory: the service restarts the public app after about 30 seconds over its memory share", seconds >= 15 && seconds <= 75, `${seconds.toFixed(0)} s, last measure ${restarted.memoryMb} MB`);
    await until(async () => (await gate("iso-one", "/")).status === 200, "the public app answers again after the restart for memory", 60_000);
    check("memory: the public app answers again", true);
    check("memory: the Joshu API and the Hermes gateway kept running", (await portOpen(8788)) === joshuApiBefore && (await portOpen(8642)) === gatewayBefore, `Joshu API ${joshuApiBefore}, Hermes gateway ${gatewayBefore}`);
    check("memory: the other public app kept running", (await gate("iso-two", "/")).status === 200);
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length} of ${results.length} checks passed`);
  exitCode = failed.length ? 1 : 0;
} catch (error) {
  console.error(`\nstopped: ${error.message}`);
  console.error(`service log:\n${serviceLog.join("").split("\n").slice(-25).join("\n")}`);
} finally {
  service.kill("SIGTERM");
  await Promise.race([new Promise((resolve) => service.once("exit", resolve)), sleep(10_000)]);
  for (const uid of [UID_ONE, UID_TWO, UID_TWO + 5, 19999]) spawnSync("pkill", ["-KILL", "-U", String(uid)]);
  // The service made a Linux user for each test public app. They go with the test.
  for (const uid of [UID_ONE, UID_TWO]) spawnSync("userdel", [`joshu-app-${uid}`]);
  const left = spawnSync("sh", ["-c", `ps -eo uid= | awk '$1==${UID_ONE} || $1==${UID_TWO} || $1==${UID_TWO + 5}' | wc -l`], { encoding: "utf8" }).stdout.trim();
  console.log(`processes of the test public apps left: ${left}`);
  rmSync(root, { recursive: true, force: true });
  console.log(`removed ${root}`);
}
process.exit(exitCode);
