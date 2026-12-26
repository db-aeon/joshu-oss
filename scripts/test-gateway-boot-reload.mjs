#!/usr/bin/env node
/**
 * Change gateway-one-boot-reload (issue #466): a box start does not reload a healthy Hermes gateway
 * when the Hermes config did not change, and the check of the skills denylist reads the real number.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const home = mkdtempSync(path.join(tmpdir(), "joshu-gateway-boot-"));
const config = path.join(home, "config.yaml");
const lib = path.join(root, "scripts/lib/hermes-gateway.sh");

/** Run `script` with the gateway helpers. Each reload of the gateway prints RELOAD. */
function run(script, env = {}) {
  const result = spawnSync(
    "bash",
    ["-c", `set -euo pipefail; source "${lib}"; nudge_joshu_hermes_gateway() { echo RELOAD; }; joshu_process_running() { return 0; }; ${script}`],
    { env: { ...process.env, HERMES_HOME: home, APP_DIR: root, HERMES_API_AUTO_START: "true", ...env }, encoding: "utf8" },
  );
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  return `${result.stdout}${result.stderr}`;
}

const withSkills = (n) =>
  writeFileSync(config, `skills:\n  disabled:\n${Array.from({ length: n }, (_, i) => `    - skill-${i}\n`).join("")}`);

try {
  withSkills(181);
  writeFileSync(path.join(home, ".env"), "A=1\n");

  assert.doesNotMatch(run('before="$(hermes_config_checksum)"; reload_hermes_gateway_if_config_changed "$before"'), /RELOAD/);
  for (const file of ["config.yaml", ".env"]) {
    const changed = `before="$(hermes_config_checksum)"; echo "# changed" >> "${home}/${file}"; reload_hermes_gateway_if_config_changed "$before"`;
    assert.match(run(changed), /RELOAD/, `a change of ${file} reloads the gateway`);
  }

  // The start script runs with set -e and pipefail, so a missing file must not end it.
  rmSync(path.join(home, ".env"));
  assert.match(run('before="$(hermes_config_checksum)"; echo "still running"'), /still running/);

  withSkills(181);
  assert.equal(run("verify_hermes_skills_denylist"), "", "a full denylist gives no warning and no reload");
  withSkills(3);
  const few = run("verify_hermes_skills_denylist");
  assert.match(few, /skills\.disabled=3 /);
  assert.match(few, /RELOAD/);
  writeFileSync(config, "toolsets: []\n");
  const none = run("verify_hermes_skills_denylist");
  assert.match(none, /skills\.disabled=0 /);
  assert.match(none, /RELOAD/);
  withSkills(3);
  const unknown = run("verify_hermes_skills_denylist", { APP_DIR: path.join(home, "missing") });
  assert.match(unknown, /could not count/);
  assert.doesNotMatch(unknown, /RELOAD/);

  // The start script keeps one unconditional reload, after the MCP servers are ready.
  const start = readFileSync(path.join(root, "deploy/scripts/vps-start.sh"), "utf8");
  const mcpReady = start.indexOf("# Warm Joshu + Hermes only after MCP HTTP deps are up");
  assert.ok(mcpReady > 0);
  assert.equal(start.slice(mcpReady).match(/^\s*reload_hermes_gateway_after_config_change$/gm)?.length, 1);
  console.log("test-gateway-boot-reload: ok");
} finally {
  rmSync(home, { recursive: true, force: true });
}
