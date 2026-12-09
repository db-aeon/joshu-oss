#!/usr/bin/env npx tsx
/**
 * Tests: the Hermes config of change owner-projects (tasks 4.1, 4.5, and 4.6) for both values of
 * switch JOSHU_OWNER_PROJECTS. On: plugin joshu-owner-projects replaces joshu-realtime-goals in the
 * plugin list and the toolsets, and the gateway settings of design decision 8 are written. Off:
 * nothing new is written, and a rollback removes the two platforms of the plugin. A second sync
 * changes nothing, so config.yaml keeps its bytes and Hermes restarts no platform adapter.
 *
 * Usage: npx tsx scripts/test-owner-projects-hermes-config.mjs
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";

delete process.env.JOSHU_OWNER_PROJECTS;
const {
  OWNER_PROJECTS_PLUGIN,
  REALTIME_GOALS_PLUGIN,
  ownerHomeChannelsFromBox,
  syncInteractivePlatformKanbanToolsets,
  syncOwnerProjectsGatewaySettings,
  syncOwnerProjectsPlugins,
} = await import("../src/hermesApi.ts");
const { readManagedHermesConfig, writeMergedHermesConfig } = await import("../src/hermesConfigSplit.ts");

const clone = (value) => JSON.parse(JSON.stringify(value));

/** A config as release 0.1.68 writes it (realtime goals on). */
function boxConfig() {
  return {
    plugins: { enabled: ["joshu-desktop", "joshu-realtime-goals", "joshu-research"] },
    toolsets: ["mcp-gbrain", "kanban", "joshu-realtime-goals", "joshu-research"],
    platform_toolsets: {
      api_server: ["hermes-api-server", "kanban", "joshu-realtime-goals", "joshu-research"],
      slack: ["hermes-slack", "joshu-realtime-goals"],
    },
    display: { tool_progress: "off" },
    platforms: {
      sms: { enabled: false },
      slack: { extra: { reply_in_thread: false, gateway_restart_notification: false } },
    },
  };
}

// ── 4.6 plugin list and toolsets ──────────────────────────────────────────────────────────────
{
  // Switch off: nothing changes.
  const config = boxConfig();
  const toolsets = [...config.toolsets];
  assert.deepEqual(syncOwnerProjectsPlugins(config, toolsets, false), { changed: false, pluginsChanged: false });
  assert.deepEqual(config, boxConfig());
  assert.deepEqual(toolsets, boxConfig().toolsets);
  assert.equal(syncInteractivePlatformKanbanToolsets(config, false), true, "the usual pins are added");
  assert.ok(config.platform_toolsets.api_server.includes(REALTIME_GOALS_PLUGIN));
  assert.equal(syncInteractivePlatformKanbanToolsets(config, false), false);
}
{
  // Switch on: joshu-realtime-goals leaves every list, joshu-owner-projects is enabled.
  const config = boxConfig();
  const toolsets = [...config.toolsets];
  assert.deepEqual(syncOwnerProjectsPlugins(config, toolsets, true), { changed: true, pluginsChanged: true });
  assert.deepEqual(config.plugins.enabled, ["joshu-desktop", "joshu-research", OWNER_PROJECTS_PLUGIN]);
  assert.deepEqual(toolsets, ["mcp-gbrain", "kanban", "joshu-research"]);
  assert.deepEqual(config.platform_toolsets.slack, ["hermes-slack"]);
  assert.ok(!config.platform_toolsets.api_server.includes(REALTIME_GOALS_PLUGIN));
  syncInteractivePlatformKanbanToolsets(config, true);
  assert.ok(!config.platform_toolsets.api_server.includes(REALTIME_GOALS_PLUGIN), "the pin list no longer adds it");
  assert.equal(syncInteractivePlatformKanbanToolsets(config, true), false);
  assert.deepEqual(syncOwnerProjectsPlugins(config, toolsets, true), { changed: false, pluginsChanged: false });
  // Rollback: the switch goes off again; the new plugin leaves the list.
  assert.deepEqual(syncOwnerProjectsPlugins(config, toolsets, false), { changed: true, pluginsChanged: true });
  assert.ok(!config.plugins.enabled.includes(OWNER_PROJECTS_PLUGIN));
}

