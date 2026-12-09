import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { loadProductLockedSkills } from "./hermesSkillsConfig.js";

const execFileAsync = promisify(execFile);

/**
 * Locked factory skills (change technical-writing-box-skill, spec portable-skills).
 *
 * `integrations/hermes/skills-enabled.yaml` names the skills in list `locked`. For each one that
 * is not locked yet, Joshu runs `hermes curator lock <name>`. Hermes keeps the lock in
 * `$HERMES_HOME/skills/.usage.json` (key: the folder name of the skill), and while a skill is
 * locked, `skill_manage`, `write_file`, `patch`, and `terminal` of the companion and of the
 * Hermes learning step refuse to change it. The skills seed is a script, not the companion, so
 * it still copies a factory update into the box skill. Joshu only adds locks: a name that leaves
 * the list stays locked until someone runs `hermes curator unlock <name>`.
 */

export type LockRunner = (name: string) => Promise<void>;

/** Names whose record in `.usage.json` has `locked: true`. A missing or bad file locks nothing. */
export async function readLockedSkillKeys(hermesHome: string): Promise<Set<string>> {
  try {
    const raw = await readFile(path.join(hermesHome, "skills", ".usage.json"), "utf8");
    const data = JSON.parse(raw) as Record<string, { locked?: unknown }> | null;
    if (!data || typeof data !== "object") return new Set();
    return new Set(Object.entries(data).filter(([, rec]) => rec && rec.locked === true).map(([key]) => key));
  } catch {
    return new Set();
  }
}

/** Lock each listed skill that Hermes does not show as locked. Best-effort; returns the names it locked. */
export async function syncLockedHermesSkills(opts: {
  hermesHome: string;
  names: string[];
  runLock: LockRunner;
  log?: (message: string) => void;
}): Promise<string[]> {
  const log = opts.log ?? ((m: string) => console.log(m));
  const already = await readLockedSkillKeys(opts.hermesHome);
  const locked: string[] = [];
  for (const name of opts.names) {
    if (already.has(name)) continue;
    try {
      await opts.runLock(name);
      locked.push(name);
      log(`[hermes-skill-locks] locked ${name}`);
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string; message?: string };
      log(`[hermes-skill-locks] could not lock ${name}: ${(e.stdout || e.stderr || e.message || "").trim()}`);
    }
  }
  return locked;
}

/** Warm-up entry point: lock the skills of the `locked` list with the Hermes binary. */
export async function lockProductHermesSkills(binary: string, hermesHome: string): Promise<string[]> {
  const names = await loadProductLockedSkills();
  if (names.length === 0) return [];
  return syncLockedHermesSkills({
    hermesHome,
    names,
    runLock: async (name) => {
      await execFileAsync(binary, ["curator", "lock", name], {
        env: { ...process.env, HERMES_HOME: hermesHome },
        timeout: 60_000,
      });
    },
  });
}
