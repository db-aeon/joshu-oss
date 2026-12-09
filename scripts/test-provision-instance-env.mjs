#!/usr/bin/env npx tsx
/**
 * Unit tests: Joshu reads a quoted value of /etc/joshu/instance.env the way `source` in bash
 * reads it (change instance-env-quoted-values). scripts/patch-instance-env.mjs writes a value
 * in double quotes with `\` and `"` escaped, for example the JSON of JOSHU_COMPOSIO_AUTH_CONFIGS.
 *
 * Usage: npm run test:provision-instance-env
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseInstanceEnvValue, readProvisionInstanceEnv } from "../src/provisionInstanceEnv.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const authConfigs = JSON.stringify({ gmail: "ac_gmail1", googlecalendar: "ac_cal2" });

function writtenByPatchScript(file, key, value) {
  const run = spawnSync(process.execPath, [path.join(root, "scripts/patch-instance-env.mjs"), "--file", file, `${key}=${value}`], {
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
}

function sourcedByBash(file, key) {
  const run = spawnSync("bash", ["-c", `set -a; . "$1"; printf %s "\${${key}}"`, "bash", file], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout;
}

test("a JSON value written by patch-instance-env.mjs reads back as the same JSON", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "instance-env-"));
  const file = path.join(dir, "instance.env");
  fs.writeFileSync(file, "JOSHU_RELEASE_VERSION=0.1.68\n");
  writtenByPatchScript(file, "JOSHU_COMPOSIO_AUTH_CONFIGS", authConfigs);
  assert.match(fs.readFileSync(file, "utf8"), /JOSHU_COMPOSIO_AUTH_CONFIGS="\{\\"gmail\\"/);

  process.env.JOSHU_COMPOSE_ENV_FILE = file;
  const vars = readProvisionInstanceEnv();
  assert.equal(vars.JOSHU_COMPOSIO_AUTH_CONFIGS, authConfigs);
  assert.deepEqual(JSON.parse(vars.JOSHU_COMPOSIO_AUTH_CONFIGS), JSON.parse(authConfigs));
  assert.equal(vars.JOSHU_COMPOSIO_AUTH_CONFIGS, sourcedByBash(file, "JOSHU_COMPOSIO_AUTH_CONFIGS"));
  assert.equal(vars.JOSHU_RELEASE_VERSION, "0.1.68");
});

test("each quoted form reads like bash source", () => {
  const cases = [
    ['"a \\\\ b"', "a \\ b"],
    ['"say \\"hi\\""', 'say "hi"'],
    ['"cost \\$5"', "cost $5"],
    ['"keep \\n as is"', "keep \\n as is"],
    ["'single \\\" stays'", 'single \\" stays'],
    ["plain", "plain"],
    ['""', ""],
  ];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "instance-env-forms-"));
  for (const [raw, want] of cases) {
    assert.equal(parseInstanceEnvValue(raw), want, raw);
    const file = path.join(dir, "case.env");
    fs.writeFileSync(file, `K=${raw}\n`);
    assert.equal(sourcedByBash(file, "K"), want, `bash ${raw}`);
  }
});
