#!/usr/bin/env node
/**
 * Unit test: a gbrain MCP HTTP bridge that gets SIGTERM ends its own `gbrain serve`.
 * gbrain 0.60 lets one process open the brain, so a serve that outlives its bridge keeps
 * the brain and the next bridge cannot open it (seen on a fleet box, 2026-11-30).
 *
 * Usage: npm run test:gbrain-bridge-stop
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gbrain-bridge-stop-"));
const pidFile = path.join(dir, "serve.pid");
const fakeGbrain = path.join(dir, "gbrain");
// A fake `gbrain serve`: records its pid and waits on stdin, like an MCP stdio server.
fs.writeFileSync(fakeGbrain, `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 600\n`, { mode: 0o755 });
const desktop = path.join(dir, "Desktop");
fs.mkdirSync(desktop);

const port = await new Promise((resolve) => {
  const s = net.createServer().listen(0, "127.0.0.1", () => {
    const p = s.address().port;
    s.close(() => resolve(p));
  });
});

const bridge = spawn(process.execPath, [path.join(here, "gbrain-mcp-http-server.mjs")], {
  env: {
    ...process.env,
    GBRAIN_BIN: fakeGbrain,
    GBRAIN_HOME: dir,
    GBRAIN_MCP_HTTP_PORT: String(port),
    GBRAIN_MCP_HTTP_HOST: "127.0.0.1",
    JOSHU_DESKTOP_ROOT: desktop,
    JOSHU_FILES_ROOT: desktop,
    GBRAIN_LOG_FILE: path.join(dir, "bridge.log"),
  },
  stdio: ["ignore", "ignore", "ignore"],
});

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out: ${what}`);
}

try {
  await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").trim() !== "", 15000, "fake serve started");
  const servePid = Number(fs.readFileSync(pidFile, "utf8").trim());
  assert.ok(alive(servePid), "the fake serve runs");

  bridge.kill("SIGTERM");
  await waitFor(() => bridge.exitCode !== null || bridge.signalCode !== null, 10000, "bridge exited");
  await waitFor(() => !alive(servePid), 5000, "serve ended with its bridge");
  console.log("test-gbrain-bridge-stop: ok");
} finally {
  if (bridge.exitCode === null) bridge.kill("SIGKILL");
  if (fs.existsSync(pidFile)) {
    const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
    if (pid && alive(pid)) process.kill(pid, "SIGKILL");
  }
}
