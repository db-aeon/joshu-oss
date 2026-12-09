#!/usr/bin/env node
/**
 * Config sync of change skill-harness-runs (task 2.6): plugin joshu-skill-harness is in
 * `plugins.enabled`, in the global `toolsets` (which the workers use), and in the toolsets of the
 * interactive platforms, and a second sync changes nothing.
 *
 * Usage: tsx scripts/test-skill-harness-hermes-config.mjs
 */
import assert from "node:assert/strict";

import {
  SKILL_HARNESS_PLUGIN,
  syncInteractivePlatformKanbanToolsets,
  syncResearchPlugin,
  syncSkillHarnessPlugin,
} from "../src/hermesApi.ts";

const config = {
  plugins: { enabled: ["joshu-desktop"] },
  platform_toolsets: { api_server: ["hermes-api-server", "kanban"] },
};
const toolsets = ["kanban"];
assert.deepEqual(syncSkillHarnessPlugin(config, toolsets), { changed: true, pluginsChanged: true });
assert.deepEqual(config.plugins.enabled, ["joshu-desktop", SKILL_HARNESS_PLUGIN]);
assert.deepEqual(toolsets, ["kanban", SKILL_HARNESS_PLUGIN]);
assert.deepEqual(syncSkillHarnessPlugin(config, toolsets), { changed: false, pluginsChanged: false }, "second sync changes nothing");

syncResearchPlugin(config, toolsets);
assert.ok(config.plugins.enabled.includes(SKILL_HARNESS_PLUGIN), "the research sync keeps the skill harness");

assert.equal(syncInteractivePlatformKanbanToolsets(config, true), true);
assert.ok(config.platform_toolsets.api_server.includes(SKILL_HARNESS_PLUGIN), "jChat turns get run_skill");
assert.equal(syncInteractivePlatformKanbanToolsets(config, true), false);
console.log("ok Hermes config: joshu-skill-harness enabled for the gateway, the workers, and jChat");
