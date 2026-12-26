#!/usr/bin/env npx tsx
/**
 * Unit tests: the copy of the app skills to Hermes, with the folders of a box and of a checkout.
 *
 * Usage: npm run test:app-skills-sync
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { syncBundledAppSkillsToHermes } from "../src/appSkillsSync.js";

const repo = path.resolve(import.meta.dirname, "..");

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "app-skills-"));
  const at = (...parts) => path.join(dir, ...parts);
  const app = (root, id, skill, text) => {
    fs.mkdirSync(at(root, "subservice", id, "skills", skill), { recursive: true });
    fs.writeFileSync(at(root, "subservice", id, "joshu.app.json"), JSON.stringify({ id, agent: { skill } }));
    fs.writeFileSync(at(root, "subservice", id, "skills", skill, "SKILL.md"), text);
  };
  const skill = (...parts) => fs.readFileSync(at("hermes", "skills", ...parts, "SKILL.md"), "utf8");
  process.env.HERMES_HOME = at("hermes");
  process.env.AROZ_TEMPLATE = at("template");
  process.env.AROZ_DATA = at("data");
  process.env.JOSHU_AROZ_USER = "owner";
  return { at, app, skill };
}

// A box: the project has no apps. The image has them, and the data root has an older copy of them.
{
  const { at, app, skill } = setup();
  fs.mkdirSync(at("project", "arozos", "desktop-icons"), { recursive: true });
  app("template", "office-app", "office-gui", "new");
  app("data", "office-app", "office-gui", "old");
  app("data", "owner-app", "owner-app-gui", "installed by the owner");
  fs.mkdirSync(at("template", "subservice", "no-skills"), { recursive: true });
  // The second copy of an earlier version, and a skill that the companion made.
  for (const name of ["office-gui", "box-made"]) {
    fs.mkdirSync(at("hermes", "skills", "joshu", name), { recursive: true });
    fs.writeFileSync(at("hermes", "skills", "joshu", name, "SKILL.md"), name);
  }

  const result = await syncBundledAppSkillsToHermes(at("project"));
  assert.deepEqual(result.copiedApps, ["office-app", "owner-app"]);
  assert.equal(skill("apps", "office-app", "office-gui"), "new", "the image wins over the copy in the data root");
  assert.equal(skill("apps", "owner-app", "owner-app-gui"), "installed by the owner");
  assert.ok(!fs.existsSync(at("hermes", "skills", "joshu", "office-gui")), "one copy of each app skill");
  assert.equal(skill("joshu", "box-made"), "box-made", "a skill of the companion stays");
  const registry = JSON.parse(fs.readFileSync(at("data/files/users/owner/.joshu/app-skills.json"), "utf8"));
  assert.deepEqual(registry.skills, ["office-gui", "owner-app-gui"]);
  console.log("ok box folders");
}

// No apps at all: an empty result, which the Joshu API logs as a warning.
{
  const { at } = setup();
  assert.deepEqual((await syncBundledAppSkillsToHermes(at("project"))).copiedApps, []);
  console.log("ok no apps");
}

// The repository: each skill that a manifest names is there, with the same name in its frontmatter.
{
  const { at, skill } = setup();
  const { registeredSkills } = await syncBundledAppSkillsToHermes(repo);
  const apps = path.join(repo, "arozos", "subservice");
  for (const id of fs.readdirSync(apps)) {
    const file = path.join(apps, id, "joshu.app.json");
    const name = fs.existsSync(file) && JSON.parse(fs.readFileSync(file, "utf8")).agent?.skill;
    if (!name) continue;
    assert.ok(registeredSkills.includes(name), `${id}: ${name}`);
    assert.match(skill("apps", id, name), new RegExp(`^name: ${name}$`, "m"));
  }
  assert.ok(!fs.existsSync(at("hermes", "skills", "joshu")));
  console.log("ok app skills of the repository");
}
