#!/usr/bin/env npx tsx
/**
 * Tests: the release owns the Hermes model and the Hindsight model (changes
 * release-hermes-model and release-hindsight-model).
 *
 * - Each fallback model in the shell scripts and in the voice service equals
 *   JOSHU_OPENROUTER_DEFAULT_MODEL, so one release runs one model.
 * - The fallback of scripts/start-hindsight.sh equals JOSHU_OPENROUTER_HINDSIGHT_LLM_MODEL.
 * - The instance agent and the Joshu API use the same lists of old control plane models, and
 *   the same removal rule.
 * - A release update removes JOSHU_HERMES_MODEL and HINDSIGHT_API_LLM_MODEL only when they name
 *   an old control plane model.
 * - patch-instance-env.mjs --unset removes a key and keeps the other lines.
 * - drop-control-plane-models.mjs (single-container mode) removes the same lines from a file.
 * - The same script cleans the Hermes .env at each start, and instance.env in the hand upgrade
 *   (change box-update-fixes).
 *
 * Usage: npm run test:release-hermes-model
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CONTROL_PLANE_HERMES_MODELS,
  CONTROL_PLANE_HINDSIGHT_LLM_MODELS,
  JOSHU_OPENROUTER_DEFAULT_MODEL,
  JOSHU_OPENROUTER_HINDSIGHT_LLM_MODEL,
  controlPlaneEnvRemovals,
} from "../src/joshuOpenRouterDefaults.ts";
import {
  CONTROL_PLANE_HERMES_MODELS as AGENT_MODELS,
  CONTROL_PLANE_HINDSIGHT_LLM_MODELS as AGENT_HINDSIGHT_MODELS,
  releaseEnvRemovals,
} from "../packages/instance-agent/src/releaseEnv.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// 1. One model for the release.
const fallbacks = [
  ["deploy/scripts/vps-start.sh", /JOSHU_HERMES_MODEL:-([^}"]+)\}/g],
  ["packages/voice-realtime/src/config.ts", /envTrim\("JOSHU_HERMES_MODEL", "([^"]+)"\)/g],
];
for (const [file, pattern] of fallbacks) {
  const text = await readFile(path.join(root, file), "utf8");
  const found = [...text.matchAll(pattern)].map((m) => m[1]);
  assert.ok(found.length > 0, `${file}: no JOSHU_HERMES_MODEL fallback found`);
  for (const model of found) {
    assert.equal(model, JOSHU_OPENROUTER_DEFAULT_MODEL, `${file}: fallback ${model} is not the release model`);
  }
}

// The Hindsight launcher falls back to the release Hindsight model.
{
  const text = await readFile(path.join(root, "scripts/start-hindsight.sh"), "utf8");
  const found = [...text.matchAll(/export HINDSIGHT_API_LLM_MODEL="([^"$]+)"/g)].map((m) => m[1]);
  assert.deepEqual(found, [JOSHU_OPENROUTER_HINDSIGHT_LLM_MODEL], "scripts/start-hindsight.sh: fallback is not the release Hindsight model");
}

// The release models are not control plane models, or the box would drop its own release value.
assert.ok(!CONTROL_PLANE_HERMES_MODELS.includes(JOSHU_OPENROUTER_DEFAULT_MODEL));
assert.ok(!CONTROL_PLANE_HINDSIGHT_LLM_MODELS.includes(JOSHU_OPENROUTER_HINDSIGHT_LLM_MODEL));

// 2. Same lists in the agent and in the Joshu API.
assert.deepEqual([...AGENT_MODELS], [...CONTROL_PLANE_HERMES_MODELS]);
assert.deepEqual([...AGENT_HINDSIGHT_MODELS], [...CONTROL_PLANE_HINDSIGHT_LLM_MODELS]);

// 3. Release update removals.
assert.deepEqual(releaseEnvRemovals({ JOSHU_HERMES_MODEL: "deepseek/deepseek-v4-flash-0731" }), ["JOSHU_HERMES_MODEL"]);
assert.deepEqual(releaseEnvRemovals({ JOSHU_HERMES_MODEL: "deepseek/deepseek-v4.1-flash" }), ["JOSHU_HERMES_MODEL"]);
assert.deepEqual(releaseEnvRemovals({ JOSHU_HERMES_MODEL: "~anthropic/claude-sonnet-latest" }), []);
assert.deepEqual(releaseEnvRemovals({}), []);
const OR = { HINDSIGHT_API_LLM_PROVIDER: "openrouter" };
assert.deepEqual(releaseEnvRemovals({ ...OR, HINDSIGHT_API_LLM_MODEL: "google/gemini-3.1-flash-lite" }), ["HINDSIGHT_API_LLM_MODEL"]);
assert.deepEqual(releaseEnvRemovals({ ...OR, HINDSIGHT_API_LLM_MODEL: "gpt-4o-mini" }), []);
// Another provider, or no provider line: the start script has no fallback there, so the line stays.
assert.deepEqual(releaseEnvRemovals({ HINDSIGHT_API_LLM_MODEL: "google/gemini-3.1-flash-lite" }), []);
assert.deepEqual(releaseEnvRemovals({ HINDSIGHT_API_LLM_PROVIDER: "gemini", HINDSIGHT_API_LLM_MODEL: "google/gemini-3.1-flash-lite" }), []);
assert.deepEqual(
  releaseEnvRemovals({ ...OR, JOSHU_HERMES_MODEL: "deepseek/deepseek-v4.1-flash", HINDSIGHT_API_LLM_MODEL: "google/gemini-3.1-flash-lite" }),
  ["JOSHU_HERMES_MODEL", "HINDSIGHT_API_LLM_MODEL"],
);
// The Joshu API copy of the rule (single-container mode) gives the same answer as the agent.
for (const env of [
  {},
  { JOSHU_HERMES_MODEL: "deepseek/deepseek-v4-flash-0731" },
  { ...OR, JOSHU_HERMES_MODEL: "~anthropic/claude-sonnet-latest", HINDSIGHT_API_LLM_MODEL: "google/gemini-3.1-flash-lite" },
  { HINDSIGHT_API_LLM_MODEL: "google/gemini-3.1-flash-lite" },
  { ...OR, JOSHU_HERMES_MODEL: JOSHU_OPENROUTER_DEFAULT_MODEL, HINDSIGHT_API_LLM_MODEL: JOSHU_OPENROUTER_HINDSIGHT_LLM_MODEL },
]) {
  assert.deepEqual(controlPlaneEnvRemovals(env), releaseEnvRemovals(env));
}

// 4. patch-instance-env.mjs --unset.
const dir = await mkdtemp(path.join(tmpdir(), "joshu-release-model-"));
const envFile = path.join(dir, "instance.env");
await writeFile(envFile, "A=1\nJOSHU_HERMES_MODEL=deepseek/deepseek-v4.1-flash\n# note\nB=2\n");
execFileSync("node", [path.join(root, "scripts/patch-instance-env.mjs"), "--file", envFile, "--unset", "JOSHU_HERMES_MODEL"]);
assert.equal(await readFile(envFile, "utf8"), "A=1\n# note\nB=2\n");
execFileSync("node", [path.join(root, "scripts/patch-instance-env.mjs"), "--file", envFile, "--unset", "MISSING", "C=3"]);
assert.deepEqual((await readFile(envFile, "utf8")).split("\n").filter(Boolean), ["A=1", "# note", "B=2", "C=3"]);

// 5. drop-control-plane-models.mjs: the start step of single-container mode.
const boxEnv = path.join(dir, "box.env");
await writeFile(
  boxEnv,
  "OPENROUTER_API_KEY=x\nJOSHU_HERMES_MODEL=deepseek/deepseek-v4.1-flash\nHINDSIGHT_API_LLM_PROVIDER=openrouter\nHINDSIGHT_API_LLM_MODEL=google/gemini-3.1-flash-lite\n",
);
const dropEnv = { ...process.env, JOSHU_OPENROUTER_DEFAULTS_MODULE: path.join(root, "src/joshuOpenRouterDefaults.ts") };
const drop = () => execFileSync("npx", ["tsx", path.join(root, "scripts/drop-control-plane-models.mjs"), "--file", boxEnv], { env: dropEnv });
drop();
assert.equal(await readFile(boxEnv, "utf8"), "OPENROUTER_API_KEY=x\nHINDSIGHT_API_LLM_PROVIDER=openrouter\n");
await writeFile(boxEnv, "JOSHU_HERMES_MODEL=~anthropic/claude-sonnet-latest\nHINDSIGHT_API_LLM_MODEL=gpt-4o-mini\n");
drop();
assert.equal(await readFile(boxEnv, "utf8"), "JOSHU_HERMES_MODEL=~anthropic/claude-sonnet-latest\nHINDSIGHT_API_LLM_MODEL=gpt-4o-mini\n");

// 6. The Hermes .env (change box-update-fixes). The start script loads this file into the
// environment of the box, so an old JOSHU_HERMES_MODEL line in it wins over the release. The
// drop script removes that line and keeps each other line as it is, with no new quotes.
const hermesEnv = path.join(dir, "hermes.env");
const otherLines = "OPENROUTER_API_KEY=sk or-with space\nTELEGRAM_HOME_CHANNEL_NAME=\"Owner's chat\"\n# a comment\nAPI_SERVER_KEY=a$b`c\n";
await writeFile(hermesEnv, `JOSHU_HERMES_MODEL=deepseek/deepseek-v4-flash\n${otherLines}`);
const dropHermes = () =>
  execFileSync("npx", ["tsx", path.join(root, "scripts/drop-control-plane-models.mjs"), "--file", hermesEnv], { env: dropEnv });
dropHermes();
assert.equal(await readFile(hermesEnv, "utf8"), otherLines);
// A deliberate override stays.
await writeFile(hermesEnv, `JOSHU_HERMES_MODEL=anthropic/claude-sonnet-5.5\n${otherLines}`);
dropHermes();
assert.equal(await readFile(hermesEnv, "utf8"), `JOSHU_HERMES_MODEL=anthropic/claude-sonnet-5.5\n${otherLines}`);

// The rule is the rule of instance.env: with the provider "openrouter" in the same file, a
// control plane Hindsight model goes too. A value in single quotes is read as the value.
await writeFile(hermesEnv, `JOSHU_HERMES_MODEL='deepseek/deepseek-v4.1-flash'\nHINDSIGHT_API_LLM_PROVIDER=openrouter\nHINDSIGHT_API_LLM_MODEL=google/gemini-3.1-flash-lite\n${otherLines}`);
dropHermes();
assert.equal(await readFile(hermesEnv, "utf8"), `HINDSIGHT_API_LLM_PROVIDER=openrouter\n${otherLines}`);

// 7. The start script cleans the Hermes .env before it loads the file, in each mode, and the
// hand upgrade script cleans instance.env before it recreates the stack.
const startScript = await readFile(path.join(root, "deploy/scripts/vps-start.sh"), "utf8");
const dropAt = startScript.indexOf('drop-control-plane-models.mjs" --file "${HERMES_HOME}/.env"');
const loadAt = startScript.indexOf('load_env_file "${HERMES_HOME}/.env"');
assert.ok(dropAt > 0 && loadAt > dropAt, "vps-start drops the model line of the Hermes .env before it loads the file");
const guard = startScript.lastIndexOf("\nif ", dropAt);
assert.ok(!startScript.slice(guard, dropAt).includes("JOSHU_SINGLE_CONTAINER"), "the Hermes .env cleanup runs in each mode");
const upgradeScript = await readFile(path.join(root, "scripts/lib/upgrade-box-remote.sh"), "utf8");
const upgradeDropAt = upgradeScript.indexOf('drop-control-plane-models.mjs --file "${ENV_FILE}"');
const pinsAt = upgradeScript.indexOf('patch-instance-env.mjs --file "${ENV_FILE}"');
const recreateAt = upgradeScript.indexOf("up -d --force-recreate caddy joshu-stack");
// Before the pins: a failure of the cleanup must leave the box as it was, and it only warns.
assert.ok(upgradeDropAt > 0 && pinsAt > upgradeDropAt && recreateAt > pinsAt, "the upgrade over SSH drops the model lines before it writes the pins and recreates the stack");
assert.match(upgradeScript.slice(upgradeDropAt, pinsAt), /\|\| log "WARNING: could not drop the model lines/);

console.log("ok release hermes model");
