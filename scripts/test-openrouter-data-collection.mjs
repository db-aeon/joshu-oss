#!/usr/bin/env node
/**
 * No-training routing and allowed quantizations guard (spec model-provider-privacy, changes
 * openrouter-data-collection-deny and openrouter-exclude-4bit).
 *
 * 1. Static scan: each source file that sends a request to OpenRouter (contains
 *    "openrouter.ai/api") must use withOpenRouterDataPolicy or set data_collection.
 * 2. withOpenRouterDataPolicy and syncJoshuOpenRouterDataPolicy add the allowed quantizations,
 *    name no upstream provider, and keep other provider preferences.
 * 3. scripts/patch-hermes-openrouter-quantizations.py applies to a fixture with the anchor of
 *    Hermes v0.23.5, is idempotent, and gives the expected provider preferences.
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
  JOSHU_OPENROUTER_QUANTIZATIONS,
  withOpenRouterDataPolicy,
  syncJoshuOpenRouterDataPolicy,
} = await import(path.join(root, "src/joshuOpenRouterDefaults.ts"));

const Q = ["int8", "fp6", "fp8", "mxfp8", "fp16", "bf16", "fp32", "unknown"];
assert.equal(JOSHU_OPENROUTER_DATA_COLLECTION, "deny");
assert.deepEqual(JOSHU_OPENROUTER_QUANTIZATIONS, Q, "allowed quantizations: no 4-bit level, and unknown");
assert.deepEqual(withOpenRouterDataPolicy({ model: "m" }), {
  model: "m",
  provider: { data_collection: "deny", quantizations: Q },
});
assert.deepEqual(
  withOpenRouterDataPolicy({ model: "m", provider: { order: ["together"], data_collection: "allow" } }).provider,
  { order: ["together"], data_collection: "deny", quantizations: Q },
  "body helper keeps order and replaces allow",
);
assert.deepEqual(
  withOpenRouterDataPolicy({ model: "m", provider: { quantizations: ["fp4", "fp8"], ignore: ["novita"] } }).provider,
  { quantizations: ["fp4", "fp8"], ignore: ["novita"], data_collection: "deny" },
  "body helper keeps a list of quantizations and an ignore list of the request",
);
assert.equal("ignore" in withOpenRouterDataPolicy({ model: "m" }).provider, false, "Joshu names no upstream provider");
assert.equal("zdr" in withOpenRouterDataPolicy({ model: "m" }).provider, false, "no zero data retention");

const emptyConfig = {};
assert.equal(syncJoshuOpenRouterDataPolicy(emptyConfig), true, "first sync changes the config");
assert.deepEqual(emptyConfig.provider_routing, { data_collection: "deny", quantizations: Q });
assert.equal(syncJoshuOpenRouterDataPolicy(emptyConfig), false, "second sync changes nothing");
const orderConfig = { provider_routing: { order: ["together"], data_collection: "allow" } };
assert.equal(syncJoshuOpenRouterDataPolicy(orderConfig), true);
assert.deepEqual(orderConfig.provider_routing, { order: ["together"], data_collection: "deny", quantizations: Q });
// A box on the release before this change has the ignore list of change openrouter-exclude-relace.
const oldBoxConfig = { provider_routing: { data_collection: "deny", ignore: ["relace"] } };
assert.equal(syncJoshuOpenRouterDataPolicy(oldBoxConfig), true, "sync adds the quantizations on an old box");
assert.deepEqual(oldBoxConfig.provider_routing, { data_collection: "deny", ignore: ["relace"], quantizations: Q });
assert.equal(syncJoshuOpenRouterDataPolicy(oldBoxConfig), false, "second sync changes nothing");
const operatorConfig = { provider_routing: { data_collection: "deny", ignore: ["novita"], quantizations: ["fp4", "fp8"] } };
assert.equal(syncJoshuOpenRouterDataPolicy(operatorConfig), true, "sync adds the auxiliary tasks");
assert.deepEqual(
  operatorConfig.provider_routing,
  { data_collection: "deny", ignore: ["novita"], quantizations: ["fp4", "fp8"] },
  "an operator list of quantizations and the ignore list stay",
);
assert.equal(syncJoshuOpenRouterDataPolicy(operatorConfig), false, "second sync changes nothing");

// Auxiliary tasks: Hermes does not send provider_routing on them, so each task gets the same
// provider preferences in auxiliary.<task>.extra_body.provider (change hermes-v0234-upgrade).
const { HERMES_AUXILIARY_TASKS } = await import(path.join(root, "src/joshuOpenRouterDefaults.ts"));
assert.ok(HERMES_AUXILIARY_TASKS.includes("compression") && HERMES_AUXILIARY_TASKS.includes("vision"));
assert.ok(!HERMES_AUXILIARY_TASKS.includes("review"), "review runs a subagent, which follows provider_routing");
for (const task of HERMES_AUXILIARY_TASKS) {
  assert.deepEqual(
    emptyConfig.auxiliary[task],
    { extra_body: { provider: { data_collection: "deny", quantizations: Q } } },
    `auxiliary task ${task} uses no-training routing and the allowed quantizations`,
  );
}
const auxConfig = {
  auxiliary: { compression: { timeout: 120, extra_body: { provider: { order: ["google"] }, plugins: [{ id: "x" }] } } },
};
assert.equal(syncJoshuOpenRouterDataPolicy(auxConfig), true);
assert.deepEqual(auxConfig.auxiliary.compression, {
  timeout: 120,
  extra_body: { provider: { order: ["google"], data_collection: "deny", quantizations: Q }, plugins: [{ id: "x" }] },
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


// --- 3. Hermes patch: allowed quantizations on main turns ---------------------------------------

// The function of Hermes v0.23.5 (agent/chat_completion_helpers.py) that builds field provider of
// the request for main turns, Hermes cron jobs, workers, and subagents.
const HERMES_PREFS_FIXTURE = `import contextlib
from typing import Any


def _validated_openrouter_provider_sort(value):
    return value


def _provider_preferences_for_agent(agent) -> dict[str, Any]:
    """Build the validated provider-routing object shared by request paths."""
    flat = {"only": agent.providers_allowed, "ignore": agent.providers_ignored, "order": agent.providers_order,
        "sort": agent.provider_sort, "require_parameters": agent.provider_require_parameters,
        "data_collection": agent.provider_data_collection}
    per_model = {}
    with contextlib.suppress(Exception):
        from hermes_cli.config import load_config_readonly
        from hermes_constants import resolve_per_model_provider_routing
        _pr = load_config_readonly().get("provider_routing")
        per_model = resolve_per_model_provider_routing(agent.model, (_pr or {}).get("models") if isinstance(_pr, dict) else None)
    merged = {**flat, **{k: v for k, v in per_model.items() if k in flat}}
    merged["sort"] = _validated_openrouter_provider_sort(merged["sort"])
    merged["require_parameters"] = True if merged["require_parameters"] else None
    return {key: value for key, value in merged.items() if value}
`;
const hermesDir = path.join(tmp, "hermes");
fs.mkdirSync(path.join(hermesDir, "agent"), { recursive: true });
fs.mkdirSync(path.join(hermesDir, "hermes_cli"), { recursive: true });
fs.writeFileSync(path.join(hermesDir, "agent/__init__.py"), "");
fs.writeFileSync(path.join(hermesDir, "agent/chat_completion_helpers.py"), HERMES_PREFS_FIXTURE);
fs.writeFileSync(path.join(hermesDir, "hermes_cli/__init__.py"), "");
fs.writeFileSync(
  path.join(hermesDir, "hermes_cli/config.py"),
  `import json, os\n\ndef load_config_readonly():\n    raw = os.environ["FIXTURE_CONFIG"]\n    if raw == "unreadable":\n        raise OSError("config.yaml")\n    return json.loads(raw)\n`,
);
fs.writeFileSync(
  path.join(hermesDir, "hermes_constants.py"),
  "def resolve_per_model_provider_routing(model, models):\n    return (models or {}).get(model) or {}\n",
);
const quantPatch = path.join(root, "scripts/patch-hermes-openrouter-quantizations.py");
const patchSource = fs.readFileSync(quantPatch, "utf8");
assert.deepEqual(
  JSON.parse(patchSource.match(/^QUANTIZATIONS = (\[.*\])$/m)[1].replaceAll("'", '"')),
  Q,
  "the copy of the list in the Hermes patch is JOSHU_OPENROUTER_QUANTIZATIONS",
);
assert.doesNotMatch(patchSource, /["'](relace|wafer)["']/i, "the Hermes patch adds no upstream provider slug");
assert.match(fs.readFileSync(path.join(root, "scripts/apply-hermes-patches.sh"), "utf8"), /patch-hermes-openrouter-quantizations\.py/);
assert.match(run("python3", [quantPatch], { env: { ...process.env, HERMES_DIR: hermesDir } }), /patched/);
assert.match(run("python3", [quantPatch], { env: { ...process.env, HERMES_DIR: hermesDir } }), /already applied/);
const missingDir = path.join(tmp, "no-hermes");
fs.mkdirSync(missingDir);
assert.notEqual(
  spawnSync("python3", [quantPatch], { env: { ...process.env, HERMES_DIR: missingDir } }).status,
  0,
  "the patch fails when its target is missing",
);

function hermesPrefs(config) {
  const script = [
    "import json, sys, types",
    `sys.path.insert(0, ${JSON.stringify(hermesDir)})`,
    "from agent.chat_completion_helpers import _provider_preferences_for_agent",
    "agent = types.SimpleNamespace(providers_allowed=None, providers_ignored=['novita'], providers_order=None,",
    "    provider_sort=None, provider_require_parameters=False, provider_data_collection='deny', model='m')",
    "print(json.dumps(_provider_preferences_for_agent(agent)))",
  ].join("\n");
  return JSON.parse(
    run("python3", ["-I", "-c", script], {
      env: { PATH: process.env.PATH, FIXTURE_CONFIG: typeof config === "string" ? config : JSON.stringify(config) },
    }),
  );
}
assert.deepEqual(
  hermesPrefs({ provider_routing: { data_collection: "deny", quantizations: Q } }),
  { ignore: ["novita"], data_collection: "deny", quantizations: Q },
  "a main turn sends the allowed quantizations of the config",
);
assert.deepEqual(
  hermesPrefs({ provider_routing: { quantizations: ["fp4", "fp8"] } }).quantizations,
  ["fp4", "fp8"],
  "an operator list of the config wins",
);
assert.deepEqual(
  hermesPrefs({ provider_routing: { quantizations: Q, models: { m: { quantizations: ["bf16"] } } } }).quantizations,
  ["bf16"],
  "a per-model entry of provider_routing.models can set the list",
);
assert.deepEqual(hermesPrefs({}).quantizations, Q, "config without a list: the copy of the patch");
assert.deepEqual(hermesPrefs("unreadable").quantizations, Q, "unreadable config: the copy of the patch");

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
