#!/usr/bin/env node
/**
 * Test of the Hermes pin check (spec hermes-pin, requirement "One Hermes pin per release").
 * The check passes on this checkout, fails after a hand edit of one pin file, and the sync
 * fixes the edit.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const script = join(root, "scripts/sync-vps-hermes-pin.mjs");
const files = ["deploy/RELEASE.json", "deploy/Dockerfile", "deploy/.env.vps.example", "deploy/.env.vps.example.oss"];

function run(dir, flag) {
  const args = [script, "--root", dir];
  if (flag) args.push(flag);
  return spawnSync(process.execPath, args, { encoding: "utf8" });
}

assert.equal(run(root, "--check").status, 0, "the pin check passes on this checkout");

const temp = mkdtempSync(join(tmpdir(), "hermes-pin-"));
try {
  mkdirSync(join(temp, "deploy"));
  // joshu-oss has no deploy/.env.vps.example.oss: the OSS export copies it to .env.vps.example.
  const present = files.filter((file) => existsSync(join(root, file)));
  for (const file of present) cpSync(join(root, file), join(temp, file));

  const exampleName = present.includes("deploy/.env.vps.example.oss") ? ".env.vps.example.oss" : ".env.vps.example";
  const example = join(temp, "deploy", exampleName);
  writeFileSync(
    example,
    readFileSync(example, "utf8").replace(/^HERMES_AGENT_REF=\S+$/m, "HERMES_AGENT_REF=0000000"),
  );
  const failed = run(temp, "--check");
  assert.equal(failed.status, 1, "the pin check fails after a hand edit");
  assert.ok(failed.stderr.includes(`${exampleName}: 0000000`), "the failure names the file and the commit");

  assert.equal(run(temp).status, 0, "the sync runs");
  assert.equal(run(temp, "--check").status, 0, "the pin check passes after the sync");
} finally {
  rmSync(temp, { recursive: true, force: true });
}

// The Langfuse plugin of the image is the commit that the plugin catalog of the Hermes pin names
// (change hermes-v0234-upgrade, design.md decision 3). Needs a checkout of the Hermes pin.
const hermesRoot = process.env.HERMES_AGENT_ROOT || process.env.HERMES_DIR || "";
const catalog = hermesRoot ? join(hermesRoot, "plugin-catalog/langfuse.yaml") : "";
if (catalog && existsSync(catalog)) {
  const dockerfile = readFileSync(join(root, "deploy/Dockerfile"), "utf8");
  const pinned = dockerfile.match(/^ARG LANGFUSE_PLUGIN_REF=(\S+)$/m)?.[1];
  const named = readFileSync(catalog, "utf8").match(/^sha:\s*(\S+)$/m)?.[1];
  assert.ok(pinned, "deploy/Dockerfile names LANGFUSE_PLUGIN_REF");
  assert.equal(pinned, named, "LANGFUSE_PLUGIN_REF is the commit of plugin-catalog/langfuse.yaml of the Hermes pin");
} else {
  console.log("test-sync-vps-hermes-pin: Langfuse plugin pin check skipped (no Hermes checkout)");
}

console.log("test-sync-vps-hermes-pin: ok");
