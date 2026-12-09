#!/usr/bin/env node
/**
 * Keep VPS deploy artifacts aligned with deploy/RELEASE.json hermesRef (the Hermes pin).
 * Source of truth: deploy/RELEASE.json (updated by npm run hermes:update).
 * The image workflows and unit-tests.yml read the Hermes pin with --print, so they follow
 * deploy/RELEASE.json without a copy.
 *
 * Usage:
 *   node scripts/sync-vps-hermes-pin.mjs          # update the Dockerfile ARGs and the example env files
 *   node scripts/sync-vps-hermes-pin.mjs --print  # print ref only (CI / shell)
 *   node scripts/sync-vps-hermes-pin.mjs --check  # exit 1 when a file names another Hermes commit
 *   --root <dir>                                   # run on another checkout (tests)
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const rootArg = process.argv.indexOf("--root");
const root =
  rootArg > -1 ? process.argv[rootArg + 1] : join(dirname(fileURLToPath(import.meta.url)), "..");
const releaseJson = join(root, "deploy/RELEASE.json");

/** Each file that names the Hermes pin, with the pattern of the line that holds it. */
const PIN_FILES = [
  { path: "deploy/Dockerfile", pattern: /^(ARG HERMES_AGENT_REF=)(\S+)$/gm },
  { path: "deploy/.env.vps.example", pattern: /^(HERMES_AGENT_REF=)(\S+)$/gm },
  // Only in this repository: the OSS export copies it to deploy/.env.vps.example of joshu-oss.
  { path: "deploy/.env.vps.example.oss", pattern: /^(HERMES_AGENT_REF=)(\S+)$/gm, optional: true },
];

export function readHermesAgentRefFromReleaseJson() {
  const release = JSON.parse(readFileSync(releaseJson, "utf8"));
  const ref = release.hermesRef?.trim();
  if (!ref) {
    throw new Error(`Missing hermesRef in ${releaseJson}`);
  }
  return ref;
}

/** The Hermes commits that each pin file names, when one differs from ref. */
function findMismatches(ref) {
  const mismatches = [];
  for (const file of PIN_FILES) {
    if (file.optional && !existsSync(join(root, file.path))) continue;
    const text = readFileSync(join(root, file.path), "utf8");
    const found = [...text.matchAll(file.pattern)].map((match) => match[2]);
    if (found.length === 0) {
      mismatches.push(`${file.path}: no Hermes pin line`);
    }
    for (const value of found) {
      if (value !== ref) mismatches.push(`${file.path}: ${value}`);
    }
  }
  return mismatches;
}

function syncDeployFiles(ref) {
  const changed = [];
  for (const file of PIN_FILES) {
    const full = join(root, file.path);
    if (file.optional && !existsSync(full)) continue;
    const text = readFileSync(full, "utf8");
    const updated = text.replace(file.pattern, `$1${ref}`);
    if (updated !== text) {
      writeFileSync(full, updated);
      changed.push(file.path);
    }
  }
  return changed;
}

try {
  const ref = readHermesAgentRefFromReleaseJson();
  if (process.argv.includes("--print")) {
    process.stdout.write(`${ref}\n`);
  } else if (process.argv.includes("--check")) {
    const mismatches = findMismatches(ref);
    if (mismatches.length > 0) {
      console.error(`[sync-vps-hermes-pin] deploy/RELEASE.json names ${ref}, but:`);
      for (const line of mismatches) console.error(`  ${line}`);
      process.exit(1);
    }
    console.log(`[sync-vps-hermes-pin] every file names ${ref}`);
  } else {
    const changed = syncDeployFiles(ref);
    console.log(`[sync-vps-hermes-pin] ${ref}`);
    if (changed.length > 0) {
      for (const path of changed) console.log(`[sync-vps-hermes-pin] updated ${path}`);
    } else {
      console.log(`[sync-vps-hermes-pin] deploy files already in sync`);
    }
  }
} catch (err) {
  console.error(`[sync-vps-hermes-pin] ${(err instanceof Error ? err.message : String(err))}`);
  process.exit(1);
}
