/**
 * Sync bundled ArozOS app skills into $HERMES_HOME/skills/apps/<appId>/ so
 * skill_view can load agent.skill names declared on joshu.app.json manifests.
 */

import { cp, mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { resolveSubserviceRoots } from "./appRegistry.js";
import { registerAppSkill } from "./appSkillsRegistry.js";

export type AppSkillsSyncResult = {
  readonly hermesSkillsRoot: string;
  readonly copiedApps: readonly string[];
  readonly registeredSkills: readonly string[];
};

function hermesHomeDir(): string {
  return process.env.HERMES_HOME?.trim() || path.join(os.homedir(), ".hermes");
}

async function readManifestSkillName(manifestPath: string): Promise<string | undefined> {
  try {
    const raw = JSON.parse(await readFile(manifestPath, "utf8")) as {
      agent?: { skill?: unknown };
    };
    const skill = typeof raw.agent?.skill === "string" ? raw.agent.skill.trim() : "";
    return skill || undefined;
  } catch {
    return undefined;
  }
}

/** Copy the skills of every desktop app into Hermes and register the agent.skill names. */
export async function syncBundledAppSkillsToHermes(
  projectRoot: string,
): Promise<AppSkillsSyncResult> {
  const hermesSkillsRoot = path.join(hermesHomeDir(), "skills", "apps");
  const copiedApps = new Set<string>();
  const registeredSkills = new Set<string>();

  for (const subRoot of resolveSubserviceRoots(projectRoot)) {
    const appIds = await readdir(subRoot).catch(() => []);
    for (const appId of appIds) {
      if (copiedApps.has(appId)) continue;
      const appDir = path.join(subRoot, appId);
      const skillsDir = path.join(appDir, "skills");
      const skillEntries = await readdir(skillsDir).catch(() => []);
      if (!skillEntries.length) continue;

      const dest = path.join(hermesSkillsRoot, appId);
      await mkdir(dest, { recursive: true });
      await cp(skillsDir, dest, { recursive: true, force: true });
      copiedApps.add(appId);

      const fromManifest = await readManifestSkillName(path.join(appDir, "joshu.app.json"));
      if (fromManifest) registeredSkills.add(fromManifest);

      // Also register any nested skill folder names (frontmatter may differ).
      for (const skillEntry of skillEntries) {
        const skillFile = await stat(path.join(skillsDir, skillEntry, "SKILL.md")).catch(() => undefined);
        if (!skillFile?.isFile()) continue;
        registeredSkills.add(skillEntry);
        // Earlier versions made a second copy here. Hermes does not load a skill when two copies of it
        // differ, and they differ as soon as the companion edits one of them.
        await rm(path.join(hermesHomeDir(), "skills", "joshu", skillEntry), { recursive: true, force: true });
      }
    }
  }

  for (const skill of registeredSkills) await registerAppSkill(projectRoot, skill);

  return {
    hermesSkillsRoot,
    copiedApps: [...copiedApps].sort(),
    registeredSkills: [...registeredSkills].sort(),
  };
}
