#!/usr/bin/env npx tsx
/**
 * Tests: Hermes config defaults that ensureJoshuHermesConfig writes (change hermes-v0234-upgrade):
 * the config of the Hindsight plugin (spec hindsight-memory), the limits of Hermes runs, and no
 * background review notice to the owner (change hermes-review-notices).
 * For the Hindsight plugin: The plugin uses the Hindsight
 * server of the box, Kanban workers and Hermes cron jobs do not save to memory, a Hermes cron
 * job gets no automatic recall, the owner sees no recall status line, and the keys that the
 * plugin no longer reads are gone.
 *
 * The name of the connectors toolset: Hermes names the toolset of MCP server joshu_connectors
 * mcp-joshu_connectors, and Joshu replaces the old name mcp-joshu-connectors in a box config.
 *
 * Usage: npm run test:hermes-config-defaults
 */
import assert from "node:assert/strict";

for (const name of Object.keys(process.env)) {
  if (name.startsWith("HINDSIGHT_")) delete process.env[name];
}
process.env.HINDSIGHT_BANK_MISSION = "a mission the plugin does not read";

const { buildHindsightConfig } = await import("../src/hermesApi.ts");

let config = buildHindsightConfig();
assert.equal(config.mode, "local_external");
assert.equal(config.api_url, "http://127.0.0.1:8888");
assert.equal(config.auto_recall, true);
assert.equal(config.auto_retain, true);
assert.equal(config.retain_kanban, false);
assert.equal(config.recall_cron, false);
assert.equal(config.retain_cron, false);
assert.equal(config.recall_indicator, false);
assert.equal("bank_mission" in config, false);
assert.equal("bank_retain_mission" in config, false);
// A Kanban worker gets no automatic recall (change kanban-worker-recall); owner sessions keep it.
assert.deepEqual(config.chats, { kanban: { auto_recall: false } });

process.env.HINDSIGHT_RETAIN_KANBAN = "true";
process.env.HINDSIGHT_RETAIN_CRON = "true";
process.env.HINDSIGHT_RECALL_CRON = "true";
process.env.HINDSIGHT_RECALL_KANBAN = "true";
config = buildHindsightConfig();
assert.equal(config.retain_kanban, true, "an env value can still turn on saves of Kanban workers");
assert.equal(config.retain_cron, true, "an env value can still turn on saves of Hermes cron jobs");
assert.equal(config.recall_cron, true, "an env value can still turn on recall of Hermes cron jobs");
assert.equal("chats" in config, false, "an env value can turn on the automatic recall of Kanban workers");

// The limits of Hermes runs (change hermes-v0234-upgrade): the step limit stays 90 when the box
// config has none, a value that is there stays, and the stream lifetime cap is set.
const { syncJoshuAgentLimits } = await import("../src/hermesApi.ts");
const fresh = {};
assert.equal(syncJoshuAgentLimits(fresh), true);
assert.deepEqual(fresh.agent, { stream_max_lifetime: 1200, max_turns: 90 });
assert.equal(syncJoshuAgentLimits(fresh), false, "a second sync changes nothing");
const ownLimit = { agent: { max_turns: 150, reasoning_effort: "low" } };
assert.equal(syncJoshuAgentLimits(ownLimit), true);
assert.deepEqual(ownLimit.agent, { max_turns: 150, reasoning_effort: "low", stream_max_lifetime: 1200 });

// No low-disk question about session pruning on the owner's chat: Joshu writes
// sessions.auto_prune false when the key is missing, and keeps a value that is there.
const { syncHermesSessionAutoPrune } = await import("../src/hermesApi.ts");
const noPrune = { sessions: { retention_days: 30 } };
assert.equal(syncHermesSessionAutoPrune(noPrune), true);
assert.deepEqual(noPrune.sessions, { retention_days: 30, auto_prune: false });
assert.equal(syncHermesSessionAutoPrune(noPrune), false, "a second sync changes nothing");
const ownPrune = { sessions: { auto_prune: true } };
assert.equal(syncHermesSessionAutoPrune(ownPrune), false);
assert.equal(ownPrune.sessions.auto_prune, true);

