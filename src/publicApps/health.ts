/**
 * The entry `public_apps` of health component `capabilities` (change public-apps, design.md, D10;
 * spec public-app-isolation, "The box does not run a public app without the app sandbox").
 *
 * The public app service tests at its start whether the host allows an app sandbox, and writes the
 * result to its status file. This check reads the status file, so a health request never waits.
 */
import { readFileSync } from "node:fs";

import { normalizeRegistry, readServiceStatus, registryFile, statusFile, type ServiceStatus } from "@joshu/public-app-service";

import type { FeatureCheckResult } from "../featureChecks.js";
import { joshuStateDir } from "../joshuStateDir.js";

function appCount(stateDir: string): number {
  try {
    return normalizeRegistry(JSON.parse(readFileSync(registryFile(stateDir), "utf8"))).apps.length;
  } catch {
    return 0;
  }
}

export function publicAppsCapability(status: ServiceStatus | null, apps: number): FeatureCheckResult {
  if (!status) {
    // A box with a public app needs the service. A box with none, for example a local install, is not broken.
    if (apps > 0) return { ok: false, reason: "public apps are not available: the public app service does not run" };
    return { ok: true, note: "the public app service does not run, and the box has no public app" };
  }
  if (!status.host.ok) return { ok: false, reason: `public apps are not available: ${status.host.reason ?? "the host test failed"}` };
  const failing = Object.entries(status.apps)
    .filter(([, app]) => app.failing)
    .map(([name]) => name);
  return failing.length ? { ok: true, note: `failing public apps: ${failing.join(", ")}` } : { ok: true };
}

export function publicAppsHealth(projectRoot = process.cwd()): FeatureCheckResult {
  const stateDir = joshuStateDir(projectRoot);
  return publicAppsCapability(readServiceStatus(statusFile(stateDir)), appCount(stateDir));
}
