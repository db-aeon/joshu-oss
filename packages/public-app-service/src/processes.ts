/**
 * The processes of one Linux user, read from /proc. Each public app has a Linux user of its own, so
 * the processes of the user are the processes of the app sandbox (design.md, D9). The box has no
 * control groups, so this is how the public app service measures the memory of a public app and how
 * it stops each process of a public app.
 */
import { readdirSync, readFileSync } from "node:fs";

export type UserProcess = { pid: number; rssKb: number };

function field(status: string, name: string): string {
  const match = new RegExp(`^${name}:\\s*(.*)$`, "m").exec(status);
  return match?.[1] ?? "";
}

/** The processes whose real user number is `uid`. An empty list on a system without /proc. */
export function processesOfUser(uid: number, procRoot = "/proc"): UserProcess[] {
  let entries: string[];
  try {
    entries = readdirSync(procRoot);
  } catch {
    return [];
  }
  const found: UserProcess[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    let status: string;
    try {
      status = readFileSync(`${procRoot}/${entry}/status`, "utf8");
    } catch {
      continue; // The process ended between the two reads.
    }
    const realUid = Number(field(status, "Uid").split(/\s+/)[0]);
    if (realUid !== uid) continue;
    found.push({ pid: Number(entry), rssKb: Number.parseInt(field(status, "VmRSS"), 10) || 0 });
  }
  return found;
}

export function memoryMbOfUser(uid: number, procRoot = "/proc"): number {
  return Math.round(processesOfUser(uid, procRoot).reduce((sum, p) => sum + p.rssKb, 0) / 1024);
}

/** Send `signal` to each process of the user. Returns the number of processes that got it. */
export function signalUser(uid: number, signal: NodeJS.Signals, procRoot = "/proc"): number {
  let sent = 0;
  for (const { pid } of processesOfUser(uid, procRoot)) {
    try {
      process.kill(pid, signal);
      sent += 1;
    } catch {
      // The process ended already.
    }
  }
  return sent;
}