// No "💾 Self-improvement review" notice on the owner's chat (change hermes-review-notices): Joshu
// writes display.memory_notifications off, keeps the other display keys, and turns an "on" or
// "verbose" value off. Hermes reads YAML `off` as false, so false counts as off too.
const YAML = (await import("yaml")).default;
const { syncHermesReviewNotifications } = await import("../src/hermesApi.ts");
const noNotice = { display: { tool_progress: "off", busy_input_mode: "queue" } };
assert.equal(syncHermesReviewNotifications(noNotice), true);
assert.deepEqual(noNotice.display, { tool_progress: "off", busy_input_mode: "queue", memory_notifications: "off" });
assert.equal(syncHermesReviewNotifications(noNotice), false, "a second sync changes nothing");
const roundTrip = YAML.parse(YAML.stringify(noNotice));
assert.equal(syncHermesReviewNotifications(roundTrip), false, "the value survives a YAML round trip");
const noDisplay = {};
assert.equal(syncHermesReviewNotifications(noDisplay), true);
assert.deepEqual(noDisplay.display, { memory_notifications: "off" });
for (const value of ["on", "verbose", true, "ON"]) {
  const own = { display: { memory_notifications: value } };
  assert.equal(syncHermesReviewNotifications(own), true, `${value} becomes off`);
  assert.equal(own.display.memory_notifications, "off");
}
assert.equal(syncHermesReviewNotifications({ display: { memory_notifications: false } }), false);
assert.equal(syncHermesReviewNotifications({ display: { memory_notifications: "Off" } }), false);

// The built-in connectors of Hermes stay off (change hermes-builtin-connectors-off): Joshu writes both
// keys, keeps the other keys of `tools` and `nous`, and turns an "on" value off.
const { syncHermesBuiltinConnectorsOff } = await import("../src/hermesApi.ts");
const freshConnectors = {};
assert.equal(syncHermesBuiltinConnectorsOff(freshConnectors), true);
assert.deepEqual(freshConnectors, { tools: { connectors: { enabled: false } }, nous: { guest: false } });
assert.equal(syncHermesBuiltinConnectorsOff(freshConnectors), false, "a second sync changes nothing");
const ownConnectors = { tools: { tool_search: { enabled: "auto" }, connectors: { enabled: true } }, nous: { guest: true, other: 1 } };
assert.equal(syncHermesBuiltinConnectorsOff(ownConnectors), true);
assert.deepEqual(ownConnectors, {
  tools: { tool_search: { enabled: "auto" }, connectors: { enabled: false } },
  nous: { guest: false, other: 1 },
});
// Hermes also reads a plain boolean, and each key alone is not enough.
for (const half of [{ tools: { connectors: true }, nous: { guest: false } }, { tools: { connectors: { enabled: false } } }]) {
  assert.equal(syncHermesBuiltinConnectorsOff(half), true);
  assert.deepEqual(half, { tools: { connectors: { enabled: false } }, nous: { guest: false } });
}

// The Langfuse plugin left the core of Hermes: the old name in box env files becomes langfuse,
// and the relay plugin keeps it off.
const { joshuPluginNamesFromEnv } = await import("../src/hermesApi.ts");
assert.deepEqual(joshuPluginNamesFromEnv("observability/langfuse, joshu-desktop"), ["langfuse", "joshu-desktop"]);
assert.deepEqual(joshuPluginNamesFromEnv("langfuse,observability/langfuse"), ["langfuse"]);
assert.deepEqual(joshuPluginNamesFromEnv("joshu-langfuse-relay,observability/langfuse"), ["joshu-langfuse-relay"]);
assert.deepEqual(joshuPluginNamesFromEnv(undefined), []);

// A config of release 0.1.68 lists the old name; config sync moves it to the new one.
const { syncLangfusePluginEntries } = await import("../src/hermesApi.ts");
const oldConfig = { plugins: { enabled: ["observability/langfuse", "joshu-desktop", "langfuse"], disabled: ["observability/langfuse"] } };
assert.equal(syncLangfusePluginEntries(oldConfig, "observability/langfuse"), true);
assert.deepEqual(oldConfig.plugins, { enabled: ["langfuse", "joshu-desktop"], disabled: ["langfuse"] });
assert.equal(syncLangfusePluginEntries(oldConfig, "langfuse"), false);
const relayConfig = { plugins: { enabled: ["observability/langfuse", "joshu-langfuse-relay"] } };
assert.equal(syncLangfusePluginEntries(relayConfig, "joshu-langfuse-relay,joshu-desktop"), true);
assert.deepEqual(relayConfig.plugins.enabled, ["joshu-langfuse-relay"]);
assert.equal(syncLangfusePluginEntries({}, "langfuse"), false);

