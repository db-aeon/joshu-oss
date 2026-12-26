/**
 * Health probes for Joshu-supervised MCP HTTP servers (gbrain, connectors, composio guard,
 * the metered MCP relay of each metered provider).
 * Hermes registers MCP tools once at gateway boot — these must be up first.
 */

import {
  METERED_PROVIDER_DEFINITIONS,
  meteredProviderRelayConfigured,
  resolveMeteredProviderLocalBaseUrl,
  type MeteredProviderDefinition,
} from "./meteredProviders/config.js";

function envTrim(name: string, fallback = ""): string {
  return process.env[name]?.trim() || fallback;
}

function healthUrlFromBase(baseEnv: string, defaultBase: string): string {
  const base = envTrim(baseEnv, defaultBase).replace(/\/+$/, "");
  return `${base}/health`;
}

export function resolveGbrainMcpHealthUrl(): string {
  return healthUrlFromBase("GBRAIN_MCP_HTTP_URL", "http://127.0.0.1:8794");
}

export function resolveConnectorsMcpHealthUrl(): string {
  return healthUrlFromBase("JOSHU_CONNECTORS_MCP_HTTP_URL", "http://127.0.0.1:8795");
}

export function resolveComposioMcpGuardHealthUrl(): string {
  const base = envTrim("JOSHU_COMPOSIO_MCP_GUARD_URL", "http://127.0.0.1:8796").replace(/\/+$/, "");
  return `${base}/health`;
}

/** Label of the metered MCP relay of one provider, for example "fal MCP relay". */
export function meteredMcpRelayLabel(def: MeteredProviderDefinition): string {
  return `${def.id} MCP relay`;
}

/** The Composio MCP guard sits in front of Composio, so it has work only when the box has a Composio key. */
export function isComposioMcpGuardRequired(): boolean {
  return Boolean(envTrim("COMPOSIO_API_KEY"));
}

export function isConnectorsMcpRequiredForHealth(): boolean {
  return envTrim("JOSHU_CONNECTORS_MCP_OPTIONAL") !== "true";
}

type McpHealthBody = {
  ok?: boolean;
  ready?: boolean;
  joshu?: { ok?: boolean };
  pid?: number;
};

/**
 * What one health probe of a local MCP server tells:
 * - `ready`: the server answers and can serve tools.
 * - `waiting`: the server runs, but the Joshu API did not answer the server in time.
 * - `stopped`: nothing listens on the port.
 * - `failing`: no answer in time, or the server says that it is not ok. A slow box looks the same.
 */
export type McpHealthState = "ready" | "waiting" | "stopped" | "failing";
export type McpHealth = { state: McpHealthState; pid?: number };

export async function readMcpHttpHealth(healthUrl: string, timeoutMs = 2_000): Promise<McpHealth> {
  try {
    const res = await fetch(healthUrl, { signal: AbortSignal.timeout(timeoutMs) });
    const json = (await res.json()) as McpHealthBody;
    const pid = typeof json.pid === "number" ? { pid: json.pid } : {};
    // The connectors MCP answers 503 while the Joshu API is slow or down; the connectors MCP itself runs.
    if (json.joshu?.ok === false) return { state: "waiting", ...pid };
    if (!res.ok || json.ok === false || json.ready === false) return { state: "failing", ...pid };
    return { state: "ready", ...pid };
  } catch (err) {
    const code = (err as { cause?: { code?: string } }).cause?.code;
    return { state: code === "ECONNREFUSED" ? "stopped" : "failing" };
  }
}

/** True when the MCP HTTP server is ready to serve tools (not just process-alive). */
export async function probeMcpHttpHealth(healthUrl: string, timeoutMs = 2_000): Promise<boolean> {
  return (await readMcpHttpHealth(healthUrl, timeoutMs)).state === "ready";
}

export async function waitForMcpHttpHealth(
  healthUrl: string,
  opts: { attempts?: number; intervalMs?: number; label?: string } = {},
): Promise<boolean> {
  const attempts = opts.attempts ?? 60;
  const intervalMs = opts.intervalMs ?? 1_000;
  const label = opts.label ?? healthUrl;

  for (let n = 0; n < attempts; n++) {
    if (await probeMcpHttpHealth(healthUrl)) {
      if (n > 0) {
        console.log(`[mcp-health] ${label} healthy after ${n + 1} attempt(s)`);
      }
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  console.warn(`[mcp-health] ${label} not healthy after ${attempts} attempt(s)`);
  return false;
}

export type McpDependencyProbe = { label: string; healthUrl: string; required: boolean };

export function listJoshuMcpDependencies(): McpDependencyProbe[] {
  const deps: McpDependencyProbe[] = [
    { label: "gbrain MCP", healthUrl: resolveGbrainMcpHealthUrl(), required: true },
    { label: "connectors MCP", healthUrl: resolveConnectorsMcpHealthUrl(), required: true },
  ];
  if (isComposioMcpGuardRequired()) {
    deps.push({
      label: "composio MCP guard",
      healthUrl: resolveComposioMcpGuardHealthUrl(),
      required: true,
    });
  }
  for (const def of METERED_PROVIDER_DEFINITIONS) {
    if (!meteredProviderRelayConfigured(def)) continue;
    deps.push({
      label: meteredMcpRelayLabel(def),
      healthUrl: `${resolveMeteredProviderLocalBaseUrl(def)}/health`,
      required: true,
    });
  }
  return deps;
}

/** Block until required MCP HTTP servers respond healthy (or timeout). */
export async function waitForJoshuMcpDependencies(
  opts: { attempts?: number; intervalMs?: number } = {},
): Promise<{ allReady: boolean }> {
  const attempts = opts.attempts ?? 60;
  const intervalMs = opts.intervalMs ?? 1_000;
  let allReady = true;
  for (const dep of listJoshuMcpDependencies()) {
    const ok = await waitForMcpHttpHealth(dep.healthUrl, {
      attempts: dep.required ? attempts : Math.min(attempts, 15),
      intervalMs,
      label: dep.label,
    });
    if (!ok && dep.required) allReady = false;
  }
  return { allReady };
}
