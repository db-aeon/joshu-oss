/**
 * Hermes toolset ordering — prefer local mail recall (gbrain, connectors) before Composio.
 * Composio stays enabled when OAuth is connected; skills guide the model's first hop.
 *
 * Hard MCP write blocks (Gmail send, deletes, Nylas calendar writes): see `mcpToolPolicy.ts`.
 */

export {
  loadMcpToolPolicy,
  isMcpToolPolicyEnabled,
  isComposioToolBlocked,
  isConnectorsToolBlocked,
  composioToolBlockReason,
  connectorsToolBlockReason,
  filterComposioTools,
  filterConnectorsTools,
} from "./mcpToolPolicy.js";

/**
 * The toolset of the connectors MCP server. Hermes names the toolset of an MCP server
 * `mcp-<server>`, and the server is `joshu_connectors` in `mcp_servers`, so the toolset has an
 * underscore. A cron job that names `mcp-joshu-connectors` in `enabled_toolsets` gets no
 * connectors tools.
 */
export const JOSHU_CONNECTORS_TOOLSET = "mcp-joshu_connectors";

/** The old name of the connectors toolset, which matches no toolset in Hermes. */
export const LEGACY_JOSHU_CONNECTORS_TOOLSET = "mcp-joshu-connectors";

/** Replace the old name of the connectors toolset with the name that Hermes uses, without duplicates. */
export function withCurrentToolsetNames(toolsets: string[]): string[] {
  const out: string[] = [];
  for (const name of toolsets) {
    const current = name === LEGACY_JOSHU_CONNECTORS_TOOLSET ? JOSHU_CONNECTORS_TOOLSET : name;
    if (!out.includes(current)) out.push(current);
  }
  return out;
}

/** Toolsets listed earlier are preferred in Hermes config (model still sees all enabled toolsets). */
export const JOSHU_HERMES_TOOLSET_ORDER = [
  "mcp-gbrain",
  JOSHU_CONNECTORS_TOOLSET,
  "kanban",
  "hermes-cli",
  "browser",
  "mcp-composio",
] as const;

/** Sort enabled toolsets so gbrain + connectors precede Composio. */
export function reorderHermesToolsets(toolsets: string[]): string[] {
  toolsets = withCurrentToolsetNames(toolsets);
  const out: string[] = [];
  for (const name of JOSHU_HERMES_TOOLSET_ORDER) {
    if (toolsets.includes(name)) out.push(name);
  }
  for (const name of toolsets) {
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

/** After Composio OAuth, ensure mcp-composio is present but last in the ordered list. */
export function toolsetsWithComposio(toolsets: string[], composioSessionActive: boolean): string[] {
  let next = [...toolsets];
  if (composioSessionActive && !next.includes("mcp-composio")) {
    next.push("mcp-composio");
  }
  if (!composioSessionActive) {
    next = next.filter((t) => t !== "mcp-composio");
  }
  return reorderHermesToolsets(next);
}
