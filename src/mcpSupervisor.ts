/**
 * Supervise Joshu MCP HTTP servers (gbrain, connectors, composio guard, metered MCP relays).
 * Starts a server again when it stopped or stays without a good answer, and tells the
 * Hermes gateway when a new server process is ready.
 */

import { execFile as execFileCb } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import {
  listJoshuMcpDependencies,
  meteredMcpRelayLabel,
  readMcpHttpHealth,
  type McpDependencyProbe,
  type McpHealth,
} from "./mcpDependencyHealth.js";
import { METERED_PROVIDER_DEFINITIONS } from "./meteredProviders/config.js";
import { readProvisionInstanceEnv } from "./provisionInstanceEnv.js";
import { resolveScriptPath } from "./scriptsRoot.js";

const execFile = promisify(execFileCb);

/** Start script and its arguments for each MCP dependency label. */
const START_SCRIPTS: Record<string, [script: string, ...args: string[]]> = {
  "gbrain MCP": ["start-gbrain-mcp-http.sh"],
  "connectors MCP": ["start-joshu-connectors-mcp.sh"],
  "composio MCP guard": ["start-composio-mcp-guard.sh"],
  ...Object.fromEntries(
    METERED_PROVIDER_DEFINITIONS.map((def) => [
      meteredMcpRelayLabel(def),
      ["start-metered-mcp-relay.sh", def.id, String(def.localMcpPort)] as [string, ...string[]],
    ]),
  ),
};

/** Boot scripts come from the scripts root of the image (see src/scriptsRoot.ts). */
function resolveStartScript(projectRoot: string, script: string): string {
  return resolveScriptPath(path.join(projectRoot, "scripts"), script);
}

/** Failed probes in a row before a server that still listens counts as down. One slow answer is normal on a busy box. */
const FAILED_PROBES_BEFORE_RESTART = 3;
/** Longer than the 3 s that the connectors MCP waits for the Joshu API, so the supervisor sees its answer. */
const PROBE_TIMEOUT_MS = 5_000;

export type McpSupervisorOptions = {
  projectRoot: string;
  intervalMs?: number;
  minRestartIntervalMs?: number;
  /** A server process other than the one of the last good probe is ready. */
  onServiceRestarted?: (label: string) => void;
  /** Test seams. */
  dependencies?: () => McpDependencyProbe[];
  probe?: (healthUrl: string) => Promise<McpHealth>;
  startService?: (label: string) => Promise<void>;
};

export function isJoshuMcpSupervisorEnabled(): boolean {
  const raw = process.env.JOSHU_MCP_SUPERVISOR?.trim().toLowerCase();
  if (raw === "false" || raw === "0" || raw === "no") return false;
  return true;
}

async function runStartScript(projectRoot: string, label: string): Promise<void> {
  const start = START_SCRIPTS[label];
  if (!start) return;
  const [script, ...scriptArgs] = start;
  await execFile("bash", [resolveStartScript(projectRoot, script), ...scriptArgs], {
    cwd: projectRoot,
    timeout: 120_000,
    env: { ...process.env, ...readProvisionInstanceEnv(), APP_DIR: projectRoot },
  });
}

type Watched = { failedProbes: number; lastStartAt: number; pid?: number; busy: boolean };

/** One probe round over every MCP server. Servers do not wait for each other. */
export function createMcpSupervisorTick(opts: McpSupervisorOptions): () => Promise<void> {
  const minRestartMs = opts.minRestartIntervalMs ?? 60_000;
  const dependencies = opts.dependencies ?? listJoshuMcpDependencies;
  const probe = opts.probe ?? ((url: string) => readMcpHttpHealth(url, PROBE_TIMEOUT_MS));
  const startService = opts.startService ?? ((label: string) => runStartScript(opts.projectRoot, label));
  const watched = new Map<string, Watched>();

  const check = async (dep: McpDependencyProbe): Promise<void> => {
    const entry = watched.get(dep.label) ?? { failedProbes: 0, lastStartAt: 0, busy: false };
    watched.set(dep.label, entry);
    if (entry.busy) return;
    entry.busy = true;
    try {
      const health = await probe(dep.healthUrl);
      if (health.state === "ready" || health.state === "waiting") {
        entry.failedProbes = 0;
        if (health.state === "waiting" || health.pid === undefined) return;
        const previous = entry.pid;
        entry.pid = health.pid;
        if (previous !== undefined && previous !== health.pid) {
          console.log(`[mcp-supervisor] ${dep.label} runs as a new process (pid ${previous} -> ${health.pid})`);
          opts.onServiceRestarted?.(dep.label);
        }
        return;
      }

      entry.failedProbes += 1;
      if (health.state === "failing" && entry.failedProbes < FAILED_PROBES_BEFORE_RESTART) return;
      const now = Date.now();
      if (now - entry.lastStartAt < minRestartMs) return;
      entry.lastStartAt = now;
      const reason = health.state === "stopped" ? "stopped" : `failed ${entry.failedProbes} health probes in a row`;
      console.warn(`[mcp-supervisor] ${dep.label} ${reason}; running its start script (${dep.healthUrl})`);
      await startService(dep.label).catch((err: Error) => {
        console.warn(`[mcp-supervisor] ${dep.label} start failed: ${err.message}`);
      });
    } finally {
      entry.busy = false;
    }
  };

  return async () => {
    await Promise.all(dependencies().filter((dep) => dep.required).map(check));
  };
}

/** Start periodic MCP health probes + start scripts. Returns stop function. */
export function startJoshuMcpSupervisor(opts: McpSupervisorOptions): () => void {
  const intervalMs = opts.intervalMs ?? 30_000;
  const tick = createMcpSupervisorTick(opts);
  console.log(`[mcp-supervisor] watching MCP HTTP dependencies every ${intervalMs / 1000}s`);
  void tick();
  const timer = setInterval(() => void tick(), intervalMs);
  return () => clearInterval(timer);
}
