/**
 * The host test of the public app service (change public-apps, design.md, D10; spec
 * public-app-isolation, "The box does not run a public app without the app sandbox").
 *
 * At start, the service runs the app sandbox script with `--self-test`. The script builds one whole
 * app sandbox for a test user and checks it from the inside. When the test fails, the service starts
 * no public app, and the health report of the box names the reason.
 */
import { execFile } from "node:child_process";

import type { ServiceConfig } from "./config.js";
import type { HostCheck } from "./shared/status.js";

export function runHostTest(config: Pick<ServiceConfig, "sandboxScript" | "bridgeScript">, timeoutMs = 60_000): Promise<HostCheck> {
  const checkedAt = new Date().toISOString();
  if (process.platform !== "linux") return Promise.resolve({ ok: false, reason: "The app sandbox needs Linux.", checkedAt });
  if (typeof process.getuid !== "function" || process.getuid() !== 0) {
    return Promise.resolve({ ok: false, reason: "The public app service does not run as root, so it cannot build an app sandbox.", checkedAt });
  }
  return new Promise((resolve) => {
    execFile("sh", [config.sandboxScript, "--self-test", "--bridge", config.bridgeScript], { timeout: timeoutMs, env: { PATH: process.env.PATH ?? "/usr/sbin:/usr/bin:/sbin:/bin" } }, (error, stdout, stderr) => {
      if (!error) {
        resolve({ ok: true, checkedAt });
        return;
      }
      const lines = `${stderr}\n${stdout}`.split("\n").map((l) => l.trim()).filter(Boolean);
      const detail = lines[lines.length - 1] ?? error.message;
      resolve({ ok: false, reason: `The host cannot build an app sandbox: ${detail.slice(0, 300)}`, checkedAt });
    });
  });
}
