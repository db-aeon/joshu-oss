/**
 * Read JOSHU_* values from the VPS provision file (/etc/joshu/instance.env).
 * Instance-agent updates this file at runtime; the Node process env from boot stays stale.
 */
import fs from "node:fs";

const DEFAULT_INSTANCE_ENV_PATH = "/etc/joshu/instance.env";

let cached: { path: string; mtimeMs: number; vars: Record<string, string> } | null = null;

function instanceEnvPath(): string | null {
  const configured = process.env.JOSHU_COMPOSE_ENV_FILE?.trim();
  const path = configured || DEFAULT_INSTANCE_ENV_PATH;
  return fs.existsSync(path) ? path : null;
}

/**
 * The value of one KEY=VALUE line, as `source` in bash reads it. scripts/patch-instance-env.mjs
 * writes a value in double quotes with `\` and `"` escaped, so a double-quoted value loses the
 * backslash before `\`, `"`, `$`, and a backquote. A single-quoted value has no escapes.
 */
export function parseInstanceEnvValue(raw: string): string {
  const value = raw.trim();
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1);
  }
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\([\\"$`])/g, "$1");
  }
  return value;
}

/** Parse KEY=VALUE lines (no export, no quotes required). */
export function readProvisionInstanceEnv(): Record<string, string> {
  const path = instanceEnvPath();
  if (!path) return {};

  try {
    const stat = fs.statSync(path);
    if (cached && cached.path === path && cached.mtimeMs === stat.mtimeMs) {
      return cached.vars;
    }

    const vars: Record<string, string> = {};
    const text = fs.readFileSync(path, "utf8");
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      vars[key] = parseInstanceEnvValue(trimmed.slice(eq + 1));
    }

    cached = { path, mtimeMs: stat.mtimeMs, vars };
    return vars;
  } catch {
    return {};
  }
}

/** Trimmed value from provision file, then process.env. */
export function provisionEnvTrim(name: string): string | undefined {
  const fromFile = readProvisionInstanceEnv()[name]?.trim();
  if (fromFile) return fromFile;
  const fromProcess = process.env[name]?.trim();
  return fromProcess || undefined;
}

/**
 * Copy provision file entries into process.env so shell MCP start scripts
 * (start-fal-mcp-relay.sh, etc.) see fleet relay URLs and agent tokens.
 * Provision file wins over existing process.env (matches provisionEnvTrim).
 */
export function hydrateProcessEnvFromProvisionFile(): void {
  const path = instanceEnvPath();
  if (!path) return;
  for (const [key, value] of Object.entries(readProvisionInstanceEnv())) {
    if (value) process.env[key] = value;
  }
}
