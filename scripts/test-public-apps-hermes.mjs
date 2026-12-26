#!/usr/bin/env node
/**
 * Hermes side of change public-apps (tasks 7.1 and 7.2): the config sync turns on plugin
 * joshu-public-apps for the gateway, the workers, and jChat; skill public-apps is in the list of
 * enabled skills, with each value of its front matter quoted; and the context file of the companion
 * points to the skill and forbids a temporary tunnel.
 *
 * Usage: tsx scripts/test-public-apps-hermes.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { PUBLIC_APPS_PLUGIN, syncInteractivePlatformKanbanToolsets, syncPublicAppsPlugin, syncResearchPlugin } from "../src/hermesApi.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => fs.readFileSync(path.join(repoRoot, file), "utf8");

// Config sync.
const config = {
  plugins: { enabled: ["joshu-desktop"] },
  platform_toolsets: { api_server: ["hermes-api-server", "kanban"] },
};
const toolsets = ["kanban"];
assert.deepEqual(syncPublicAppsPlugin(config, toolsets), { changed: true, pluginsChanged: true });
assert.deepEqual(config.plugins.enabled, ["joshu-desktop", PUBLIC_APPS_PLUGIN]);
assert.deepEqual(toolsets, ["kanban", PUBLIC_APPS_PLUGIN], "a worker gets the tools too");
assert.deepEqual(syncPublicAppsPlugin(config, toolsets), { changed: false, pluginsChanged: false }, "a second sync changes nothing");
syncResearchPlugin(config, toolsets);
assert.ok(config.plugins.enabled.includes(PUBLIC_APPS_PLUGIN), "the research sync keeps the plugin");
assert.equal(syncInteractivePlatformKanbanToolsets(config), true);
assert.ok(config.platform_toolsets.api_server.includes(PUBLIC_APPS_PLUGIN), "a jChat turn gets the tools");
assert.equal(syncInteractivePlatformKanbanToolsets(config), false);
console.log("ok Hermes config: joshu-public-apps enabled for the gateway, the workers, and jChat");

// The plugin: the toolset name equals the plugin name, which the config sync relies on.
assert.match(read(".hermes/plugins/joshu-public-apps/plugin.yaml"), /^name: joshu-public-apps$/m);
assert.match(read(".hermes/plugins/joshu-public-apps/tools.py"), /^TOOLSET = "joshu-public-apps"$/m);
assert.match(read(".hermes/plugins/README.md"), /^## joshu-public-apps$/m, "the plugin is in the list of the plugins");

// The skill: enabled, and each value of the front matter quoted (a value with a colon breaks the YAML).
const skill = read("integrations/hermes/skills/apps/public-apps/SKILL.md");
const frontMatter = skill.match(/^---\n([\s\S]*?)\n---\n/)?.[1] ?? "";
assert.ok(frontMatter, "the skill has front matter");
for (const line of frontMatter.split("\n")) {
  const value = line.match(/^\s*[a-z_]+:\s*(\S.*)$/)?.[1];
  if (value !== undefined) assert.match(value, /^".*"$/, `quoted value: ${line}`);
}
assert.match(frontMatter, /^name: "public-apps"$/m);
assert.match(read("integrations/hermes/skills-enabled.yaml"), /^ {2}- public-apps$/m);
for (const rule of ["`PORT`", "`DATA_DIR`", "`HTTPS_PROXY`", "secrets file", "temporary tunnel", "phone", "Move an app that you built earlier", "public_app_publish"]) {
  assert.ok(skill.includes(rule), `the skill has the rule: ${rule}`);
}
for (const tool of read(".hermes/plugins/joshu-public-apps/plugin.yaml").matchAll(/^ {2}- (public_app_\w+)$/gm)) {
  assert.ok(skill.includes(`\`${tool[1]}\``), `the skill names tool ${tool[1]}`);
}
console.log("ok skill public-apps");

// The context file of the companion.
const context = read("src/hermesContextFile.ts");
assert.match(context, /"## Public apps"/);
assert.match(context, /skill \*\*public-apps\*\*[^"]*Never open a temporary tunnel/);
console.log("ok context file");

// The chat panel of the desktop app Apps: the turn context names the open app and the tools.
const { buildAppAgentSystemMessages } = await import("../src/agUiAppContext.ts");
const manifest = JSON.parse(read("arozos/subservice/public-apps/joshu.app.json"));
const turn = buildAppAgentSystemMessages(manifest, { mode: "embedded", gui: { view: "app", app: { name: "shipping-calculator", title: "Shipping calculator" } } })
  .map((message) => message.content)
  .join("\n");
assert.match(turn, /shipping-calculator/);
assert.match(turn, /load skill public-apps/);
assert.match(turn, /public_app_create/);
console.log("ok turn context of the desktop app Apps");