// ── 4.5 gateway settings ──────────────────────────────────────────────────────────────────────
const homes = { joshu_sms: "+15550001111", slack: "UOWNER", telegram: "4242" };
{
  // Switch off on a box that never had it on: nothing is written.
  const config = boxConfig();
  assert.equal(syncOwnerProjectsGatewaySettings(config, { enabled: false }), false);
  assert.deepEqual(config, boxConfig());
}
{
  const config = boxConfig();
  assert.equal(syncOwnerProjectsGatewaySettings(config, { enabled: true, homeChannels: homes }), true);
  assert.equal(config.display.busy_input_mode, "queue");
  assert.equal(config.display.tool_progress, "off", "other display keys stay");
  assert.equal(config.streaming.enabled, true);
  for (const name of ["joshu_sms", "joshu_email", "joshu_inbox", "slack", "telegram"]) {
    assert.equal(config.display.platforms[name].streaming, false, name);
    assert.equal(config.platforms[name].extra.gateway_restart_notification, false, name);
    assert.ok(config.platforms[name].home_channel, `${name} has a home channel`);
    assert.equal(config.platforms[name].home_channel.platform, name);
  }
  assert.equal(config.platforms.joshu_sms.enabled, true);
  assert.equal(config.platforms.joshu_inbox.enabled, true);
  assert.deepEqual(config.platforms.joshu_sms.extra.allow_from, ["owner"]);
  assert.deepEqual(config.platforms.joshu_inbox.extra.allow_from, ["owner"]);
  assert.equal(config.platforms.joshu_sms.home_channel.chat_id, "+15550001111");
  assert.equal(config.platforms.joshu_inbox.home_channel.chat_id, "owner");
  assert.equal(config.platforms.joshu_email.enabled, true);
  assert.deepEqual(config.platforms.joshu_email.extra.allow_from, ["owner"]);
  assert.equal(config.platforms.joshu_email.home_channel.chat_id, "owner-email", "no home channel notice in an email thread");
  assert.equal(config.platforms.slack.home_channel.chat_id, "UOWNER");
  assert.equal(config.platforms.telegram.home_channel.chat_id, "4242");
  assert.equal(config.platforms.slack.extra.strict_mention, true);
  assert.equal(config.platforms.slack.extra.reply_in_thread, false, "the Slack chat settings stay");
  assert.equal(config.platforms.sms.enabled, false, "the native SMS platform stays off");
  assert.equal("enabled" in config.platforms.slack, false, "Slack stays enabled by its token, not by the config");

  // A second sync changes nothing, and the YAML bytes stay the same.
  const yaml = YAML.stringify(config);
  const again = YAML.parse(yaml);
  assert.equal(syncOwnerProjectsGatewaySettings(again, { enabled: true, homeChannels: homes }), false);
  assert.equal(YAML.stringify(again), yaml);

  // No owner ids known: no home channel for those, the owner inbox still gets one.
  const bare = boxConfig();
  syncOwnerProjectsGatewaySettings(bare, { enabled: true, homeChannels: {} });
  assert.equal(bare.platforms.joshu_sms.home_channel, undefined);
  assert.equal(bare.platforms.slack.home_channel, undefined);
  assert.equal(bare.platforms.joshu_inbox.home_channel.chat_id, "owner");

  // Rollback: the switch goes off. The plugin platforms leave; the rest stays as written.
  const rolled = clone(config);
  assert.equal(syncOwnerProjectsGatewaySettings(rolled, { enabled: false }), true);
  assert.equal(rolled.platforms.joshu_sms, undefined);
  assert.equal(rolled.platforms.joshu_inbox, undefined);
  assert.equal(rolled.platforms.joshu_email, undefined);
  assert.equal(rolled.display.platforms.joshu_sms, undefined);
  assert.equal(rolled.display.platforms.slack.streaming, false);
  assert.equal(syncOwnerProjectsGatewaySettings(rolled, { enabled: false }), false);
}

// ── an unchanged sync writes no file (Hermes v0.23.5 restarts a platform adapter on a change) ──
{
  const home = mkdtempSync(path.join(os.tmpdir(), "owner-projects-hermes-home-"));
  const first = boxConfig();
  syncOwnerProjectsPlugins(first, first.toolsets, true);
  syncOwnerProjectsGatewaySettings(first, { enabled: true, homeChannels: homes });
  assert.equal(await writeMergedHermesConfig(home, first), true);
  const file = path.join(home, "config.yaml");
  const bytes = readFileSync(file, "utf8");
  const mtime = statSync(file).mtimeMs;
  const { managed } = await readManagedHermesConfig(home);
  const toolsets = Array.isArray(managed.toolsets) ? managed.toolsets : [];
  assert.deepEqual(syncOwnerProjectsPlugins(managed, toolsets, true), { changed: false, pluginsChanged: false });
  assert.equal(syncOwnerProjectsGatewaySettings(managed, { enabled: true, homeChannels: homes }), false);
  assert.equal(await writeMergedHermesConfig(home, managed), false, "no write for an unchanged config");
  assert.equal(readFileSync(file, "utf8"), bytes);
  assert.equal(statSync(file).mtimeMs, mtime);
}

// ── home channel ids from the box settings ────────────────────────────────────────────────────
{
  const root = mkdtempSync(path.join(os.tmpdir(), "owner-projects-root-"));
  const saved = {};
  for (const key of ["TWILIO_OWNER_CALLER", "SLACK_ALLOWED_USERS", "SLACK_HOME_CHANNEL", "TELEGRAM_ALLOWED_USERS", "TELEGRAM_HOME_CHANNEL"]) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  try {
    process.env.TWILIO_OWNER_CALLER = "+1 (555) 000-1111";
    process.env.SLACK_ALLOWED_USERS = "UOWNER,UOTHER";
    process.env.TELEGRAM_ALLOWED_USERS = "4242";
    assert.deepEqual(ownerHomeChannelsFromBox(root), { joshu_sms: "+15550001111", slack: "UOWNER", telegram: "4242" });
    process.env.SLACK_HOME_CHANNEL = "C123";
    assert.equal(ownerHomeChannelsFromBox(root).slack, undefined, "the box home channel wins");
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

console.log("test-owner-projects-hermes-config: ok");
