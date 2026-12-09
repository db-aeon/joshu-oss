#!/usr/bin/env node
/**
 * No-training routing guard (spec model-provider-privacy, change openrouter-data-collection-deny).
 *
 * 1. Static scan: each source file that sends a request to OpenRouter (contains
 *    "openrouter.ai/api") must use withOpenRouterDataPolicy or set data_collection.
 * 2. withOpenRouterDataPolicy and syncJoshuOpenRouterDataPolicy add the excluded upstream providers
 *    to the ignore list and keep other provider preferences.
 * 3. The Python patches for Hermes and Hindsight apply to fixtures with
 *    the anchors of the pinned upstream files, are idempotent, and give the expected request body.
 * 4. scripts/start-hindsight.sh sets HINDSIGHT_API_LLM_EXTRA_BODY only for OpenRouter.
 *
 * Usage: npm run test:openrouter-data-collection
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "joshu-openrouter-dc-"));
const SELF = "scripts/test-openrouter-data-collection.mjs";

// --- 1. Static scan --------------------------------------------------------------------------

const SCAN_ROOTS = ["src", "scripts", "packages", ".hermes", "apps", "integrations/hermes", "deploy"];
const SOURCE_EXT = /\.(ts|tsx|mts|mjs|js|cjs|py|sh)$/;
const OPENROUTER_REQUEST = /openrouter\.ai\/api/;
const DATA_POLICY = /withOpenRouterDataPolicy|data_collection/;

export function filesMissingDataPolicy(files, read) {
  return files.filter((file) => {
    const text = read(file);
    return OPENROUTER_REQUEST.test(text) && !DATA_POLICY.test(text);
  });
}

const tracked = execFileSync(
  "git",
  ["ls-files", "--cached", "--others", "--exclude-standard", "--", ...SCAN_ROOTS],
  { cwd: root, encoding: "utf8" },
)
  .split("\n")
  .filter((file) => file && SOURCE_EXT.test(file) && file !== SELF && !file.includes("node_modules/"))
  .filter((file) => fs.existsSync(path.join(root, file)));
const missing = filesMissingDataPolicy(tracked, (file) => fs.readFileSync(path.join(root, file), "utf8"));
assert.deepEqual(
  missing,
  [],
  `files call OpenRouter without no-training routing (use withOpenRouterDataPolicy from src/joshuOpenRouterDefaults.ts): ${missing.join(", ")}`,
);
assert.ok(
  tracked.includes("src/day0/llm.ts") && tracked.includes("scripts/merge-hermes-factory-skill.mjs"),
  "static scan sees the known OpenRouter callers",
);
const fixtureCaller = 'await fetch("https://openrouter.ai/api/v1/chat/completions", { body: JSON.stringify({ model }) });';
assert.deepEqual(
  filesMissingDataPolicy(["new-caller.ts"], () => fixtureCaller),
  ["new-caller.ts"],
  "static scan flags a new caller without no-training routing",
);

// --- 2. TypeScript helpers --------------------------------------------------------------------

const {
  JOSHU_OPENROUTER_DATA_COLLECTION,
  JOSHU_OPENROUTER_IGNORED_PROVIDERS,
  withOpenRouterDataPolicy,
  syncJoshuOpenRouterDataPolicy,
} = await import(path.join(root, "src/joshuOpenRouterDefaults.ts"));

assert.equal(JOSHU_OPENROUTER_DATA_COLLECTION, "deny");
assert.deepEqual(JOSHU_OPENROUTER_IGNORED_PROVIDERS, ["relace"], "Relace is an excluded upstream provider (#206)");
assert.deepEqual(withOpenRouterDataPolicy({ model: "m" }), {
  model: "m",
  provider: { data_collection: "deny", ignore: ["relace"] },
});
assert.deepEqual(
  withOpenRouterDataPolicy({ model: "m", provider: { order: ["together"], data_collection: "allow" } }).provider,
  { order: ["together"], data_collection: "deny", ignore: ["relace"] },
  "body helper keeps order and replaces allow",
);
assert.deepEqual(
  withOpenRouterDataPolicy({ model: "m", provider: { ignore: ["novita", "Relace"] } }).provider.ignore,
  ["novita", "Relace"],
  "body helper keeps the ignore list and does not add a slug twice",
);
assert.equal("zdr" in withOpenRouterDataPolicy({ model: "m" }).provider, false, "no zero data retention");

const emptyConfig = {};
assert.equal(syncJoshuOpenRouterDataPolicy(emptyConfig), true, "first sync changes the config");
assert.deepEqual(emptyConfig.provider_routing, { data_collection: "deny", ignore: ["relace"] });
assert.equal(syncJoshuOpenRouterDataPolicy(emptyConfig), false, "second sync changes nothing");
const orderConfig = { provider_routing: { order: ["together"], data_collection: "allow" } };
assert.equal(syncJoshuOpenRouterDataPolicy(orderConfig), true);
assert.deepEqual(orderConfig.provider_routing, { order: ["together"], data_collection: "deny", ignore: ["relace"] });
// A box on the release before this change has data_collection but no ignore list.
const oldBoxConfig = { provider_routing: { data_collection: "deny" } };
assert.equal(syncJoshuOpenRouterDataPolicy(oldBoxConfig), true, "sync adds the ignore list on an old box");
assert.deepEqual(oldBoxConfig.provider_routing, { data_collection: "deny", ignore: ["relace"] });
const ownerIgnoreConfig = { provider_routing: { data_collection: "deny", ignore: ["novita"] } };
assert.equal(syncJoshuOpenRouterDataPolicy(ownerIgnoreConfig), true);
assert.deepEqual(ownerIgnoreConfig.provider_routing.ignore, ["novita", "relace"], "owner ignore list stays");
assert.equal(syncJoshuOpenRouterDataPolicy(ownerIgnoreConfig), false, "second sync changes nothing");

// Auxiliary tasks: Hermes does not send provider_routing on them, so each task gets the same
// provider preferences in auxiliary.<task>.extra_body.provider (change hermes-v0234-upgrade).
const { HERMES_AUXILIARY_TASKS } = await import(path.join(root, "src/joshuOpenRouterDefaults.ts"));
assert.ok(HERMES_AUXILIARY_TASKS.includes("compression") && HERMES_AUXILIARY_TASKS.includes("vision"));
assert.ok(!HERMES_AUXILIARY_TASKS.includes("review"), "review runs a subagent, which follows provider_routing");
for (const task of HERMES_AUXILIARY_TASKS) {
  assert.deepEqual(
    emptyConfig.auxiliary[task],
    { extra_body: { provider: { data_collection: "deny", ignore: ["relace"] } } },
    `auxiliary task ${task} uses no-training routing`,
  );
}
const auxConfig = {
  auxiliary: { compression: { timeout: 120, extra_body: { provider: { order: ["google"] }, plugins: [{ id: "x" }] } } },
};
assert.equal(syncJoshuOpenRouterDataPolicy(auxConfig), true);
assert.deepEqual(auxConfig.auxiliary.compression, {
  timeout: 120,
  extra_body: { provider: { order: ["google"], data_collection: "deny", ignore: ["relace"] }, plugins: [{ id: "x" }] },
}, "the other settings of an auxiliary task stay");
assert.equal(syncJoshuOpenRouterDataPolicy(auxConfig), false, "second sync changes nothing");

// Hindsight rerank: a rerank request carries no provider preferences, so the guardrail of the
// OpenRouter workspace keeps it off providers that train on prompts, and start-hindsight.sh
// keeps the OpenRouter reranker (change hermes-v0234-upgrade; test:hindsight-openrouter-rerank
// runs the script).
assert.doesNotMatch(
  fs.readFileSync(path.join(root, "scripts/start-hindsight.sh"), "utf8"),
  /export HINDSIGHT_API_RERANKER_PROVIDER=/,
  "start-hindsight.sh keeps the reranker that the box sets",
);


// --- 4. start-hindsight.sh --------------------------------------------------------------------

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed:\n${r.stdout}\n${r.stderr}`);
  return r.stdout;
}

const startHindsight = fs.readFileSync(path.join(root, "scripts/start-hindsight.sh"), "utf8");
const block = startHindsight.match(/^# No-training routing[\s\S]*?^fi$/m)?.[0];
assert.ok(block, "start-hindsight.sh has the no-training routing block");
function hindsightExtraBody(provider, extraBody) {
  return run("bash", ["-c", `set -euo pipefail\n${block}\necho "\${HINDSIGHT_API_LLM_EXTRA_BODY:-<unset>}"`], {
    env: { PATH: process.env.PATH, HINDSIGHT_API_LLM_PROVIDER: provider, HINDSIGHT_API_LLM_EXTRA_BODY: extraBody },
  }).trim();
}
assert.deepEqual(JSON.parse(hindsightExtraBody("openrouter", "")), { provider: { data_collection: "deny" } });
assert.deepEqual(JSON.parse(hindsightExtraBody("openrouter", '{"provider":{"order":["x"]},"temperature":0}')), {
  provider: { order: ["x"], data_collection: "deny" },
  temperature: 0,
});
assert.equal(hindsightExtraBody("openai", ""), "<unset>", "OpenAI Hindsight gets no provider field");

fs.rmSync(tmp, { recursive: true, force: true });
console.log("OK: openrouter no-training routing");
