import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { buildAppEnv, parseSecretsEnv, redactor } from "../dist/appEnv.js";
import { OutputLog } from "../dist/outputLog.js";

test("secrets.env gives KEY=value lines and cannot change a variable of the box", () => {
  const secrets = parseSecretsEnv(
    ['# carrier keys', 'CARRIER_KEY=abc123456', 'export QUOTED="two words"', "SINGLE='x=y'", "PORT=9999", "HTTPS_PROXY=http://evil", "LD_PRELOAD=/x.so", "bad line", "1BAD=x", ""].join("\n"),
  );
  assert.deepEqual(secrets, { CARRIER_KEY: "abc123456", QUOTED: "two words", SINGLE: "x=y" });
});

test("a public app gets its secrets, the base variables, and the proxy, and no variable of the box", () => {
  process.env.HERMES_API_KEY = "box-secret-value";
  const env = buildAppEnv({ CARRIER_KEY: "abc123456", HOME: "/root" }, "America/Chicago");
  assert.deepEqual(Object.keys(env).sort(), [
    "CARRIER_KEY", "DATA_DIR", "HOME", "HTTPS_PROXY", "HTTP_PROXY", "LANG", "NODE_USE_ENV_PROXY", "NO_PROXY", "PATH", "PORT", "TZ", "http_proxy", "https_proxy", "no_proxy",
  ]);
  assert.equal(env.PORT, "8080");
  assert.equal(env.HOME, "/tmp", "a secret cannot replace a base variable");
  assert.equal(env.HTTPS_PROXY, "http://127.0.0.1:3128");
  assert.ok(!Object.values(env).includes("box-secret-value"));
  delete process.env.HERMES_API_KEY;
});

test("the output of a public app is kept without the values of secrets.env", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pa-out-"));
  try {
    const file = path.join(dir, "output", "pallets.log");
    const log = new OutputLog(file, redactor({ CARRIER_KEY: "abc123456", SHORT: "ab" }));
    log.append("starting with key abc123");
    log.append("456 and ab\nsecond line\npartial");
    log.note("The app did not start.");
    log.flush();
    const text = readFileSync(file, "utf8");
    assert.ok(!text.includes("abc123456"), text);
    assert.match(text, /starting with key \[secret\] and ab\nsecond line\n\[box\] The app did not start\.\n/);
    for (let i = 0; i < 500; i += 1) log.append(`line ${i}\n`);
    assert.equal(log.tail(1000).length, 200, "only the last 200 lines stay");
    assert.equal(log.tail(1)[0], "line 499");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
