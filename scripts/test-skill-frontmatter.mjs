#!/usr/bin/env node
/**
 * Each SKILL.md that boxes load must start with YAML frontmatter that parses.
 *
 * Hermes reads the frontmatter with a YAML parser. `skill_manage` refuses every patch of a skill
 * whose frontmatter does not parse, so a worker cannot add a lesson to that skill. A plain value
 * with ": " in it is the usual cause: put such a value in quotes.
 *
 * Usage: npm run test:skill-frontmatter
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKILL_ROOTS = ["integrations/hermes/skills", "arozos/subservice"];

function skillFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...skillFiles(full));
    else if (name === "SKILL.md") out.push(full);
  }
  return out;
}

const failures = [];
let checked = 0;
for (const rel of SKILL_ROOTS) {
  for (const file of skillFiles(path.join(root, rel))) {
    checked += 1;
    const text = readFileSync(file, "utf8");
    const match = text.match(/^---\n([\s\S]*?)\n---\n/);
    const name = path.relative(root, file);
    if (!match) {
      failures.push(`${name}: no frontmatter`);
      continue;
    }
    try {
      const data = parse(match[1], { uniqueKeys: true });
      if (!data || typeof data.name !== "string" || typeof data.description !== "string") {
        failures.push(`${name}: frontmatter needs a string name and a string description`);
      }
    } catch (err) {
      failures.push(`${name}: ${String(err.message).split("\n")[0]}`);
    }
  }
}

if (checked === 0) failures.push("no SKILL.md found");
if (failures.length) {
  console.error(`test-skill-frontmatter: ${failures.length} failed\n${failures.join("\n")}`);
  process.exit(1);
}
console.log(`test-skill-frontmatter: ok (${checked} skills)`);
