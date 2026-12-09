#!/usr/bin/env node
/**
 * OpenRouter app attribution: every Joshu call to OpenRouter counts toward the app Joshu
 * (https://joshu.me), so the usage of the fleet shows on the OpenRouter rankings with a link
 * to the site.
 *
 * 1. Static scan: each TypeScript or JavaScript file in src/ and scripts/ that sends a request to
 *    OpenRouter uses joshuOpenRouterHeaders, or names https://joshu.me as HTTP-Referer.
 * 2. joshuOpenRouterHeaders gives the attribution headers and the call name.
 * 3. syncJoshuOpenRouterAttribution puts the headers into model.default_headers of the Hermes
 *    config, keeps other headers, and changes nothing on a second run.
 *
 * Usage: npm run test:openrouter-attribution
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SELF = "scripts/test-openrouter-attribution.mjs";

// --- 1. Static scan --------------------------------------------------------------------------

const OPENROUTER_REQUEST = /openrouter\.ai\/api/;
const ATTRIBUTION = /joshuOpenRouterHeaders|"HTTP-Referer": "https:\/\/joshu\.me"/;
const SOURCE = /\.(ts|tsx|mts|mjs|js|cjs)$/;
// Tests and test fakes point at OpenRouter without calling it.
const NOT_A_CALLER = /\.test\.(ts|mjs)$|^scripts\/test-/;

const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "--", "src", "scripts"], {
  cwd: root,
  encoding: "utf8",
})
  .split("\n")
  .filter((file) => file && SOURCE.test(file) && file !== SELF && !NOT_A_CALLER.test(file))
  .filter((file) => fs.existsSync(path.join(root, file)));
const callers = files.filter((file) => OPENROUTER_REQUEST.test(fs.readFileSync(path.join(root, file), "utf8")));
const missing = callers.filter((file) => !ATTRIBUTION.test(fs.readFileSync(path.join(root, file), "utf8")));
assert.deepEqual(
  missing,
  [],
  `files call OpenRouter without the Joshu app attribution (use joshuOpenRouterHeaders from src/joshuOpenRouterDefaults.ts): ${missing.join(", ")}`,
);
for (const known of ["src/day0/llm.ts", "src/research/pipeline/llm.ts", "src/shareChat/answer.ts", "scripts/merge-hermes-factory-skill.mjs"]) {
  assert.ok(callers.includes(known), `static scan sees ${known}`);
}

// --- 2. Request headers ------------------------------------------------------------------------

const { JOSHU_OPENROUTER_APP_HEADERS, joshuOpenRouterHeaders, syncJoshuOpenRouterAttribution } = await import(
  path.join(root, "src/joshuOpenRouterDefaults.ts")
);

assert.deepEqual(joshuOpenRouterHeaders("research report (plan)"), {
  "HTTP-Referer": "https://joshu.me",
  "X-OpenRouter-Title": "Joshu",
  "X-Title": "Joshu",
  "X-OpenRouter-Categories": "personal-agent",
  "X-Joshu-Call": "research report (plan)",
});

// The merge script cannot import the TypeScript module, so it repeats the headers.
const mergeScript = fs.readFileSync(path.join(root, "scripts/merge-hermes-factory-skill.mjs"), "utf8");
for (const [name, value] of Object.entries(JOSHU_OPENROUTER_APP_HEADERS)) {
  assert.ok(mergeScript.includes(`"${name}": "${value}"`), `merge-hermes-factory-skill.mjs sends ${name}: ${value}`);
}

// --- 3. Hermes config --------------------------------------------------------------------------

const empty = {};
assert.equal(syncJoshuOpenRouterAttribution(empty), true, "first sync changes the config");
assert.deepEqual(empty.model.default_headers, JOSHU_OPENROUTER_APP_HEADERS);
assert.equal(syncJoshuOpenRouterAttribution(empty), false, "second sync changes nothing");

const withModel = {
  model: { default: "deepseek/deepseek-v4.1-flash-1017", provider: "openrouter", default_headers: { "User-Agent": "box" } },
};
assert.equal(syncJoshuOpenRouterAttribution(withModel), true);
assert.equal(withModel.model.default, "deepseek/deepseek-v4.1-flash-1017", "the model stays");
assert.equal(withModel.model.provider, "openrouter", "the provider stays");
assert.equal(withModel.model.default_headers["User-Agent"], "box", "other headers stay");
assert.equal(withModel.model.default_headers["HTTP-Referer"], "https://joshu.me");

const hermesAttribution = { model: { default_headers: { "HTTP-Referer": "https://hermes-agent.nousresearch.com", "X-Title": "Hermes Agent" } } };
assert.equal(syncJoshuOpenRouterAttribution(hermesAttribution), true);
assert.equal(hermesAttribution.model.default_headers["HTTP-Referer"], "https://joshu.me", "Joshu replaces another referer");
assert.equal(hermesAttribution.model.default_headers["X-Title"], "Joshu");

console.log(`openrouter attribution: ${callers.length} callers attributed, Hermes config sync ok`);
