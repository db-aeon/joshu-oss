/** The settings of the public app service, from the environment of the box. */
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { publicAppsRoot } from "./shared/paths.js";

export type ServiceConfig = {
  joshuStateDir: string;
  appsRoot: string;
  gatePort: number;
  /** The memory share of one public app in megabytes (design.md, D9). */
  memoryMb: number;
  sandboxScript: string;
  bridgeScript: string;
  /** The desktop hostname of the box. The outbound proxy refuses it. */
  desktopHostname: string;
  /** The apps domain of a box that the owner runs, or "". */
  appsDomain: string;
};

type Env = Record<string, string | undefined>;

function firstExisting(candidates: string[]): string {
  return candidates.find((c) => existsSync(c)) ?? (candidates[0] as string);
}

/** The app sandbox script and the bridge: in the image, or in the repository for a local run. */
function scriptPath(env: Env, variable: string, name: string): string {
  const explicit = env[variable]?.trim();
  if (explicit) return path.resolve(explicit);
  const here = path.dirname(fileURLToPath(import.meta.url));
  return firstExisting([path.join("/opt/joshu/.image/scripts", name), path.resolve(here, "../../../deploy/scripts", name)]);
}

function positive(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function loadConfig(env: Env = process.env, cwd = process.cwd()): ServiceConfig {
  const joshuStateDir = path.resolve(env.JOSHU_STATE_DIR?.trim() || path.join(cwd, ".joshu"));
  return {
    joshuStateDir,
    appsRoot: publicAppsRoot(env, joshuStateDir),
    gatePort: Math.floor(positive(env.JOSHU_PUBLIC_APP_GATE_PORT, 8799)),
    memoryMb: positive(env.JOSHU_PUBLIC_APP_MEMORY_MB, 512),
    sandboxScript: scriptPath(env, "JOSHU_PUBLIC_APP_SANDBOX_SCRIPT", "public-app-sandbox.sh"),
    bridgeScript: scriptPath(env, "JOSHU_PUBLIC_APP_BRIDGE_SCRIPT", "public-app-bridge.py"),
    desktopHostname: (env.CUSTOMER_DOMAIN ?? "").trim().toLowerCase(),
    appsDomain: (env.JOSHU_PUBLIC_APPS_DOMAIN ?? "").trim().toLowerCase().replace(/^\.+|\.+$/g, ""),
  };
}