// Every Hermes approval prompt goes to the owner prompt store (change owner-prompt-store, task 3.3).
const { syncOwnerPromptApprovalConfig } = await import("../src/hermesApi.ts");
const approvalConfig = YAML.parse("approvals:\n  mode: manual\n  timeout: 60\nplugins:\n  enabled:\n    - joshu-desktop\n");
assert.deepEqual(syncOwnerPromptApprovalConfig(approvalConfig), { changed: true, pluginsChanged: true });
assert.equal(approvalConfig.security.approval.transport, "joshu");
assert.equal(approvalConfig.security.approval.transport_fallback, "deny");
assert.equal(approvalConfig.approvals.timeout, 300);
// The command reviewer is on with the reviewer policy of Joshu (change plain-approvals, task 1.1).
assert.equal(approvalConfig.approvals.mode, "smart", "an old mode manual changes to smart");
const { ownerFilesDir, reviewerPolicy } = await import("../src/ownerPrompts/reviewerPolicy.ts");
assert.equal(approvalConfig.approvals.smart_policy, reviewerPolicy());
assert.ok(reviewerPolicy().includes(ownerFilesDir()), "the policy names the files folder of the box");
assert.ok(reviewerPolicy("/data/files/users/pat").includes("/data/files/users/pat"));
assert.deepEqual(approvalConfig.plugins.enabled, ["joshu-desktop", "joshu-owner-prompts"]);
const approvalYaml = YAML.stringify(approvalConfig);
assert.deepEqual(syncOwnerPromptApprovalConfig(approvalConfig), { changed: false, pluginsChanged: false });
assert.equal(YAML.stringify(approvalConfig), approvalYaml, "a second run changes nothing");
const builtinConfig = { security: { allow_lazy_installs: false, approval: { transport: "builtin", transport_fallback: "builtin" } } };
assert.equal(syncOwnerPromptApprovalConfig(builtinConfig).changed, true);
assert.deepEqual(builtinConfig.security, { allow_lazy_installs: false, approval: { transport: "joshu", transport_fallback: "deny" } });

// The connectors toolset has the name that Hermes gives it: mcp-<server> with the server name
// joshu_connectors from mcp_servers. A cron job that named the old mcp-joshu-connectors got no
// connectors tools, so Joshu replaces the old name in the toolsets of a box config.
const {
  JOSHU_CONNECTORS_TOOLSET,
  LEGACY_JOSHU_CONNECTORS_TOOLSET,
  reorderHermesToolsets,
  toolsetsWithComposio,
  withCurrentToolsetNames,
} = await import("../src/composioHermesMcpPolicy.ts");
assert.equal(JOSHU_CONNECTORS_TOOLSET, "mcp-joshu_connectors");
assert.deepEqual(
  withCurrentToolsetNames(["mcp-gbrain", LEGACY_JOSHU_CONNECTORS_TOOLSET, "kanban"]),
  ["mcp-gbrain", "mcp-joshu_connectors", "kanban"],
);
assert.deepEqual(
  withCurrentToolsetNames([LEGACY_JOSHU_CONNECTORS_TOOLSET, "mcp-joshu_connectors"]),
  ["mcp-joshu_connectors"],
  "a config with both names keeps one",
);
assert.deepEqual(
  reorderHermesToolsets(["browser", "mcp-composio", LEGACY_JOSHU_CONNECTORS_TOOLSET, "mcp-gbrain"]),
  ["mcp-gbrain", "mcp-joshu_connectors", "browser", "mcp-composio"],
);
assert.deepEqual(
  toolsetsWithComposio(["mcp-gbrain", LEGACY_JOSHU_CONNECTORS_TOOLSET], true),
  ["mcp-gbrain", "mcp-joshu_connectors", "mcp-composio"],
);

// The connectors toolset name matches the MCP server name that Joshu writes to mcp_servers.
const hermesApiSource = (await import("node:fs")).readFileSync(new URL("../src/hermesApi.ts", import.meta.url), "utf8");
assert.match(hermesApiSource, /mcpServers\.joshu_connectors = /, "the connectors MCP server is joshu_connectors");
assert.equal(hermesApiSource.includes('"mcp-joshu-connectors"'), false, "hermesApi.ts uses no old toolset name");

assert.match(hermesApiSource, /if \(syncHermesBuiltinConnectorsOff\(config\)\) changed = true;/, "the config sync turns the built-in connectors off");

console.log("test-hermes-config-defaults: ok");
