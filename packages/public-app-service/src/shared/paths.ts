/**
 * The files and folders of the public apps of a box (change public-apps, design.md, D1 and D6).
 *
 * - `<joshu state>/public-apps/` holds what the box keeps about the public apps: the public app
 *   registry, the status that the public app service writes, the visitor counts, the key of the
 *   gate cookies, and the output of each public app. Only root reads it.
 * - `<data root>/public-apps/<name>/` is the folder of one public app, with the parts `app`, `data`,
 *   `run`, and the file `secrets.env`. It is outside the Owner Desktop.
 */
import path from "node:path";

type Env = Record<string, string | undefined>;

export function publicAppsStateDir(joshuStateDir: string): string {
  return path.join(joshuStateDir, "public-apps");
}

export function registryFile(joshuStateDir: string): string {
  return path.join(publicAppsStateDir(joshuStateDir), "apps.json");
}

export function statusFile(joshuStateDir: string): string {
  return path.join(publicAppsStateDir(joshuStateDir), "status.json");
}

export function visitorsFile(joshuStateDir: string): string {
  return path.join(publicAppsStateDir(joshuStateDir), "visitors.json");
}

export function gateKeyFile(joshuStateDir: string): string {
  return path.join(publicAppsStateDir(joshuStateDir), "gate-key");
}

export function outputLogFile(joshuStateDir: string, name: string): string {
  return path.join(publicAppsStateDir(joshuStateDir), "output", `${name}.log`);
}

/** The folder that holds the folder of each public app. */
export function publicAppsRoot(env: Env, joshuStateDir: string): string {
  const explicit = env.JOSHU_PUBLIC_APPS_ROOT?.trim();
  if (explicit) return path.resolve(explicit);
  const dataRoot = env.JOSHU_DATA_ROOT?.trim();
  return dataRoot ? path.join(path.resolve(dataRoot), "public-apps") : path.join(publicAppsStateDir(joshuStateDir), "apps");
}

/** Where the folder of a deleted public app stays for 7 days. */
export function deletedAppsRoot(appsRoot: string): string {
  return `${appsRoot}-deleted`;
}

export type AppPaths = { dir: string; code: string; data: string; run: string; secrets: string; manifest: string; inSock: string; outSock: string };

export function appPaths(appsRoot: string, name: string): AppPaths {
  const dir = path.join(appsRoot, name);
  const run = path.join(dir, "run");
  return {
    dir,
    code: path.join(dir, "app"),
    data: path.join(dir, "data"),
    run,
    secrets: path.join(dir, "secrets.env"),
    manifest: path.join(dir, "app", "joshu-app.json"),
    inSock: path.join(run, "in.sock"),
    outSock: path.join(run, "out.sock"),
  };
}

/** The paths that a public app sees inside its app sandbox (deploy/scripts/public-app-sandbox.sh). */
export const SANDBOX_VIEW = {
  code: "/srv/app",
  data: "/srv/data",
  port: 8080,
  proxyPort: 3128,
} as const;
