#!/usr/bin/env node
/**
 * Unit tests: the gbrain MCP bridge log. Progress text that `gbrain serve` prints on stdout
 * is not logged as invalid JSON, a bridge line reaches the log file once, and the start
 * script rotates the log file before the server starts.
 *
 * Usage: npm run test:gbrain-bridge-log
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parseGbrainStdoutLine } from "./lib/gbrain-mcp-bridge.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gbrain-bridge-log-"));

try {
  // 1. Stdout lines of gbrain serve.
  assert.deepEqual(parseGbrainStdoutLine('{"jsonrpc":"2.0","id":1,"result":{}}'), {
    kind: "message",
    message: { jsonrpc: "2.0", id: 1, result: {} },
  });
  assert.deepEqual(
    parseGbrainStdoutLine("joshus-files/connectors/calendar/nylas/events/46e1bde9: embedded 3 chunks"),
    { kind: "text" },
  );
  assert.deepEqual(parseGbrainStdoutLine("Running full import of /data/desktop..."), { kind: "text" });
  assert.equal(parseGbrainStdoutLine('{"jsonrpc":"2.0",').kind, "invalid");

  // 2. stderrWritesTo: true only when stderr of the process is the log file.
  const logFile = path.join(tmp, "gbrain-mcp-http.log");
  fs.writeFileSync(logFile, "");
  const bridgeUrl = new URL("./lib/gbrain-mcp-bridge.mjs", import.meta.url).href;
  const probe = `import(${JSON.stringify(bridgeUrl)}).then((m) => process.stdout.write(String(m.stderrWritesTo(${JSON.stringify(logFile)}))))`;
  const fd = fs.openSync(logFile, "a");
  const same = spawnSync(process.execPath, ["--input-type=module", "-e", probe], { stdio: ["ignore", "pipe", fd] });
  fs.closeSync(fd);
  assert.equal(same.stdout.toString(), "true", "stderr is the log file");
  const other = spawnSync(process.execPath, ["--input-type=module", "-e", probe], { stdio: ["ignore", "pipe", "pipe"] });
  assert.equal(other.stdout.toString(), "false", "stderr is a pipe");

  // 3. The rotation block of start-gbrain-mcp-http.sh, run on its own.
  const start = fs.readFileSync(path.join(here, "start-gbrain-mcp-http.sh"), "utf8");
  const match = start.match(/^GBRAIN_LOG_MAX_BYTES=[\s\S]*?^fi\n/m);
  assert.ok(match, "start-gbrain-mcp-http.sh has the rotation block");
  const rotate = (bytes) => {
    fs.writeFileSync(logFile, "x".repeat(bytes));
    fs.rmSync(`${logFile}.1`, { force: true });
    const run = spawnSync("bash", ["-c", match[0]], {
      env: { ...process.env, GBRAIN_LOG_FILE: logFile, GBRAIN_LOG_MAX_BYTES: "100" },
    });
    assert.equal(run.status, 0, run.stderr.toString());
    return { current: fs.existsSync(logFile), older: fs.existsSync(`${logFile}.1`) };
  };
  assert.deepEqual(rotate(50), { current: true, older: false }, "a small log stays");
  assert.deepEqual(rotate(150), { current: false, older: true }, "a large log moves to .log.1");

  console.log("gbrain-bridge-log: ok");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
