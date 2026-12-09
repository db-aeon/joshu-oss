#!/usr/bin/env node
/**
 * Tests: locked factory skills (change technical-writing-box-skill, spec portable-skills,
 * requirement "Skill technical-writing is locked on each box").
 *
 * Runs without Hermes: a fake lock runner stands in for `hermes curator lock`.
 * Usage: npm run test:hermes-skill-locks
 */
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { loadProductLockedSkills } = await import("../src/hermesSkillsConfig.ts");
const { readLockedSkillKeys, syncLockedHermesSkills } = await import("../src/hermesSkillLocks.ts");

// The product file locks technical-writing, and each locked skill is also enabled.
const productFile = path.join(root, "integrations/hermes/skills-enabled.yaml");
const locked = await loadProductLockedSkills(productFile);
assert.deepEqual(locked, ["joshu-browser-handoff", "technical-writing"]);
const { default: YAML } = await import("yaml");
const { readFile } = await import("node:fs/promises");
const doc = YAML.parse(await readFile(productFile, "utf8"));
for (const name of locked) assert.ok(doc.enabled.includes(name), `${name} is enabled`);
assert.ok(!locked.includes("diagram-design"), "diagram-design stays open for its style guide answer");

const home = await mkdtemp(path.join(tmpdir(), "joshu-skill-locks-"));
try {
  // A file without list `locked` locks nothing; a missing file too.
  const plain = path.join(home, "plain.yaml");
  await writeFile(plain, "enabled:\n  - a\n");
  assert.deepEqual(await loadProductLockedSkills(plain), []);
  assert.deepEqual(await loadProductLockedSkills(path.join(home, "missing.yaml")), []);

  // No .usage.json yet: each name gets locked.
  const calls = [];
  const runLock = async (name) => { calls.push(name); };
  const quiet = () => {};
  assert.deepEqual(
    await syncLockedHermesSkills({ hermesHome: home, names: ["technical-writing", "x"], runLock, log: quiet }),
    ["technical-writing", "x"],
  );

  // Already locked in .usage.json: no second call. A record with locked false is locked again.
  await mkdir(path.join(home, "skills"), { recursive: true });
  await writeFile(path.join(home, "skills", ".usage.json"),
    JSON.stringify({ "technical-writing": { locked: true, pinned: false }, x: { locked: false } }));
  assert.deepEqual([...(await readLockedSkillKeys(home))], ["technical-writing"]);
  calls.length = 0;
  assert.deepEqual(
    await syncLockedHermesSkills({ hermesHome: home, names: ["technical-writing", "x"], runLock, log: quiet }),
    ["x"],
  );
  assert.deepEqual(calls, ["x"]);

  // A failed lock is logged and does not stop the other names.
  const logs = [];
  const failing = async (name) => { if (name === "bad") throw Object.assign(new Error("exit 1"), { stdout: "curator: no skill named 'bad'" }); };
  assert.deepEqual(
    await syncLockedHermesSkills({ hermesHome: home, names: ["bad", "y"], runLock: failing, log: (m) => logs.push(m) }),
    ["y"],
  );
  assert.ok(logs.some((m) => m.includes("could not lock bad") && m.includes("no skill named")));

  // A damaged .usage.json reads as nothing locked, so Joshu asks Hermes again (Hermes decides).
  await writeFile(path.join(home, "skills", ".usage.json"), "{not json");
  assert.equal((await readLockedSkillKeys(home)).size, 0);
} finally {
  await rm(home, { recursive: true, force: true });
}

console.log("test-hermes-skill-locks: ok");
