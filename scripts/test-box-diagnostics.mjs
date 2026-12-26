#!/usr/bin/env npx tsx
/**
 * Unit tests: diagnostics command of the instance agent (change release-deploy-automation).
 * Checks the allowlist of queries and arguments, the answers with fake docker and HTTP, and the
 * read-only Python probe on a temporary Hermes home.
 *
 * Usage: npm run test:box-diagnostics
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { linesSince, parseDiagnosticsPayload, runDiagnostics, serviceOfProcess } from "../packages/instance-agent/src/diagnostics.js";
import { DIAGNOSTICS_PROBE } from "../packages/instance-agent/src/diagnosticsProbe.js";

// Allowlist: unknown queries, unknown arguments, and paths outside the allowlist are errors.
assert.throws(() => parseDiagnosticsPayload({}), /non-empty array/);
assert.throws(() => parseDiagnosticsPayload({ queries: [{ query: "shell", args: { cmd: "rm -rf /" } }] }), /unknown query/);
assert.throws(() => parseDiagnosticsPayload({ queries: [{ query: "version", args: { cmd: "id" } }] }), /no argument cmd/);
assert.throws(() => parseDiagnosticsPayload({ queries: [{ query: "logs", args: { source: "/etc/passwd" } }] }), /logs source/);
assert.throws(() => parseDiagnosticsPayload({ queries: [{ query: "logs", args: { source: "caddy", since: "100h" } }] }), /72h/);
assert.throws(() => parseDiagnosticsPayload({ queries: [{ query: "logs", args: { source: "hermes-agent", since: "1h" } }] }), /since is not supported/);
assert.equal(parseDiagnosticsPayload({ queries: [{ query: "logs", args: { source: "caddy", grep: "(a+)+$" } }] })[0].args.grep, "(a+)+$");
assert.throws(() => parseDiagnosticsPayload({ queries: [{ query: "kanban", args: { board: "../x" } }] }), /not allowed/);
assert.throws(() => parseDiagnosticsPayload({ queries: [{ query: "joshu_api", args: { path: "/joshu/api/telephone" } }] }), /path must be/);
assert.throws(() => parseDiagnosticsPayload({ queries: [{ query: "joshu_api", args: { path: "/joshu/api/cron/jobs?x=$(id)" } }] }), /not allowed/);
assert.throws(() => parseDiagnosticsPayload({ queries: Array(11).fill({ query: "version" }) }), /at most 10/);
assert.deepEqual(
  parseDiagnosticsPayload({ queries: [{ query: "logs", args: { source: "joshu-stack", since: "24h", grep: "unknown action" } }] }),
  [{ query: "logs", args: { source: "joshu-stack", since: "24h", tail: 300, grep: "unknown action" } }],
);
assert.deepEqual(
  parseDiagnosticsPayload({ queries: [{ query: "logs", args: { source: "joshu-stack", grep: "x" } }] })[0].args,
  { source: "joshu-stack", tail: 300, grep: "x", since: "24h" },
);

// Answers with fake docker, HTTP, and files.
const calls = [];
const deps = {
  composeProject: "deploy",
  joshuBaseUrl: "http://127.0.0.1:8788",
  instanceEnvFile: "/etc/joshu/instance.env",
  hostBundleFile: "/opt/joshu/deploy/.host-bundle.json",
  docker: async (args) => {
    calls.push(args);
    if (args[0] === "ps") return "deploy-joshu-stack-1\ndeploy-caddy-1\nother-1\n";
    if (args[0] === "inspect") return '{"name":"/deploy-joshu-stack-1","restartCount":0}\n{"name":"/deploy-caddy-1","restartCount":2}\n';
    if (args[0] === "logs") return "a ok\nb unknown action x\nc ok\n";
    if (args[0] === "exec") return '{"jobs":[{"name":"EA morning"}]}';
    throw new Error(`unexpected docker ${args.join(" ")}`);
  },
  fetchText: async (url) => ({ status: 200, text: JSON.stringify({ url, releaseVersion: "0.1.52" }) }),
  readText: async (path) => {
    if (path.endsWith("instance.env")) return "JOSHU_RELEASE_VERSION=0.1.52\nTWILIO_AUTH_TOKEN=secret-value\n";
    return '{"version":"0.1.52"}';
  },
};
const result = await runDiagnostics(
  {
    queries: [
      { query: "version" },
      { query: "containers" },
      { query: "logs", args: { source: "joshu-stack", grep: "unknown action" } },
      { query: "cron_jobs" },
      { query: "env_keys" },
      { query: "joshu_api", args: { path: "/joshu/api/cron/status" } },
    ],
  },
  deps,
);
const [version, containers, logs, cron, envKeys, api] = result.answers;
assert.equal(version.data.joshu.releaseVersion, "0.1.52");
assert.deepEqual(version.data.instanceEnvPins, { JOSHU_RELEASE_VERSION: "0.1.52" });
assert.equal(containers.data.containers.length, 2);
assert.deepEqual(calls.find((c) => c[0] === "inspect").slice(-2), ["deploy-joshu-stack-1", "deploy-caddy-1"]);
assert.deepEqual(logs.data.lines, ["b unknown action x"]);
assert.deepEqual(calls.find((c) => c[0] === "logs").slice(2, 4), ["--since", "24h"], "grep without since reads 24 hours");
assert.ok(!calls.find((c) => c[0] === "logs").includes("--tail"), "grep reads all lines in the window");
assert.equal(cron.data.jobs[0].name, "EA morning");
assert.equal(envKeys.data.instanceEnv.TWILIO_AUTH_TOKEN, "[set]");
assert.ok(!JSON.stringify(result).includes("secret-value"), "no secret value in the result");
assert.equal(api.data.body.url, "http://127.0.0.1:8788/joshu/api/cron/status");

// A failing query gives ok:false and does not stop the other queries.
const failing = await runDiagnostics(
  { queries: [{ query: "health" }, { query: "version" }] },
  { ...deps, fetchText: async () => { throw new Error("ECONNREFUSED"); } },
);
assert.equal(failing.answers[0].ok, false);
assert.match(failing.answers[0].error, /ECONNREFUSED/);
assert.equal(failing.answers[1].ok, true, "version answers also when the Joshu API is down");
assert.match(failing.answers[1].data.joshu.error, /ECONNREFUSED/);
assert.equal(failing.answers[1].data.instanceEnvPins.JOSHU_RELEASE_VERSION, "0.1.52");

// Long logs are cut from the oldest line.
const long = await runDiagnostics(
  { queries: [{ query: "logs", args: { source: "caddy", tail: 2000 } }] },
  { ...deps, docker: async () => Array.from({ length: 2000 }, (_, i) => `line ${i} ${"x".repeat(100)}`).join("\n") },
);
assert.equal(long.answers[0].truncated, true);
assert.match(long.answers[0].data.lines.at(-1), /^line 1999 /);
assert.ok(JSON.stringify(long).length < 70_000);

// Python probe on a temporary Hermes home.
const home = mkdtempSync(join(tmpdir(), "box-diagnostics-"));
mkdirSync(join(home, "cron"));
writeFileSync(join(home, "cron/jobs.json"), JSON.stringify({ jobs: [{ id: "j1", name: "EA morning", prompt: "owner text", last_error: "boom" }] }));
writeFileSync(join(home, ".env"), "OPENROUTER_API_KEY=sk-secret\nCAMOFOX_URL=x\n");
mkdirSync(join(home, "kanban/boards/ea-mail-ingress"), { recursive: true });
execFileSync("python3", ["-c", `
import sqlite3, sys
db = sqlite3.connect(sys.argv[1])
db.execute("CREATE TABLE tasks (id TEXT, title TEXT, status TEXT, created_at REAL, completed_at REAL)")
db.execute("INSERT INTO tasks VALUES ('t1', 'Reply to Acme', 'blocked', 1, NULL)")
db.execute("INSERT INTO tasks VALUES ('t2', 'Done task', 'done', 2, 3)")
db.commit()
`, join(home, "kanban/boards/ea-mail-ingress/kanban.db")]);
const runProbe = (...args) =>
  JSON.parse(execFileSync("python3", ["-c", DIAGNOSTICS_PROBE, ...args], { env: { ...process.env, HERMES_HOME: home }, encoding: "utf8" }));

// Query public_apps (change public-apps, spec box-diagnostics): the public apps, the host test, and
// the count of temporary tunnels, with no app passcode, no preview link, and no secret.
{
  const state = mkdtempSync(join(tmpdir(), "box-diagnostics-public-apps-"));
  const proc = join(state, "proc");
  const runPublicApps = () =>
    JSON.parse(
      execFileSync("python3", ["-c", DIAGNOSTICS_PROBE, "public_apps"], {
        env: { ...process.env, HERMES_HOME: home, JOSHU_STATE_DIR: state, JOSHU_DIAGNOSTICS_PROC: proc },
        encoding: "utf8",
      }),
    );
  // A box that never had a public app: an empty answer, not an error.
  mkdirSync(proc);
  const empty = runPublicApps();
  assert.deepEqual(empty.apps, []);
  assert.equal(empty.service.running, false);
  assert.equal(empty.hostTest, null);
  assert.equal(empty.temporaryTunnels, 0);

  const day = (back) => {
    const d = new Date(Date.now() - back * 86_400_000);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  mkdirSync(join(state, "public-apps"));
  writeFileSync(
    join(state, "public-apps/apps.json"),
    JSON.stringify({
      version: 1,
      nextUid: 20002,
      apps: [
        {
          name: "shipping-calculator",
          uid: 20000,
          hostname: "maya-shipping-calculator.box.joshu.me",
          state: "online",
          access: "passcode",
          passcode: { hash: "PASSCODE-HASH", salt: "PASSCODE-SALT", version: 2 },
          previewLinks: [{ tokenHash: "PREVIEW-HASH", expiresAt: "2999-01-01T00:00:00Z" }],
          restartNonce: 3,
        },
        { name: "price-quotes", uid: 20001, hostname: "maya-price-quotes.box.joshu.me", state: "offline", previewLinks: [], restartNonce: 0 },
      ],
      openDeletes: [],
    }),
  );
  writeFileSync(
    join(state, "public-apps/status.json"),
    JSON.stringify({
      version: 1,
      updatedAt: new Date().toISOString(),
      pid: 1,
      host: { ok: true, checkedAt: "2026-12-20T00:00:00Z" },
      apps: {
        "shipping-calculator": {
          running: true,
          answering: true,
          failing: false,
          starts: 4,
          restartsLastDay: 3,
          restartNonce: 3,
          lastExit: { at: "2026-12-20T01:00:00Z", code: 1, reason: "memory" },
          memoryMb: 120,
          visitorsToday: 4,
        },
      },
    }),
  );
  writeFileSync(
    join(state, "public-apps/visitors.json"),
    JSON.stringify({ version: 1, days: { [day(0)]: { "shipping-calculator": 4 }, [day(2)]: { "shipping-calculator": 9, "price-quotes": 1 }, [day(20)]: { "shipping-calculator": 50 } } }),
  );
  // The tunnel of the box has a token and no --url. A temporary tunnel has --url.
  const cmdline = (pid, argv) => {
    mkdirSync(join(proc, String(pid)));
    writeFileSync(join(proc, String(pid), "cmdline"), `${argv.join("\0")}\0`);
  };
  cmdline(10, ["cloudflared", "tunnel", "--no-autoupdate", "run"]);
  cmdline(11, ["/usr/local/bin/cloudflared", "tunnel", "--url", "http://127.0.0.1:8766"]);
  cmdline(12, ["python3", "serve.py", "--url", "x"]);

  const answer = runPublicApps();
  assert.equal(answer.service.running, true);
  assert.deepEqual(answer.hostTest, { ok: true, reason: null, checkedAt: "2026-12-20T00:00:00Z" });
  assert.equal(answer.temporaryTunnels, 1);
  const [calculator, quotes] = answer.apps;
  assert.equal(calculator.state, "online");
  assert.equal(calculator.access, "passcode");
  assert.equal(calculator.failing, false);
  assert.equal(calculator.restartsLastDay, 3);
  assert.deepEqual(calculator.lastStop, { at: "2026-12-20T01:00:00Z", reason: "memory" });
  assert.equal(Object.keys(calculator.visitors).length, 7, "the visitors of each of the last 7 days");
  assert.equal(calculator.visitors[day(0)], 4);
  assert.equal(calculator.visitors[day(2)], 9);
  assert.equal(calculator.visitors[day(1)], 0);
  assert.equal(quotes.state, "offline");
  assert.equal(quotes.running, false);
  const text = JSON.stringify(answer);
  for (const hidden of ["PASSCODE-HASH", "PASSCODE-SALT", "PREVIEW-HASH", "passcode\":{", "previewLinks", "tokenHash", "uid"]) {
    assert.ok(!text.includes(hidden), `the answer does not hold ${hidden}`);
  }
  assert.deepEqual(parseDiagnosticsPayload({ queries: [{ query: "public_apps" }] }), [{ query: "public_apps", args: {} }]);
  assert.throws(() => parseDiagnosticsPayload({ queries: [{ query: "public_apps", args: { name: "x" } }] }), /no argument/);
  console.log("ok public_apps query");
}

const probeCron = runProbe("cron_jobs");
assert.equal(probeCron.jobs[0].name, "EA morning");
assert.equal(probeCron.jobs[0].prompt, undefined, "the probe drops the prompt of a cron job");
assert.deepEqual(runProbe("env_keys").hermesEnvKeys, ["CAMOFOX_URL", "OPENROUTER_API_KEY"]);
assert.deepEqual(runProbe("kanban").boards["ea-mail-ingress"], { blocked: 1, done: 1 });
const board = runProbe("kanban", "ea-mail-ingress", "10");
assert.equal(board.tasks.length, 2);
assert.equal(board.status.blocked, 1);
assert.equal(runProbe("realtime_goals").present, false);
const skill = (dir, text) => {
  mkdirSync(join(home, "skills", dir), { recursive: true });
  writeFileSync(join(home, "skills", dir, "SKILL.md"), text);
};
skill("top", "---\nname: top\nversion: 1.10.0\nmetadata:\n  hermes:\n    version: 9.9.9\n---\n# Top\n");
skill("ea/nested", '---\nname: nested\nmetadata:\n  hermes:\n    category: ea\n    version: "4.29.0"\n---\n# Nested\n');
skill("none", "---\nname: none\n---\n# None\n\n    version: 2.0.0\n");
skill("no-front-matter", "# Plain\nversion: 3.0.0\n");
assert.deepEqual(
  runProbe("skills").skills,
  { "ea/nested": "4.29.0", "no-front-matter": null, none: null, top: "1.10.0" },
  "the probe reads a top-level or nested version from the front matter only",
);

// hermes_config redacts secret keys, also when the probe Python has no PyYAML (issue #124).
writeFileSync(join(home, "config.yaml"), "model:\n  default: m1\n  api_key: sk-secret\ntoolsets: [web, mcp-fal]\n");
const expectedConfig = { model: { default: "m1", api_key: "[redacted]" }, toolsets: ["web", "mcp-fal"] };
let hasYaml = true;
try {
  execFileSync("python3", ["-c", "import yaml"], { stdio: "ignore" });
} catch {
  hasYaml = false;
}
if (hasYaml) assert.deepEqual(runProbe("hermes_config").config, expectedConfig);
// python3 -S has no site-packages, so the probe asks JOSHU_HERMES_PYTHON to read the file. The fake
// Hermes Python checks that it gets the config path and prints the parsed file as JSON.
const fakeHermesPython = join(home, "fake-hermes-python");
writeFileSync(
  fakeHermesPython,
  `#!/bin/sh\n[ "$3" = "${join(home, "config.yaml")}" ] || exit 9\necho '{"model": {"default": "m1", "api_key": "sk-secret"}, "toolsets": ["web", "mcp-fal"]}'\n`,
  { mode: 0o755 },
);
const probeNoYaml = JSON.parse(
  execFileSync("python3", ["-S", "-c", DIAGNOSTICS_PROBE, "hermes_config"], {
    env: { ...process.env, HERMES_HOME: home, JOSHU_HERMES_PYTHON: fakeHermesPython },
    encoding: "utf8",
  }),
);
assert.deepEqual(probeNoYaml.config, expectedConfig, "the probe reads config.yaml with the Hermes Python");
// The Hermes venv of v0.23.5 and later has ruamel.yaml and no PyYAML (issue #377). The fake Hermes
// Python runs the real script with python3 -S (no PyYAML) and a stub ruamel.yaml whose safe loader
// reads JSON, which is also YAML.
const stubDir = join(home, "stub-ruamel");
mkdirSync(join(stubDir, "ruamel", "yaml"), { recursive: true });
writeFileSync(join(stubDir, "ruamel", "__init__.py"), "");
writeFileSync(
  join(stubDir, "ruamel", "yaml", "__init__.py"),
  'import json\nclass YAML:\n    def __init__(self, typ=None, pure=False):\n        assert typ == "safe"\n    def load(self, stream):\n        return json.load(stream)\n',
);
const ruamelHermesPython = join(home, "ruamel-hermes-python");
writeFileSync(ruamelHermesPython, `#!/bin/sh\nPYTHONPATH="${stubDir}" exec python3 -S "$@"\n`, { mode: 0o755 });
writeFileSync(join(home, "config.yaml"), JSON.stringify({ model: { default: "m1", api_key: "sk-secret" }, toolsets: ["web", "mcp-fal"] }));
const probeRuamel = JSON.parse(
  execFileSync("python3", ["-S", "-c", DIAGNOSTICS_PROBE, "hermes_config"], {
    env: { ...process.env, HERMES_HOME: home, JOSHU_HERMES_PYTHON: ruamelHermesPython },
    encoding: "utf8",
  }),
);
assert.deepEqual(probeRuamel.config, expectedConfig, "the probe reads config.yaml with ruamel.yaml when the Hermes venv has no PyYAML");

// Single-container mode (change single-container-mode): no docker. The probe runs in the
// container, the logs are files with a timestamp on each line, and the services are processes.
{
  const ran = [];
  const now = Date.now();
  const stamp = (minutesAgo) => new Date(now - minutesAgo * 60_000).toISOString().slice(0, 19) + "Z";
  const logFile = [
    `${stamp(3000)} old line unknown action`,
    `${stamp(90)} a ok`,
    `${stamp(30)} b unknown action x`,
    "a line with no timestamp",
    `${stamp(1)} c ok`,
    "",
  ].join("\n");
  const single = {
    ...deps,
    docker: async (args) => {
      throw new Error(`docker must not run in single-container mode: ${args.join(" ")}`);
    },
    readText: async (path) => {
      if (path === "/data/logs/joshu-stack.log") return logFile;
      // After a rotation the older lines are in ".log.1".
      if (path === "/data/logs/voice-realtime.log.1") return `${stamp(20)} before the rotation\n`;
      if (path === "/data/logs/voice-realtime.log") return `${stamp(2)} after the rotation\n`;
      if (path.startsWith("/data/logs/")) throw new Error("ENOENT");
      return deps.readText(path);
    },
    singleContainer: {
      logDir: "/data/logs",
      run: async (command, args) => {
        ran.push([command, args[0], args.slice(2)]);
        return '{"jobs":[{"name":"EA morning"}]}';
      },
      listProcesses: async () => [{ name: "caddy", pid: 40 }, { name: "joshu-stack", pid: 1 }],
    },
  };
  const answers = await runDiagnostics(
    {
      queries: [
        { query: "containers" },
        { query: "cron_jobs" },
        { query: "kanban", args: { board: "ea-mail-ingress", limit: 5 } },
        { query: "logs", args: { source: "joshu-stack", grep: "unknown action" } },
        { query: "logs", args: { source: "joshu-stack", since: "2h", tail: 10 } },
        { query: "logs", args: { source: "caddy" } },
        { query: "health" },
        { query: "logs", args: { source: "voice-realtime", grep: "rotation" } },
        { query: "logs", args: { source: "cloudflared" } },
        { query: "logs", args: { source: "office" } },
      ],
    },
    single,
  );
  const byQuery = answers.answers.map((a) => a.data);
  assert.deepEqual(byQuery[0], { containers: [], singleContainer: true, processes: [{ name: "caddy", pid: 40 }, { name: "joshu-stack", pid: 1 }] });
  assert.deepEqual(byQuery[1], { jobs: [{ name: "EA morning" }] });
  assert.deepEqual(ran[0], ["python3", "-c", ["cron_jobs"]]);
  assert.deepEqual(ran[1], ["python3", "-c", ["kanban", "ea-mail-ingress", "5"]]);
  // grep sets since=24h: the line of 50 hours ago is outside the window.
  assert.deepEqual(byQuery[3].lines, [`${stamp(30)} b unknown action x`]);
  assert.deepEqual(byQuery[4].lines, [`${stamp(90)} a ok`, `${stamp(30)} b unknown action x`, "a line with no timestamp", `${stamp(1)} c ok`]);
  assert.deepEqual(byQuery[5], { source: "caddy", lines: [] }, "a missing log file is an empty answer");
  assert.equal(byQuery[6].status, 200);
  assert.deepEqual(byQuery[7].lines, [`${stamp(20)} before the rotation`, `${stamp(2)} after the rotation`], "the answer joins .log.1 and .log");
  assert.deepEqual(byQuery[8], { source: "cloudflared", lines: [] }, "cloudflared is a log source");
  assert.deepEqual(byQuery[9], { source: "office", lines: [] }, "the office editor is a log source");

  assert.deepEqual(linesSince(["2026-11-15T10:00:00Z a", "2026-11-15T12:00:00Z b"], "30m", Date.parse("2026-11-15T12:10:00Z")), ["2026-11-15T12:00:00Z b"]);
  assert.deepEqual(linesSince(["no timestamp"], "24h", Date.now()), []);

  assert.equal(serviceOfProcess(1, "bash /opt/joshu/.image/scripts/vps-start.sh", null), "joshu-stack");
  assert.equal(serviceOfProcess(50, "bash /opt/joshu/.image/scripts/vps-start.sh", null), null, "a subshell of the start script is not a service");
  assert.equal(serviceOfProcess(60, "caddy run --config /run/joshu-caddy/Caddyfile --adapter caddyfile", null), "caddy");
  assert.equal(serviceOfProcess(61, "cloudflared tunnel --no-autoupdate run", null), "cloudflared");
  assert.equal(serviceOfProcess(62, "node dist/index.js", "/opt/joshu/packages/voice-realtime"), "voice-realtime");
  assert.equal(serviceOfProcess(63, "node dist/index.js", "/opt/joshu/packages/instance-agent"), "instance-agent");
  assert.equal(serviceOfProcess(64, "node dist/index.js", "/opt/joshu"), null);
  assert.equal(serviceOfProcess(65, "./docservice", "/var/www/onlyoffice/documentserver/server/DocService"), "office");
  assert.equal(serviceOfProcess(66, "./converter", null), "office");
  assert.equal(serviceOfProcess(67, "nginx: master process nginx -g daemon off;", null), "office");
  assert.equal(serviceOfProcess(68, "nginx: worker process", null), null, "only the nginx master stands for the office editor");
}

console.log("test-box-diagnostics: ok");

