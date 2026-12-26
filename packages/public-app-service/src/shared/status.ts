/**
 * The status file of the public app service. The service writes it, and the Joshu API reads it for
 * the status tool, the restart tool, the desktop app Apps, and the health report (design.md, D9 and D10).
 */
import { readFileSync } from "node:fs";

export type AppExit = {
  at: string;
  code: number | null;
  /** Why the public app stopped: its start command ended, it was over its memory share, or the app sandbox could not be built. */
  reason: "exit" | "memory" | "sandbox";
};

export type AppStatus = {
  running: boolean;
  /** True when the public app gave an HTTP answer on its port at the last probe. */
  answering: boolean;
  /** True after 5 failed starts within 10 minutes. The service then starts the public app only after a restart request. */
  failing: boolean;
  /** The number of starts since the public app service started. */
  starts: number;
  /** The number of starts in the last 24 hours that came after a stop of the public app. */
  restartsLastDay: number;
  /** The restart request that the running process belongs to (`restartNonce` of the registry). */
  restartNonce: number;
  startedAt?: string;
  lastExit?: AppExit;
  memoryMb?: number;
  visitorsToday: number;
};

export type HostCheck = { ok: boolean; reason?: string; checkedAt: string };

export type ServiceStatus = {
  version: 1;
  updatedAt: string;
  pid: number;
  host: HostCheck;
  apps: Record<string, AppStatus>;
};

/** How old the status file can be before the Joshu API treats the public app service as not running. */
export const STATUS_STALE_MS = 60_000;

/** The status of the public app service, or null when the file is missing, broken, or old. */
export function readServiceStatus(file: string, now = Date.now()): ServiceStatus | null {
  try {
    const status = JSON.parse(readFileSync(file, "utf8")) as ServiceStatus;
    if (!status || status.version !== 1 || !status.host || typeof status.apps !== "object") return null;
    if (now - Date.parse(status.updatedAt) > STATUS_STALE_MS) return null;
    return status;
  } catch {
    return null;
  }
}
