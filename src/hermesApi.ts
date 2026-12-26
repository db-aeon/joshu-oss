import { tryScheduleReleaseFactsCheck } from "./releaseFacts.js";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { execFile as execFileCb } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import net from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import { resolveBoxSecret } from "./boxSecrets/resolve.js";
import { gatewayStartFinished, readActiveGatewayTurns } from "./jchat/gatewaySocket.js";
import { pidRunsCommand } from "./pidFile.js";
import { provisionEnvTrim } from "./provisionInstanceEnv.js";
import { youAccess } from "./research/pipeline/you.js";
import { promisify } from "node:util";
import YAML from "yaml";
import { bootstrapHermesLearning } from "./hermesLearning.js";
import { lockProductHermesSkills } from "./hermesSkillLocks.js";
import { hasActiveCronExecutions } from "./hermesCronExecutions.js";
import { loadProductSkillsPolicy } from "./hermesSkillsConfig.js";
import { syncHermesContextFile } from "./hermesContextFile.js";
import { syncJoshuHermesMemoryLimits } from "./hermesMemoryLimits.js";
import { syncBundledAppSkillsToHermes } from "./appSkillsSync.js";
import type { RunEvent, RunRecord, RunStatus } from "./types.js";
import {
  HERMES_SCRATCH_DIR,
  joshuFilesPathEnv,
  resolveJoshuFilesPaths,
  resolveJoshuHermesWorkspaceScope,
} from "./joshuFilesPaths.js";
import {
  migrateHermesUserConfig,
  readManagedHermesConfig,
  writeMergedHermesConfig,
} from "./hermesConfigSplit.js";
import { cloudBrowserEnabled, usesBrowserAgentSidecar } from "./browserBackend.js";
import {
  INGRESS_SWEEP_INTERVAL_SECONDS,
  ingressSweepAgeHours,
  runIngressSweepOnce,
} from "./ea/ingressSweep.js";
import { JOSHU_CONNECTORS_TOOLSET, toolsetsWithComposio, withCurrentToolsetNames } from "./composioHermesMcpPolicy.js";
import { anyMeteredProviderRelayConfigured, fetchUsageSummaryFromCp } from "./meteredProviders/config.js";
import { ensureContentCache } from "./contentRouter/store.js";
import {
  routerToolsetActive,
  syncMediaBackend,
  syncMeteredProviderMcpServers,
  toolsetsWithMeteredProviders,
} from "./meteredProviders/hermesConfig.js";
import { isActionGuardEnabled, loadActionGuardPolicy, resolveComposioMcpGuardProxyUrl } from "./actionGuard/index.js";
import { resolveEnvWithLocalFallback } from "./safetySettings/localEnv.js";
import { buildHermesMessagingDotenvEntries } from "./hermesMessagingEnv.js";
import { syncJoshuSlackSuggestedPrompts } from "./hermesSlackSetup.js";
import { resolveOwnerCaller } from "./telephoneSettings/resolve.js";
import {
  probeMcpHttpHealth,
  resolveConnectorsMcpHealthUrl,
  waitForJoshuMcpDependencies,
} from "./mcpDependencyHealth.js";
import { buildOwnerTimeSystemMessage } from "./ownerLocalTime.js";
import { reviewerPolicy } from "./ownerPrompts/reviewerPolicy.js";
import { readAgentProfile } from "./nylas/profile.js";
import { isValidIanaTimezone, normalizeIanaTimezone } from "./ianaTimezone.js";
import { sanitizeHermesMcpServers } from "./hermesMcpAllowlist.js";
import { syncTeamMcpServers, teamSlugsSync } from "./teams/hermesConfig.js";

const execFile = promisify(execFileCb);
/** The command line of the Hermes gateway that startGateway spawns. */
const HERMES_GATEWAY_COMMAND = /hermes.*gateway run/;
const MAX_HISTORY_MESSAGES = 12;
const MAX_OBSERVATION_CHARS = 14_000;
const DEFAULT_JOSHU_HERMES_SKILLS_DIR = path.resolve(process.cwd(), "integrations/hermes/skills");

/** Fleet-only hourly learning GitHub sync — module absent in AGPL-only checkouts. */
async function trySyncHermesLearningGitCron(): Promise<void> {
  try {
    const { syncHermesLearningGitCron } = await import("./hermesLearningGitCron.js");
    const cronOutcome = await syncHermesLearningGitCron();
    if (cronOutcome !== "skipped") {
      console.log(`[hermes-api] Hermes learning GitHub cron ${cronOutcome}`);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ERR_MODULE_NOT_FOUND") return;
    console.warn(`[hermes-api] Hermes learning GitHub cron install skipped: ${(err as Error).message}`);
  }
}
import {
  JOSHU_OPENROUTER_DEFAULT_MODEL,
  JOSHU_OPENROUTER_SESSION_SEARCH_MODEL,
  syncJoshuOpenRouterAttribution,
  syncJoshuOpenRouterDataPolicy,
} from "./joshuOpenRouterDefaults.js";
import { isJoshuHindsightEnabled } from "./hindsightHealth.js";
import { hermesUpgradeBackupFailure } from "./joshuStateDir.js";
import { officeSecret } from "./office/officeEditor.js";

const DEFAULT_JOSHU_HERMES_MODEL = JOSHU_OPENROUTER_DEFAULT_MODEL;
const DEFAULT_JOSHU_HERMES_PROVIDER = "openrouter";
const DEFAULT_JOSHU_HERMES_TOOLSETS =
  '["mcp-gbrain", "mcp-joshu_connectors", "kanban", "hermes-cli", "browser", "joshu-desktop", "joshu-app-gui", "joshu-browser-handoff", "joshu-research", "joshu-skill-harness"]';
/** Cap concurrent Hermes cron agent runs (env > config.yaml > unbounded in upstream Hermes). */
const DEFAULT_JOSHU_HERMES_CRON_MAX_PARALLEL = 2;

function getJoshuHermesCronMaxParallel(): number {
  const raw =
    envString("JOSHU_HERMES_CRON_MAX_PARALLEL") ||
    envString("HERMES_CRON_MAX_PARALLEL") ||
    String(DEFAULT_JOSHU_HERMES_CRON_MAX_PARALLEL);
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_JOSHU_HERMES_CRON_MAX_PARALLEL;
}


export type ComposioMcpEndpoint = {
  url: string;
  headers: Record<string, string>;
  type?: string;
  enabled: boolean;
};

/** Merge Composio tool-router MCP into ~/.hermes/config.yaml (Hermes toolset mcp-composio). */
export async function applyComposioMcpToHermesConfig(endpoint: ComposioMcpEndpoint | null): Promise<boolean> {
  const hermesHome = getHermesHome();
  const configPath = path.join(hermesHome, "config.yaml");
  await mkdir(hermesHome, { recursive: true });

  const { managed, recoveredFromCorrupt } = await readManagedHermesConfig(hermesHome);
  let config: ConfigRecord = managed;
  if (recoveredFromCorrupt) {
    console.warn(
      `[hermes-api] corrupt Hermes config at ${configPath}; applying Composio MCP to rebuilt defaults`,
    );
  }

  let changed = false;
  const mcpServers = asRecord(config.mcp_servers);
  const composioServer = asRecord(mcpServers.composio);

  const sessionUrl = endpoint?.url?.trim() ?? "";
  const composioSessionActive = Boolean(sessionUrl && endpoint?.enabled !== false);

  if (!sessionUrl) {
    if (composioServer.enabled !== false) {
      mcpServers.composio = { ...composioServer, enabled: false };
      changed = true;
    }
  } else {
    // Always the Composio MCP guard: it applies the hard blocks also when the action guard is off.
    // The long timeout covers the owner approval wait, which happens only with the action guard on.
    const desired: ConfigRecord = {
      url: resolveComposioMcpGuardProxyUrl(),
      enabled: true,
      connect_timeout: isActionGuardEnabled() ? 1800 : 120,
      headers: {},
    };
    const headersMatch =
      JSON.stringify(asRecord(composioServer.headers)) === JSON.stringify(desired.headers ?? {});
    if (
      composioServer.url !== desired.url ||
      composioServer.enabled !== true ||
      composioServer.connect_timeout !== desired.connect_timeout ||
      !headersMatch ||
      composioServer.type !== desired.type
    ) {
      mcpServers.composio = desired;
      changed = true;
    }
  }
  config.mcp_servers = mcpServers;
  if (applyMcpServerAllowlist(config)) changed = true;

  let toolsets = withCurrentToolsetNames(parseToolsets(config.toolsets));
  if (toolsets.length === 0) toolsets = withCurrentToolsetNames(parseToolsets(envString("JOSHU_HERMES_TOOLSETS", DEFAULT_JOSHU_HERMES_TOOLSETS)));
  if (toolsets.length === 0) toolsets = ["mcp-gbrain", JOSHU_CONNECTORS_TOOLSET, "kanban", "hermes-cli", "browser"];

  const orderedToolsets = toolsetsWithComposio(toolsets, composioSessionActive);
  if (JSON.stringify(parseToolsets(config.toolsets)) !== JSON.stringify(orderedToolsets)) {
    config.toolsets = orderedToolsets;
    changed = true;
  }

  if (!changed) return false;

  await writeMergedHermesConfig(hermesHome, config);
  console.log(
    `[hermes-api] ${composioSessionActive ? "enabled" : "disabled"} Composio MCP in ${configPath}`,
  );
  return true;
}

type ConfigRecord = Record<string, unknown>;

/** Hermes `agent.stream_max_lifetime`: the longest one streamed reply may take (seconds). */
export const JOSHU_HERMES_STREAM_MAX_LIFETIME_SECONDS = 1200;

/** Hermes `agent.max_turns` when the config has none: the step limit of the fleet (model calls). */
export const JOSHU_HERMES_DEFAULT_STEP_LIMIT = 90;

/**
 * The limits of Hermes runs in `agent` of the Hermes config (change hermes-v0234-upgrade).
 * - `stream_max_lifetime`: a stream that kept sending keepalives but no reply hung a Slack turn
 *   (2026-08-24). Hermes v0.23 caps the wall-clock time of one streamed reply when this is set;
 *   20 minutes stays below the gateway timeout of 30 minutes.
 * - `max_turns` (the step limit): boxes have run with 90, from the config of the box. Hermes v0.23
 *   has no limit when the key is missing, so Joshu sets 90 then and keeps a value that is there.
 * Returns true when the config changed.
 */
export function syncJoshuAgentLimits(config: ConfigRecord): boolean {
  const agentSettings = asRecord(config.agent);
  let changed = false;
  const positive = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value > 0;
  if (!positive(agentSettings.stream_max_lifetime)) {
    agentSettings.stream_max_lifetime = JOSHU_HERMES_STREAM_MAX_LIFETIME_SECONDS;
    changed = true;
  }
  if (!positive(agentSettings.max_turns)) {
    agentSettings.max_turns = JOSHU_HERMES_DEFAULT_STEP_LIMIT;
    changed = true;
  }
  if (changed) config.agent = agentSettings;
  return changed;
}

/**
 * Hermes `sessions.auto_prune` when the config has none: false (change hermes-v0234-upgrade).
 * Hermes v0.23 deletes no session history by default, but while the key is missing it asks on the
 * home channel of the gateway whether to turn the deletion on when the disk runs low. On a box the
 * home channel is a chat of the owner, so Joshu writes the key. Joshu prunes Kanban and cron
 * sessions itself (scripts/hermes-session-prune.py). A value that is there stays.
 * Returns true when the config changed.
 */
export function syncHermesSessionAutoPrune(config: ConfigRecord): boolean {
  const sessions = asRecord(config.sessions);
  if (typeof sessions.auto_prune === "boolean") return false;
  sessions.auto_prune = false;
  config.sessions = sessions;
  return true;
}

/**
 * Hermes `display.memory_notifications`: always off (change hermes-review-notices). After a turn,
 * the background review of Hermes may patch a skill or a memory, and with the Hermes default "on"
 * it sends a line such as "💾 Self-improvement review: Skill 'x' patched" to the chat of the turn.
 * On a box the chat of the turn is a channel of the owner, so the owner got the notice as a text
 * message. With "off" the background review still runs and still patches skills and memory, and
 * Hermes sends no notice. Hermes reads YAML `off` as false and treats false as off, so both count.
 * Returns true when the config changed.
 */
export function syncHermesReviewNotifications(config: ConfigRecord): boolean {
  const display = asRecord(config.display);
  const current = display.memory_notifications;
  if (current === false || (typeof current === "string" && current.trim().toLowerCase() === "off")) return false;
  display.memory_notifications = "off";
  config.display = display;
  return true;
}

/**
 * Hermes `tools.connectors.enabled` and `nous.guest`: always false (change hermes-builtin-connectors-off).
 * Hermes has connectors of its own (tool `manage_connections` and the tools `connectors__<app>__<tool>`).
 * They run through the tool gateway of Nous and are on by default. They do not see the accounts that the
 * owner connected in the Connectors app, so the companion said that a connected app is not connected, and
 * their calls do not pass the Composio MCP guard. `nous.guest: false` stops Hermes from making an anonymous
 * Nous account for them, and Hermes ignores one that it made before.
 * Returns true when the config changed.
 */
export function syncHermesBuiltinConnectorsOff(config: ConfigRecord): boolean {
  const tools = asRecord(config.tools);
  const connectors = asRecord(tools.connectors);
  const nous = asRecord(config.nous);
  if (connectors.enabled === false && nous.guest === false) return false;
  config.tools = { ...tools, connectors: { ...connectors, enabled: false } };
  config.nous = { ...nous, guest: false };
  return true;
}

/** Plugin of change owner-prompt-store: approval transport `joshu` and its hooks. */
export const OWNER_PROMPTS_PLUGIN = "joshu-owner-prompts";
/** Approval timeout of Hermes in seconds (design.md of change owner-prompt-store, decision 7). */
export const OWNER_PROMPT_APPROVAL_TIMEOUT_S = 300;

/**
 * The approval settings of every box. Each Hermes approval prompt goes to the owner prompt store
 * (change owner-prompt-store, design.md, decision 7): `security.approval.transport: joshu`,
 * `security.approval.transport_fallback: deny` (a broken transport denies, and no built-in prompt
 * shows where nobody sees it), `approvals.timeout: 300`, and plugin joshu-owner-prompts in
 * `plugins.enabled`. The command reviewer looks at each flagged command first, with the reviewer
 * policy of Joshu (change plain-approvals, design.md, decision 1): `approvals.mode: smart` and
 * `approvals.smart_policy`. Changes `config` in place.
 */
export function syncOwnerPromptApprovalConfig(
  config: ConfigRecord,
  policy = reviewerPolicy(),
): { changed: boolean; pluginsChanged: boolean } {
  let changed = false;
  let pluginsChanged = false;
  const security = asRecord(config.security);
  const approval = asRecord(security.approval);
  if (approval.transport !== "joshu" || approval.transport_fallback !== "deny") {
    approval.transport = "joshu";
    approval.transport_fallback = "deny";
    security.approval = approval;
    config.security = security;
    changed = true;
  }
  const approvals = asRecord(config.approvals);
  for (const [key, value] of [
    ["mode", "smart"],
    ["smart_policy", policy],
    ["timeout", OWNER_PROMPT_APPROVAL_TIMEOUT_S],
  ] as const) {
    if (approvals[key] === value) continue;
    approvals[key] = value;
    config.approvals = approvals;
    changed = true;
  }
  const plugins = asRecord(config.plugins);
  const enabled = asStringArray(plugins.enabled);
  if (!enabled.includes(OWNER_PROMPTS_PLUGIN)) {
    plugins.enabled = [...enabled, OWNER_PROMPTS_PLUGIN];
    config.plugins = plugins;
    changed = true;
    pluginsChanged = true;
  }
  return { changed, pluginsChanged };
}

/**
 * The text that Hermes sends to an unknown user who sends a DM: the owner of a box has no shell,
 * so the owner enters the pairing code in the Safety app (change slack-connect, design decision 5).
 * Hermes v0.23 reads it from the locale overlay `$HERMES_HOME/locales/en.yaml`, key
 * `gateway.pairing.code_reply`, so no Hermes patch is needed (change hermes-v0234-upgrade).
 */
export const JOSHU_PAIRING_CODE_REPLY =
  "Hi! I don't know you yet.\n\nYour pairing code is `{code}` (valid for {validity}).\n\n" +
  "If you own this Joshu box, open the Safety app on your Joshu desktop and enter this code under Pairing code.";

/** Write the Joshu locale overlay of Hermes. Returns true when the file changed. */
export async function syncHermesLocaleOverlay(hermesHome: string): Promise<boolean> {
  const file = path.join(hermesHome, "locales", "en.yaml");
  const text = YAML.stringify({ gateway: { pairing: { code_reply: JOSHU_PAIRING_CODE_REPLY } } });
  const current = await readFile(file, "utf8").catch(() => "");
  if (current === text) return false;
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text, "utf8");
  return true;
}

function asRecord(value: unknown): ConfigRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as ConfigRecord) : {};
}

/** Drop stdio / command MCP extras; keep Joshu-managed + extra HTTP MCPs. */
function applyMcpServerAllowlist(config: ConfigRecord): boolean {
  const { servers, stripped } = sanitizeHermesMcpServers(config.mcp_servers);
  if (stripped.length === 0) return false;
  config.mcp_servers = servers;
  console.warn(`[hermes-api] stripped untrusted MCP servers from config.yaml: ${stripped.join(", ")}`);
  return true;
}

function asStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  if (typeof value === "string" && value.trim()) return [value.trim()];
  return [];
}

function getHermesHome(): string {
  return process.env.HERMES_HOME || path.join(homedir(), ".hermes");
}

/** Joshu-supervised gbrain MCP HTTP endpoint (Hermes connects here, not stdio). */
function resolveGbrainMcpHttpUrl(): string {
  const base = envString("GBRAIN_MCP_HTTP_URL", "http://127.0.0.1:8794").replace(/\/+$/, "");
  return `${base}/mcp`;
}

/** Thin connectors MCP (sync + send; mail search is gbrain). */
function resolveJoshuConnectorsMcpHttpUrl(): string {
  const base = envString("JOSHU_CONNECTORS_MCP_HTTP_URL", "http://127.0.0.1:8795").replace(/\/+$/, "");
  return `${base}/mcp`;
}

/** Shell-safe .env value for `source` (spaces, quotes, apostrophes in paths). */
function formatHermesDotenvValue(value: string): string {
  if (/^[A-Za-z0-9_./:@+-]+$/.test(value)) return value;
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** Keep ~/.hermes/.env aligned so Hermes and its tool workers use current Joshu credentials. */
/**
 * Environment keys that Hermes must not see: the Camofox settings. Hermes picks
 * its Camofox mode from CAMOFOX_URL, and the shared browser is never Camofox
 * (change remove-camofox).
 */
export const HERMES_FORBIDDEN_ENV_PREFIXES = ["CAMOFOX_", "HITL_CAMOFOX_"] as const;

function isHermesForbiddenEnvKey(key: string): boolean {
  return HERMES_FORBIDDEN_ENV_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/**
 * Name of the browser provider that plugin joshu-runtime-guard registers in Hermes
 * (`browser.cloud_provider`, change worker-browsers). A box on Browser Use Cloud uses it.
 */
export const JOSHU_BROWSER_PROVIDER = "joshu";

/**
 * `browser.inactivity_timeout` of a box on Browser Use Cloud, in seconds. Hermes closes a browser
 * session that no call used for this time, and Joshu then stops the worker browser.
 */
export const JOSHU_BROWSER_INACTIVITY_TIMEOUT_S = 300;

/** Environment keys that hold a CDP address. Hermes prefers them over a browser provider. */
export const HERMES_CDP_ENV_KEYS = ["BROWSER_CDP_URL"] as const;

/**
 * Section `browser` of the Hermes config. With `provider` (Browser Use Cloud), Hermes asks the
 * browser provider of Joshu for the browser of each session, and the section has no CDP address,
 * because a CDP address wins over a provider. Without it (local Chromium), the section has the
 * CDP address of the local browser. Returns true when the section changed.
 */
export function applyJoshuBrowserConfig(
  browser: Record<string, unknown>,
  opts: { cdpUrl: string; provider?: string },
): boolean {
  let changed = false;
  const set = (key: string, value: unknown): void => {
    if (browser[key] === value) return;
    browser[key] = value;
    changed = true;
  };
  const drop = (key: string): void => {
    if (!(key in browser)) return;
    delete browser[key];
    changed = true;
  };
  // Hermes never uses Camofox: drop old Camofox keys (change remove-camofox).
  if (browser.cloud_provider === "camofox") drop("cloud_provider");
  if (browser.camofox != null) drop("camofox");
  if (opts.provider) {
    set("cloud_provider", opts.provider);
    set("inactivity_timeout", JOSHU_BROWSER_INACTIVITY_TIMEOUT_S);
    drop("cdp_url");
    // Hermes v0.23 removed `browser.backend`. Joshu wrote "off" next to the CDP address.
    drop("backend");
    return changed;
  }
  if (browser.cloud_provider === JOSHU_BROWSER_PROVIDER) drop("cloud_provider");
  if (opts.cdpUrl) {
    set("backend", "off");
    set("cdp_url", opts.cdpUrl);
  }
  return changed;
}

/**
 * Copy of `env` without the keys in HERMES_FORBIDDEN_ENV_PREFIXES, and without the keys in
 * `dropKeys`.
 */
export function hermesProcessEnv(env: NodeJS.ProcessEnv, dropKeys: readonly string[] = []): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => !isHermesForbiddenEnvKey(key) && !dropKeys.includes(key)),
  );
}

/**
 * Upsert `entries` into ~/.hermes/.env, drop the keys in HERMES_FORBIDDEN_ENV_PREFIXES, and drop
 * the keys in `removeKeys`.
 */
export async function syncHermesDotenv(
  entries: Record<string, string>,
  removeKeys: readonly string[] = [],
): Promise<boolean> {
  const envPath = path.join(getHermesHome(), ".env");
  let lines: string[] = [];
  try {
    lines = (await readFile(envPath, "utf8")).split("\n");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(`[hermes-api] could not read ${envPath}: ${(err as Error).message}`);
      return false;
    }
  }

  let changed = false;
  const kept = lines.filter((line) => {
    const key = line.split("=", 1)[0]?.trim() ?? "";
    return !isHermesForbiddenEnvKey(key) && !removeKeys.includes(key);
  });
  if (kept.length !== lines.length) {
    lines = kept;
    changed = true;
  }
  for (const [key, value] of Object.entries(entries)) {
    if (!value.trim() || isHermesForbiddenEnvKey(key) || removeKeys.includes(key)) continue;
    const next = `${key}=${formatHermesDotenvValue(value)}`;
    // Keep one line per key: older boxes have the same key many times.
    const first = lines.findIndex((line) => line.startsWith(`${key}=`));
    const deduped = lines.filter((line, i) => i === first || !line.startsWith(`${key}=`));
    if (deduped.length !== lines.length) {
      lines = deduped;
      changed = true;
    }
    const idx = lines.findIndex((line) => line === next || line.startsWith(`${key}=`));
    if (idx >= 0) {
      if (lines[idx] !== next) {
        lines[idx] = next;
        changed = true;
      }
    } else {
      lines.push(next);
      changed = true;
    }
  }

  if (!changed) return false;
  const body = lines.join("\n").replace(/\n*$/, "\n");
  await writeFile(envPath, body, "utf8");
  console.log(`[hermes-api] synced Hermes env in ${envPath}`);
  return true;
}

/** Push Telegram + Slack messaging vars from Joshu env/local-env into ~/.hermes/.env. */
export async function syncHermesMessagingEnv(projectRoot = process.cwd()): Promise<void> {
  await syncHermesDotenv(buildHermesMessagingDotenvEntries(projectRoot));
}

/** LLM + gateway keys for Hermes (provision env, box-secrets, or process env). */
export function buildHermesLlmDotenvEntries(projectRoot = process.cwd()): Record<string, string> {
  const entries: Record<string, string> = {};
  const openRouter = resolveBoxSecret("OPENROUTER_API_KEY", projectRoot);
  if (openRouter) entries.OPENROUTER_API_KEY = openRouter;
  const anthropic = resolveAnthropicApiKey();
  if (anthropic) entries.ANTHROPIC_API_KEY = anthropic;
  const gatewayKey = envString("HERMES_API_KEY") || envString("API_SERVER_KEY");
  if (gatewayKey) {
    entries.HERMES_API_KEY = gatewayKey;
    entries.API_SERVER_KEY = envString("API_SERVER_KEY") || gatewayKey;
  }
  // Exa for web_search / web_extract (CP mint or shared → instance.env EXA_API_KEY).
  // Not a Welcome box-secrets UI key — resolve from provision/process like the Research reports.
  const exa = provisionEnvTrim("EXA_API_KEY") || process.env.EXA_API_KEY?.trim() || "";
  if (exa) entries.EXA_API_KEY = exa;
  return entries;
}

export async function syncHermesLlmEnv(projectRoot = process.cwd()): Promise<boolean> {
  return syncHermesDotenv(buildHermesLlmDotenvEntries(projectRoot));
}

export function getJoshuHermesModel(): string {
  return envString("JOSHU_HERMES_MODEL", DEFAULT_JOSHU_HERMES_MODEL);
}

function getJoshuHermesProvider(): string {
  return envString("JOSHU_HERMES_PROVIDER", DEFAULT_JOSHU_HERMES_PROVIDER);
}

/** Langfuse plugin of Hermes v0.23 (in the image, change hermes-v0234-upgrade). */
export const HERMES_LANGFUSE_PLUGIN = "langfuse";
/** Name of the Langfuse plugin while it was in the core of Hermes; env files of boxes still use it. */
const HERMES_LANGFUSE_LEGACY_PLUGIN = "observability/langfuse";
const JOSHU_LANGFUSE_RELAY_PLUGIN = "joshu-langfuse-relay";

/**
 * The plugin names of `JOSHU_HERMES_PLUGIN_NAMES` (comma separated) that config sync enables.
 * The old name `observability/langfuse` becomes `langfuse`. The relay plugin sends the traces of
 * a box without Langfuse keys to the control plane, so with it the Langfuse plugin stays off and
 * no trace goes out twice.
 */
export function joshuPluginNamesFromEnv(raw: string | undefined): string[] {
  const names = (raw || "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean)
    .map((name) => (name === HERMES_LANGFUSE_LEGACY_PLUGIN ? HERMES_LANGFUSE_PLUGIN : name));
  const relay = names.includes(JOSHU_LANGFUSE_RELAY_PLUGIN);
  return [...new Set(names)].filter((name) => !(relay && name === HERMES_LANGFUSE_PLUGIN));
}

function getConfiguredJoshuPluginNames(): string[] {
  return joshuPluginNamesFromEnv(process.env.JOSHU_HERMES_PLUGIN_NAMES);
}

/**
 * Moves the Langfuse entries of `plugins.enabled` and `plugins.disabled` in the Hermes config to
 * the plugin name of Hermes v0.23. A config of release 0.1.68 can list `observability/langfuse`,
 * and config sync adds `langfuse`, so without this step the list names the plugin twice. With the
 * relay plugin in `JOSHU_HERMES_PLUGIN_NAMES`, `langfuse` leaves `plugins.enabled`, so no trace
 * goes out twice. Changes `config` in place and returns true when it changed it.
 */
export function syncLangfusePluginEntries(config: ConfigRecord, rawPluginNames: string | undefined): boolean {
  if (!config.plugins || typeof config.plugins !== "object") return false;
  const plugins = asRecord(config.plugins);
  const relay = (rawPluginNames || "").split(",").map((name) => name.trim()).includes(JOSHU_LANGFUSE_RELAY_PLUGIN);
  let changed = false;
  for (const key of ["enabled", "disabled"] as const) {
    if (!Array.isArray(plugins[key])) continue;
    const before = asStringArray(plugins[key]);
    let after = [
      ...new Set(before.map((name) => (name === HERMES_LANGFUSE_LEGACY_PLUGIN ? HERMES_LANGFUSE_PLUGIN : name))),
    ];
    if (key === "enabled" && relay) after = after.filter((name) => name !== HERMES_LANGFUSE_PLUGIN);
    if (JSON.stringify(after) !== JSON.stringify(before)) {
      plugins[key] = after;
      changed = true;
    }
  }
  return changed;
}

/** jChat, voice brain, and Joshu SMS all hit Hermes `api_server` (:8642). */
const INTERACTIVE_HERMES_PLATFORMS = ["api_server"] as const;

/** Hermes plugin of the removed last30days app. Boxes drop it at the next config sync. */
export const RETIRED_LAST30DAYS_PLUGIN = "joshu-last30days";
/** Plugin of change skill-harness-runs: tool run_skill for skills with a harness flag. */
export const SKILL_HARNESS_PLUGIN = "joshu-skill-harness";

/**
 * Put plugin `name` in `plugins.enabled` and in the global `toolsets` (which workers use).
 * Changes `config` and `toolsets` in place.
 */
function enablePluginAndToolset(
  config: ConfigRecord,
  toolsets: string[],
  name: string,
  drop: string[] = [],
): { changed: boolean; pluginsChanged: boolean } {
  let changed = false;
  let pluginsChanged = false;
  const plugins = asRecord(config.plugins);
  const enabled = asStringArray(plugins.enabled).filter((entry) => !drop.includes(entry));
  if (!enabled.includes(name)) enabled.push(name);
  if (JSON.stringify(enabled) !== JSON.stringify(plugins.enabled)) {
    plugins.enabled = enabled;
    config.plugins = plugins;
    changed = true;
    pluginsChanged = true;
  }
  for (const retired of drop) {
    const index = toolsets.indexOf(retired);
    if (index >= 0) {
      toolsets.splice(index, 1);
      changed = true;
    }
  }
  if (!toolsets.includes(name)) {
    toolsets.push(name);
    changed = true;
  }
  return { changed, pluginsChanged };
}

/**
 * Research reports replace the last30days app (change research-reports): enable the plugin
 * joshu-research in `plugins.enabled` and in the global `toolsets` (which workers use), and drop
 * the retired joshu-last30days plugin from both. Changes `config` and `toolsets` in place.
 */
export function syncResearchPlugin(
  config: ConfigRecord,
  toolsets: string[],
): { changed: boolean; pluginsChanged: boolean } {
  return enablePluginAndToolset(config, toolsets, "joshu-research", [RETIRED_LAST30DAYS_PLUGIN]);
}

/**
 * Skills with a harness flag run in the skill harness (change skill-harness-runs): enable the plugin
 * joshu-skill-harness in `plugins.enabled` and in the global `toolsets`. Changes `config` and
 * `toolsets` in place.
 */
export function syncSkillHarnessPlugin(
  config: ConfigRecord,
  toolsets: string[],
): { changed: boolean; pluginsChanged: boolean } {
  return enablePluginAndToolset(config, toolsets, SKILL_HARNESS_PLUGIN);
}

/** Plugin of change public-apps: the eight tools public_app_* of the companion. */
export const PUBLIC_APPS_PLUGIN = "joshu-public-apps";

/**
 * joshu-public-apps in `plugins.enabled` and in the global `toolsets` (which workers use), so the
 * companion can make and change a public app from a chat and from a task. Changes `config` and
 * `toolsets` in place.
 */
export function syncPublicAppsPlugin(
  config: ConfigRecord,
  toolsets: string[],
): { changed: boolean; pluginsChanged: boolean } {
  return enablePluginAndToolset(config, toolsets, PUBLIC_APPS_PLUGIN);
}

/** Plugin of change office-companion-edits: tools office_read and office_suggest for the open Office file. */
export const OFFICE_PLUGIN = "joshu-office";

/** A box without the office editor (JOSHU_OFFICE_EDITOR=0) has no secret, and gets no Office tools. */
export function isOfficeEditorOn(): boolean {
  return officeSecret() !== null;
}

/**
 * `plugins.enabled` is enough: Hermes gives the toolset of an enabled plugin to each jChat session, and the
 * Office panel uses the chat of jChat. Elsewhere the tools answer that no file is open in Office.
 */
export function syncOfficePlugin(config: ConfigRecord, on = isOfficeEditorOn()): boolean {
  const plugins = asRecord(config.plugins);
  const before = asStringArray(plugins.enabled);
  const enabled = before.filter((name) => on || name !== OFFICE_PLUGIN);
  if (on && !enabled.includes(OFFICE_PLUGIN)) enabled.push(OFFICE_PLUGIN);
  if (JSON.stringify(enabled) === JSON.stringify(before)) return false;
  config.plugins = { ...plugins, enabled };
  return true;
}

/** Plugin of the realtime-goal broker. Joshu takes it out of the Hermes config of each box. */
export const REALTIME_GOALS_PLUGIN = "joshu-realtime-goals";
/** Plugin of change owner-projects: platforms joshu_sms, joshu_email, and joshu_inbox, and the owner hooks. */
export const OWNER_PROJECTS_PLUGIN = "joshu-owner-projects";
/** Chat platforms of the owner that get the gateway settings of design decision 8. */
export const OWNER_CHAT_PLATFORMS = ["joshu_sms", "joshu_email", "joshu_inbox", "slack", "telegram"] as const;
/**
 * Home channel of joshu_email: a chat with no email of the owner, so the gateway sends no "No home
 * channel is set" notice into an email thread, and the send of joshu_email refuses anything sent there.
 */
export const OWNER_EMAIL_HOME_CHAT = "owner-email";

/**
 * Plugin list and toolsets of owner projects (change owner-projects, tasks 4.1 and 4.6): plugin
 * joshu-owner-projects is in `plugins.enabled`, and joshu-realtime-goals, which an older release
 * wrote, leaves `plugins.enabled`, the global `toolsets` (changed in place), and every
 * `platform_toolsets` list.
 */
export function syncOwnerProjectsPlugins(
  config: ConfigRecord,
  toolsets: string[],
): { changed: boolean; pluginsChanged: boolean } {
  let changed = false;
  let pluginsChanged = false;
  const plugins = asRecord(config.plugins);
  const before = asStringArray(plugins.enabled);
  let after = before.filter((name) => name !== REALTIME_GOALS_PLUGIN);
  if (!after.includes(OWNER_PROJECTS_PLUGIN)) after = [...after, OWNER_PROJECTS_PLUGIN];
  if (JSON.stringify(before) !== JSON.stringify(after)) {
    plugins.enabled = after;
    config.plugins = plugins;
    changed = true;
    pluginsChanged = true;
  }
  const index = toolsets.indexOf(REALTIME_GOALS_PLUGIN);
  if (index >= 0) {
    toolsets.splice(index, 1);
    changed = true;
  }
  if (config.platform_toolsets && typeof config.platform_toolsets === "object") {
    const platformToolsets = asRecord(config.platform_toolsets);
    for (const platform of Object.keys(platformToolsets)) {
      const names = asStringArray(platformToolsets[platform]);
      if (names.includes(REALTIME_GOALS_PLUGIN)) {
        platformToolsets[platform] = names.filter((name) => name !== REALTIME_GOALS_PLUGIN);
        changed = true;
      }
    }
  }
  return { changed, pluginsChanged };
}

/** Chat ids of the owner for the home channels; a platform without an id gets no home channel. */
export type OwnerHomeChannels = { joshu_sms?: string; slack?: string; telegram?: string };

/** Set `record[key]` only when the value differs, so an unchanged config keeps its bytes and key order. */
function setIfDifferent(record: ConfigRecord, key: string, value: unknown): boolean {
  if (JSON.stringify(record[key]) === JSON.stringify(value)) return false;
  record[key] = value;
  return true;
}

/** The first id of a comma separated allowlist (the owner), or "". */
function firstListedId(raw: string | undefined): string {
  return (raw ?? "").split(",").map((part) => part.trim()).find((part) => part && part !== "*") ?? "";
}

/**
 * Home channel ids of the owner from the box settings: the owner mobile for joshu_sms, and for Slack and
 * Telegram the owner id of the allowlist (a DM with the owner), only when the box has no home channel
 * of its own (SLACK_HOME_CHANNEL, TELEGRAM_HOME_CHANNEL).
 */
export function ownerHomeChannelsFromBox(projectRoot = process.cwd()): OwnerHomeChannels {
  const messaging = buildHermesMessagingDotenvEntries(projectRoot);
  const out: OwnerHomeChannels = {};
  const mobile = resolveOwnerCaller(projectRoot);
  if (mobile) out.joshu_sms = mobile;
  const slack = messaging.SLACK_HOME_CHANNEL ? "" : firstListedId(messaging.SLACK_ALLOWED_USERS);
  if (slack) out.slack = slack;
  const telegram = messaging.TELEGRAM_HOME_CHANNEL ? "" : firstListedId(messaging.TELEGRAM_ALLOWED_USERS);
  if (telegram) out.telegram = telegram;
  return out;
}

/**
 * Gateway settings for the owner channels (change owner-projects, task 4.5, design decision 8):
 * - `display.busy_input_mode: queue`: a second message waits for the running reply.
 * - `streaming.enabled: true`, with `display.platforms.<p>.streaming: false` for joshu_sms,
 *   joshu_email, joshu_inbox, slack, and telegram, so that only jChat streams.
 * - `platforms.joshu_sms`, `platforms.joshu_email`, and `platforms.joshu_inbox` on, with the one sender `owner`.
 * - `gateway_restart_notification: false` and a home channel for the owner chat platforms: no restart notice
 *   and no "No home channel is set" notice to the owner.
 * - `strict_mention` for Slack channels: the companion answers a channel message only on a mention.
 * Each key is set only when its value differs, so a second sync writes nothing.
 * Returns true when the config changed.
 */
export function syncOwnerProjectsGatewaySettings(
  config: ConfigRecord,
  opts: { homeChannels?: OwnerHomeChannels } = {},
): boolean {
  let changed = false;
  const homes: Record<string, string> = { ...(opts.homeChannels ?? {}), joshu_inbox: "owner", joshu_email: OWNER_EMAIL_HOME_CHAT };

  const display = asRecord(config.display);
  if (setIfDifferent(display, "busy_input_mode", "queue")) changed = true;
  const displayPlatforms = asRecord(display.platforms);
  for (const name of OWNER_CHAT_PLATFORMS) {
    const entry = asRecord(displayPlatforms[name]);
    if (setIfDifferent(entry, "streaming", false)) changed = true;
    displayPlatforms[name] = entry;
  }
  display.platforms = displayPlatforms;
  config.display = display;

  const streaming = asRecord(config.streaming);
  if (setIfDifferent(streaming, "enabled", true)) changed = true;
  config.streaming = streaming;

  const platforms = asRecord(config.platforms);
  for (const name of OWNER_CHAT_PLATFORMS) {
    const block = asRecord(platforms[name]);
    const extra = asRecord(block.extra);
    if (name === "joshu_sms" || name === "joshu_email" || name === "joshu_inbox") {
      if (setIfDifferent(block, "enabled", true)) changed = true;
      if (setIfDifferent(extra, "allow_from", ["owner"])) changed = true;
    }
    if (setIfDifferent(extra, "gateway_restart_notification", false)) changed = true;
    if (name === "slack" && setIfDifferent(extra, "strict_mention", true)) changed = true;
    block.extra = extra;
    const chatId = homes[name];
    if (chatId) {
      const label = name === "joshu_inbox" ? "Owner inbox" : name === "joshu_email" ? "Owner email" : "Owner";
      if (setIfDifferent(block, "home_channel", { platform: name, chat_id: chatId, name: label })) changed = true;
    }
    platforms[name] = block;
  }
  config.platforms = platforms;
  return changed;
}

/**
 * Global `config.toolsets` includes product toolsets, but platform tool resolution
 * uses `platform_toolsets.api_server` — default `hermes-api-server` alone omits
 * native `kanban_*`, `desktop_open`, and `app_gui_action`. Pin them on interactive platforms.
 */
export function syncInteractivePlatformKanbanToolsets(
  config: ConfigRecord,
  browserAgent = true,
): boolean {
  const platformToolsets = asRecord(config.platform_toolsets);
  let changed = false;
  // A box on Browser Use Cloud has no local browser agent (change worker-browsers): `browserAgent`
  // is false there, and the toolset of the plugin leaves the platforms.
  const required = [
    "kanban",
    "joshu-desktop",
    "joshu-app-gui",
    "joshu-browser-handoff",
    ...(browserAgent ? ["joshu-browser-agent"] : []),
    "joshu-research",
    SKILL_HARNESS_PLUGIN,
    PUBLIC_APPS_PLUGIN,
  ];
  for (const platform of INTERACTIVE_HERMES_PLATFORMS) {
    const existing = asStringArray(platformToolsets[platform]);
    // The last30days app is gone (change research-reports); Research reports replace it.
    const desired = (existing.length > 0 ? [...existing] : ["hermes-api-server"]).filter(
      (name) =>
        name !== RETIRED_LAST30DAYS_PLUGIN &&
        name !== REALTIME_GOALS_PLUGIN &&
        !(!browserAgent && name === "joshu-browser-agent"),
    );
    for (const name of required) {
      if (!desired.includes(name)) desired.push(name);
    }
    if (JSON.stringify(existing) !== JSON.stringify(desired)) {
      platformToolsets[platform] = desired;
      changed = true;
    }
  }
  if (changed) {
    config.platform_toolsets = platformToolsets;
  }
  return changed;
}

/** Drop legacy platform_toolsets.sms (SMS now uses the same api_server surface as jChat). */
function removeLegacySmsPlatformToolsets(config: ConfigRecord): boolean {
  const platformToolsets = asRecord(config.platform_toolsets);
  if (!("sms" in platformToolsets)) return false;
  delete platformToolsets.sms;
  config.platform_toolsets = platformToolsets;
  return true;
}

/**
 * Joshu owns inbound SMS via twilioSmsGateway.ts → api_server. Disable Hermes'
 * native SMS platform (separate Twilio webhook on SMS_WEBHOOK_URL) so admin
 * does not show "Refusing to start: SMS_WEBHOOK_URL is required".
 */
function syncJoshuDisableHermesNativeSmsPlatform(config: ConfigRecord): boolean {
  const platforms = asRecord(config.platforms);
  const sms = asRecord(platforms.sms);
  if (sms.enabled !== false) {
    sms.enabled = false;
    platforms.sms = sms;
    config.platforms = platforms;
    return true;
  }
  return false;
}

/** Hermes bundled backend plugin for Exa (`plugins/web/exa/`, manifest name `web-exa`). */
const HERMES_WEB_EXA_PLUGIN_KEYS = ["web-exa", "web/exa"] as const;

/**
 * Ensure the Exa web provider plugin stays loadable when fleet ships EXA_API_KEY.
 * Bundled web backends auto-load unless listed in plugins.disabled — clear that and
 * opt in explicitly (Hermes web-search docs / `hermes plugins enable web-exa`).
 */
function syncExaWebHermesPlugin(config: ConfigRecord): boolean {
  let changed = false;
  const plugins = asRecord(config.plugins);
  const disabled = asStringArray(plugins.disabled);
  const enabled = asStringArray(plugins.enabled);
  const nextDisabled = disabled.filter(
    (name) => !HERMES_WEB_EXA_PLUGIN_KEYS.includes(name as (typeof HERMES_WEB_EXA_PLUGIN_KEYS)[number]),
  );
  if (nextDisabled.length !== disabled.length) {
    plugins.disabled = nextDisabled;
    changed = true;
  }
  if (!enabled.includes("web-exa")) {
    enabled.push("web-exa");
    changed = true;
  }
  if (changed) {
    plugins.enabled = enabled;
    config.plugins = plugins;
  }
  return changed;
}

/** Joshu web backend plugin for You.com (`.hermes/plugins/joshu-web-you/`), provider name `you`. */
export const HERMES_WEB_YOU_PLUGIN = "joshu-web-you";

/**
 * Set the web backend of Hermes (change you-web-provider): `you` when the box can reach You.com,
 * or else `exa` with an Exa key. With both, the Exa backend stays enabled, because plugin
 * joshu-web-you calls it when the Joshu API does not answer. With neither, the config is not
 * changed. Returns true when the config changed.
 */
export function applyWebBackend(config: ConfigRecord, keys: { you: boolean; exa: string }): boolean {
  const backend = keys.you ? "you" : keys.exa ? "exa" : "";
  if (!backend) return false;
  let changed = false;
  const web = asRecord(config.web);
  if (web.backend !== backend) {
    web.backend = backend;
    changed = true;
  }
  // Clear per-capability overrides, so search and extract both use the backend.
  for (const key of ["search_backend", "extract_backend"] as const) {
    if (web[key] != null && web[key] !== "" && web[key] !== backend) {
      delete web[key];
      changed = true;
    }
  }
  config.web = web;
  if (keys.exa && syncExaWebHermesPlugin(config)) changed = true;
  if (keys.you) {
    const plugins = asRecord(config.plugins);
    const disabled = asStringArray(plugins.disabled);
    const enabled = asStringArray(plugins.enabled);
    if (disabled.includes(HERMES_WEB_YOU_PLUGIN)) {
      plugins.disabled = disabled.filter((name) => name !== HERMES_WEB_YOU_PLUGIN);
      changed = true;
    }
    if (!enabled.includes(HERMES_WEB_YOU_PLUGIN)) {
      enabled.push(HERMES_WEB_YOU_PLUGIN);
      plugins.enabled = enabled;
      changed = true;
    }
    config.plugins = plugins;
  }
  return changed;
}

function envString(name: string, fallback = ""): string {
  const value = process.env[name]?.trim();
  return value || fallback;
}

/** Langfuse Users view id: explicit env, else box slug from CUSTOMER_DOMAIN (VPS). */
function resolveLangfuseUserId(): string {
  const explicit = envString("HERMES_LANGFUSE_USER_ID");
  if (explicit) return explicit;
  const domain = envString("CUSTOMER_DOMAIN");
  if (!domain) return "";
  const suffix = envString("CUSTOMER_DOMAIN_SUFFIX", "box.joshu.me").replace(/^\.+|\.+$/g, "");
  const hostSuffix = `.${suffix}`;
  if (domain.endsWith(hostSuffix)) {
    return domain.slice(0, -hostSuffix.length);
  }
  const dot = domain.indexOf(".");
  return dot > 0 ? domain.slice(0, dot) : domain;
}

/** Read a secret from process env, then from synced ~/.hermes/.env. */
function resolveHermesHomeSecret(key: string): string {
  const fromEnv = envString(key);
  if (fromEnv) return fromEnv;
  const envPath = path.join(getHermesHome(), ".env");
  try {
    const prefix = `${key}=`;
    for (const line of readFileSync(envPath, "utf8").split("\n")) {
      if (line.startsWith(prefix)) {
        const value = line.slice(prefix.length).trim();
        if (value) return value;
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(`[hermes-api] could not read ${envPath} for ${key}: ${(err as Error).message}`);
    }
  }
  return "";
}

/** Joshu may start before compose env_file is visible; fall back to synced ~/.hermes/.env. */
function resolveAnthropicApiKey(): string {
  return resolveHermesHomeSecret("ANTHROPIC_API_KEY");
}

function resolveOpenRouterApiKey(projectRoot = process.cwd()): string {
  const fromBox = resolveBoxSecret("OPENROUTER_API_KEY", projectRoot);
  if (fromBox) return fromBox;
  return resolveHermesHomeSecret("OPENROUTER_API_KEY");
}

function parseEnvBoolean(name: string, fallback: boolean): boolean {
  const value = process.env[name]?.trim().toLowerCase();
  if (!value) return fallback;
  if (["1", "true", "yes", "on"].includes(value)) return true;
  if (["0", "false", "no", "off"].includes(value)) return false;
  return fallback;
}

function parseToolsets(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (Array.isArray(parsed)) return parsed.filter((item): item is string => typeof item === "string");
    } catch {
      return [value.trim()];
    }
  }
  return [];
}

/**
 * The config of the Hindsight plugin (`$HERMES_HOME/hindsight/config.json`). Mode `local_external`
 * makes the plugin use the Hindsight server of the box and start no server of its own. A Kanban
 * worker neither recalls by itself nor saves (change kanban-worker-recall), and a Hermes cron job
 * neither recalls by itself nor saves. The recall status line stays out of owner replies (spec
 * hindsight-memory, change hermes-v0234-upgrade, design.md decision 4).
 */
export function buildHindsightConfig(): ConfigRecord {
  const config: ConfigRecord = {
    mode: "local_external",
    api_url: envString("HINDSIGHT_API_URL", "http://127.0.0.1:8888"),
    bank_id: envString("HINDSIGHT_BANK_ID", "joshu"),
    recall_budget: envString("HINDSIGHT_RECALL_BUDGET", envString("HINDSIGHT_BUDGET", "mid")),
    memory_mode: envString("HINDSIGHT_MEMORY_MODE", "hybrid"),
    auto_recall: parseEnvBoolean("HINDSIGHT_AUTO_RECALL", true),
    auto_retain: parseEnvBoolean("HINDSIGHT_AUTO_RETAIN", true),
    retain_async: parseEnvBoolean("HINDSIGHT_RETAIN_ASYNC", true),
    retain_context: envString("HINDSIGHT_RETAIN_CONTEXT", "conversation between Hermes Agent and the User in Joshu"),
    retain_source: envString("HINDSIGHT_RETAIN_SOURCE", "joshu"),
    retain_kanban: parseEnvBoolean("HINDSIGHT_RETAIN_KANBAN", false),
    recall_cron: parseEnvBoolean("HINDSIGHT_RECALL_CRON", false),
    retain_cron: parseEnvBoolean("HINDSIGHT_RETAIN_CRON", false),
    recall_indicator: false,
  };

  const optionalEnv: Array<[string, string]> = [
    ["bank_id_template", "HINDSIGHT_BANK_ID_TEMPLATE"],
    ["retain_tags", "HINDSIGHT_RETAIN_TAGS"],
    ["recall_tags", "HINDSIGHT_RECALL_TAGS"],
    ["recall_tags_match", "HINDSIGHT_RECALL_TAGS_MATCH"],
    ["recall_prefetch_method", "HINDSIGHT_RECALL_PREFETCH_METHOD"],
    ["recall_max_tokens", "HINDSIGHT_RECALL_MAX_TOKENS"],
    ["recall_max_input_chars", "HINDSIGHT_RECALL_MAX_INPUT_CHARS"],
  ];

  for (const [key, envName] of optionalEnv) {
    const value = envString(envName);
    if (value) config[key] = /^\d+$/.test(value) ? Number(value) : value;
  }

  // A Kanban worker gets no automatic recall (change kanban-worker-recall). The plugin uses the
  // first 800 characters of the first message as the recall query, and for a worker those are the
  // text of the preloaded skill, not the task. The worker can still call `hindsight_recall`, and
  // HERMES.md tells it when. The plugin names the Hermes platform of a worker `kanban`.
  if (!parseEnvBoolean("HINDSIGHT_RECALL_KANBAN", false)) {
    config.chats = { kanban: { auto_recall: false } };
  }

  return config;
}

interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

export interface StartRunParams {
  prompt: string;
  initialUrl?: string;
  currentUrl?: string;
  browserObservation?: string;
  conversationId?: string;
  browserUrlChanged?: boolean;
}

export type HermesChatContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export interface HermesChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | HermesChatContentPart[];
  /** Required for role=tool result messages in multi-turn frontend tool loops. */
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
}

export interface HermesChatToolEvent {
  tool: string;
  emoji?: string;
  label?: string;
  toolCallId?: string;
  status?: "running" | "completed";
  raw?: unknown;
}

export interface StreamHermesChatParams {
  sessionId: string;
  /** Override Hermes session key prefix (default joshu-hermes-chat). */
  sessionKey?: string;
  messages: HermesChatMessage[];
  model?: string;
  signal?: AbortSignal;
  /** CopilotKit frontend tools — passed to the LLM; executed client-side only. */
  clientTools?: Array<{
    type: "function";
    function: { name: string; description: string; parameters: Record<string, unknown> };
  }>;
  /** Names of client-side tools (skip Hermes MCP progress events for these). */
  clientToolNames?: Set<string>;
}

export interface HermesClientToolCallEvent {
  toolCallId: string;
  toolCallName: string;
  /** Incremental JSON args chunk (phase args) or full args (phase end). */
  argumentsDelta?: string;
  phase: "start" | "args" | "end";
}

export interface StreamHermesChatCallbacks {
  onSession?: (sessionId: string) => void;
  onDelta?: (text: string) => void;
  onReasoning?: (text: string) => void;
  onTool?: (event: HermesChatToolEvent) => void;
  /** OpenAI stream tool_calls for CopilotKit frontend tools (not executed server-side). */
  onClientToolCall?: (event: HermesClientToolCallEvent) => void;
}

export type BrowserSyncMessageLevel = "light" | "full";

/** Inject before Hermes Chat turns so the model sees the live page of the shared browser, not stale tool history. */
export function buildBrowserSyncSystemMessage(params: {
  level: BrowserSyncMessageLevel;
  currentUrl?: string;
  title?: string;
  browserObservation?: string;
  priorUrl?: string;
}): HermesChatMessage {
  const currentPage = params.currentUrl || "unknown";
  const title = params.title?.trim();

  if (params.level === "light") {
    const lines = [
      "Shared browser tab (the human may have changed it in jWeb since your last turn):",
      title ? `${currentPage} — ${title}` : currentPage,
      "Browser tool output in chat history may be stale. Call browser snapshot/observe before acting on page content.",
    ];
    if (params.priorUrl && params.priorUrl !== currentPage) {
      lines.push(`URL changed since last Joshu sync (was ${params.priorUrl}).`);
    }
    return { role: "system", content: lines.join("\n") };
  }

  const lines = [
    "IMPORTANT: The human may have changed the shared browser through jWeb since your previous turn.",
    "Treat the live browser observation below as authoritative. Older browser tool outputs in chat history may be stale.",
    "Before browser actions, snapshot/observe the shared tab again — do not rely on prior-turn browser tool output.",
    title ? `Current shared browser tab: ${currentPage} — ${title}` : `Current shared browser tab URL: ${currentPage}`,
  ];
  if (params.priorUrl && params.priorUrl !== currentPage) {
    lines.push(`Note: URL changed since the last Joshu sync (was ${params.priorUrl}).`);
  }
  const observation = params.browserObservation?.trim();
  if (observation) {
    lines.push(
      "",
      "Live browser observation captured immediately before this message:",
      "```",
      observation.slice(0, MAX_OBSERVATION_CHARS),
      observation.length > MAX_OBSERVATION_CHARS ? "\n[Snapshot truncated by HITL host]" : "",
      "```",
    );
  } else {
    lines.push("", "No live snapshot was captured. Call browser snapshot on the shared tab before relying on page content.");
  }
  return { role: "system", content: lines.join("\n") };
}

/** System messages injected before each Joshu-hosted Hermes chat turn (owner clock + optional browser). */
export function buildTurnSystemMessages(
  projectRoot: string,
  options?: { browser?: HermesChatMessage | null; now?: Date },
): HermesChatMessage[] {
  const messages: HermesChatMessage[] = [buildOwnerTimeSystemMessage(projectRoot, options?.now)];
  if (options?.browser) messages.push(options.browser);
  return messages;
}

function composePrompt(params: StartRunParams): string {
  const currentPage = params.currentUrl || params.initialUrl || "unknown";
  const observation = params.browserObservation?.trim();
  const lines = [
    "IMPORTANT: The human may have changed the browser through jWeb since your previous turn.",
    "Treat the live browser observation below as authoritative. Older browser snapshots or tool outputs in chat history may be stale.",
    "If you need to verify page content, call a browser snapshot/observe tool on the shared tab before answering — do not rely on prior-turn browser tool output.",
    `Current shared browser tab URL reported by the host: ${currentPage}`,
    "",
  ];

  if (params.browserUrlChanged) {
    lines.push(
      "The browser URL changed since the last Joshu prompt. Prior browser tool results in conversation history are for an older page.",
      "",
    );
  }

  if (observation) {
    lines.push(
      "Authoritative live browser observation captured immediately before this prompt:",
      "```",
      observation.slice(0, MAX_OBSERVATION_CHARS),
      observation.length > MAX_OBSERVATION_CHARS ? "\n[Snapshot truncated by HITL host]" : "",
      "```",
      "",
    );
  } else {
    lines.push("No host snapshot was available. Inspect the current shared browser tab before relying on browser state.", "");
  }

  lines.push("User request:", params.prompt);
  return lines.join("\n");
}

/** A busy gateway defers automatic restarts at most this long. */
const GATEWAY_RESTART_MAX_DEFER_MS = 10 * 60_000;
/** A gateway start on a slow box takes minutes (plugins, MCP servers), so Joshu waits this long for it. */
const GATEWAY_START_MAX_MS = 180_000;
/** How long a started gateway may have no api_server port before Joshu calls the bind failed. */
const GATEWAY_BIND_GRACE_MS = 10_000;
/**
 * How long a stopped gateway may still run after Hermes removed its PID record. Hermes removes the record as the last
 * step of the stop, after the drain and the close of its session database. `--replace` of Hermes gives the same 10 s.
 */
const GATEWAY_EXIT_GRACE_MS = 10_000;
/** How long a gateway that still has its PID record may take to stop. Hermes ends itself after its drain limit plus 60 s. */
const GATEWAY_DRAIN_MAX_MS = 250_000;

export class HermesApiRunner extends EventEmitter {
  private readonly runs = new Map<string, RunRecord>();
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly histories = new Map<string, ChatMessage[]>();
  private gateway?: ChildProcessByStdio<null, Readable, Readable>;
  private lastSessionId?: string;
  private lastBrowserUrl?: string;
  private lastCamofoxUserId?: string;
  private learningBootstrapPromise?: Promise<void>;
  private appSkillsSyncPromise?: Promise<void>;
  private workspaceScopeLogged = false;
  private syncedLangfuseUserId = "";
  private mcpGatewayWatchdogTimer: ReturnType<typeof setInterval> | null = null;
  private ingressSweepTimer: ReturnType<typeof setInterval> | null = null;
  private gatewayMcpReloadPending = false;
  private mcpGatewayReloadInFlight = false;
  private gatewayReviveInFlight = false;
  /** Number of `hermes gateway run` processes this Joshu API started. */
  private gatewayStartCount = 0;
  /** Hermes turns this process has in flight (chat, SMS, jobs, Responses runs). */
  private inFlightTurns = 0;
  /** Other reasons not to restart the gateway now (e.g. the owner is on a live call). */
  private readonly gatewayBusyProbes: Array<() => Promise<string | undefined>> = [];
  /** When a busy gateway first deferred a restart (0 = not deferring). */
  private restartDeferredSince = 0;
  private ensureApiServerWait: Promise<{ ok: true }> | null = null;
  /** The stop of the gateway that runs now. No start may happen before it is done. */
  private gatewayStop: Promise<void> | null = null;
  private gatewayAutoStart: boolean;

  constructor(
    private readonly opts: {
      binary: string;
      /** CDP address of local Chromium. Leave it empty on Browser Use Cloud. */
      cdpUrl?: string;
      /**
       * Browser provider of Hermes (`browser.cloud_provider`). Browser Use Cloud sets
       * JOSHU_BROWSER_PROVIDER, and Hermes then gets no CDP address (change worker-browsers).
       */
      browserProvider?: string;
      apiBaseUrl: string;
      apiKey: string;
      autoStartGateway: boolean;
    },
  ) {
    super();
    this.gatewayAutoStart = opts.autoStartGateway;
  }

  isAutoStartGateway(): boolean {
    return this.gatewayAutoStart;
  }

  getRun(id: string): RunRecord | undefined {
    return this.runs.get(id);
  }

  listRuns(): RunRecord[] {
    return Array.from(this.runs.values()).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  }

  getActiveSessionId(): string | undefined {
    return this.lastSessionId;
  }

  getLastBrowserUrl(): string | undefined {
    return this.lastBrowserUrl;
  }

  getLastCamofoxUserId(): string | undefined {
    return this.lastCamofoxUserId;
  }

  rememberBrowserTarget(url: string, camofoxUserId?: string): void {
    this.lastBrowserUrl = url;
    this.lastCamofoxUserId = camofoxUserId || this.lastCamofoxUserId;
  }

  async probe(): Promise<{ available: boolean; version?: string; error?: string }> {
    try {
      const { stdout } = await execFile(this.opts.binary, ["--version"], { timeout: 5_000 });
      if (!this.gatewayAutoStart) {
        const running = await this.health();
        return {
          available: running,
          version: `${stdout.trim()}\nAPI: ${running ? "ready" : "stopped"}`,
          error: running ? undefined : "Hermes gateway is stopped",
        };
      }
      const api = await this.ensureApiServer().catch((err: Error) => ({ ok: false as const, error: err.message }));
      return {
        available: api.ok,
        version: `${stdout.trim()}\nAPI: ${api.ok ? "ready" : "unavailable"}`,
        error: api.ok ? undefined : api.error,
      };
    } catch (err) {
      return { available: false, error: (err as Error).message };
    }
  }

  async ensureGatewayReady(): Promise<void> {
    await this.ensureApiServer();
  }

  /**
   * VPS boot: vps-start starts connectors MCP after Joshu listens. Call only after
   * connectors/composio health checks pass so Hermes gets the full MCP tool catalog.
   */
  async prepareGatewayAfterMcpBoot(): Promise<void> {
    // vps-start already wait_for_mcp_http_health'd; confirm quickly then start gateway once.
    let mcpReady = await waitForJoshuMcpDependencies({ attempts: 20, intervalMs: 500 });
    if (!mcpReady.allReady) {
      console.warn("[hermes-api] MCP boot confirm missed; retrying before Hermes gateway start");
      mcpReady = await waitForJoshuMcpDependencies({ attempts: 40, intervalMs: 500 });
    }
    if (!mcpReady.allReady) {
      this.gatewayMcpReloadPending = true;
      throw new Error("MCP HTTP dependencies not healthy after boot wait");
    }
    this.startMcpGatewayWatchdog();
    if (await this.health()) {
      // Stays pending; the watchdog restarts the gateway once it is idle.
      if (await this.deferGatewayRestartIfBusy("MCP boot")) {
        this.gatewayMcpReloadPending = true;
        return;
      }
      console.log("[hermes-api] restarting Hermes gateway after MCP boot for full tool catalog");
      await this.stopGateway();
    }
    this.gatewayMcpReloadPending = false;
    await this.ensureApiServer();
  }

  /** Health checks only — does not start or restart the gateway (avoids 180s health hangs). */
  async probeGatewayHealth(): Promise<boolean> {
    return this.health();
  }

  async getGatewayStatus(): Promise<{ running: boolean; autoStart: boolean }> {
    return {
      running: await this.health(),
      autoStart: this.gatewayAutoStart,
    };
  }

  /** Start or stop the Hermes gateway and update the in-process auto-start flag. */
  async setGatewayEnabled(enabled: boolean): Promise<{ running: boolean; autoStart: boolean }> {
    this.gatewayAutoStart = enabled;
    if (enabled) {
      this.startMcpGatewayWatchdog();
      await this.ensureApiServer();
    } else {
      await this.stopGateway();
    }
    return this.getGatewayStatus();
  }

  async streamHermesChat(
    params: StreamHermesChatParams,
    callbacks: StreamHermesChatCallbacks,
  ): Promise<{ sessionId?: string; finalText: string }> {
    await this.ensureApiServer();

    const controller = new AbortController();
    const abort = (): void => controller.abort();
    params.signal?.addEventListener("abort", abort, { once: true });
    this.inFlightTurns += 1;

    try {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${this.opts.apiKey}`,
        "Content-Type": "application/json",
      };

      if (params.sessionId) {
        headers["X-Hermes-Session-Id"] = params.sessionId;
        headers["X-Hermes-Session-Key"] =
          params.sessionKey ?? `joshu-hermes-chat:${params.sessionId}`;
      }

      const res = await fetch(`${this.opts.apiBaseUrl.replace(/\/+$/, "")}/v1/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: params.model?.trim() || getJoshuHermesModel(),
          messages: params.messages,
          stream: true,
          ...(params.clientTools?.length ? { tools: params.clientTools, tool_choice: "auto" } : {}),
        }),
        signal: controller.signal,
      });

      if (!res.ok || !res.body) {
        throw new Error(`Hermes chat request failed: ${res.status} ${await res.text().catch(() => "")}`);
      }

      const responseSessionId = res.headers.get("x-hermes-session-id") ?? undefined;
      if (responseSessionId) {
        this.lastSessionId = responseSessionId;
        callbacks.onSession?.(responseSessionId);
      }

      const finalText = await this.readChatCompletionStream(res.body, callbacks, params.clientToolNames);
      return { sessionId: responseSessionId, finalText };
    } finally {
      this.inFlightTurns = Math.max(0, this.inFlightTurns - 1);
      params.signal?.removeEventListener("abort", abort);
    }
  }

  startRun(params: StartRunParams): RunRecord {
    const id = randomUUID();
    const record: RunRecord = {
      id,
      prompt: params.prompt,
      initialUrl: params.initialUrl,
      sessionId: this.lastSessionId,
      status: "pending",
      startedAt: new Date().toISOString(),
      events: [],
    };
    this.runs.set(id, record);
    this.markStatus(record, "running");
    this.pushEvent(record, "system", "Hermes /v1/responses stream started");
    this.runResponsesApi(record, params).catch((err: Error) => {
      if (record.status === "cancelled") return;
      this.pushEvent(record, "stderr", err.message);
      record.endedAt = new Date().toISOString();
      this.markStatus(record, "failed");
    });
    return record;
  }

  cancelRun(id: string): boolean {
    const record = this.runs.get(id);
    if (!record || record.status !== "running") return false;
    this.activeControllers.get(id)?.abort();
    this.pushEvent(record, "system", "Cancelled Hermes API response stream.");
    record.endedAt = new Date().toISOString();
    this.markStatus(record, "cancelled");
    return true;
  }

  async reset(): Promise<void> {
    for (const controller of this.activeControllers.values()) controller.abort();
    this.activeControllers.clear();
    this.histories.clear();
    this.lastSessionId = undefined;
    // Drop in-flight Hermes sessions, then bring :8642 back. jWeb browser restart
    // and "forget session" both POST /api/hermes/reset; leaving the daemon down
    // made a fleet box's chat/Slack/phone dead for hours (2026-08-22). Instance health
    // only probes — it will not respawn the gateway.
    this.gatewayReviveInFlight = true;
    try {
      await this.stopOwnedGatewayProcess();
      await this.ensureGatewayAfterStop("reset");
    } finally {
      this.gatewayReviveInFlight = false;
    }
  }

  /**
   * Rewrite Hermes config.yaml (MCP / toolsets) then reload the gateway in the background.
   * Use this from Connectors UI actions — awaiting reset() blocks HTTP for a full gateway boot.
   */
  async applyConfigAndReloadGatewayInBackground(reason: string): Promise<void> {
    await this.ensureJoshuHermesConfig();
    this.scheduleGatewayMcpReload(reason);
  }

  /**
   * Like applyConfigAndReloadGatewayInBackground, but resolves when a new
   * Hermes gateway process answers /health, so the gateway has the new env
   * (for example new Slack tokens). The restart keeps the busy wait: it waits
   * while cron runs, Hermes turns, or live calls are in flight
   * (GATEWAY_RESTART_MAX_DEFER_MS). `onWaiting` gets the busy reason once.
   * Resolves `{ restarted: false }` when gateway auto-start is off or at the timeout.
   */
  async applyConfigAndAwaitGatewayRestart(
    reason: string,
    opts: { timeoutMs?: number; pollMs?: number; onWaiting?: (busyReason: string) => void } = {},
  ): Promise<{ restarted: boolean }> {
    const since = this.gatewayStartCount;
    await this.applyConfigAndReloadGatewayInBackground(reason);
    const deadline = Date.now() + (opts.timeoutMs ?? GATEWAY_RESTART_MAX_DEFER_MS + 5 * 60_000);
    let toldWaiting = false;
    while (Date.now() < deadline) {
      if (!this.gatewayAutoStart) return { restarted: false };
      if (this.gatewayStartCount > since && (await this.health())) return { restarted: true };
      if (!toldWaiting && opts.onWaiting) {
        const busy = (await hasActiveCronExecutions(getHermesHome()))
          ? "a Hermes cron job is running"
          : await this.gatewayBusyReason();
        if (busy) {
          toldWaiting = true;
          opts.onWaiting(busy);
        }
      }
      await new Promise((resolve) => setTimeout(resolve, opts.pollMs ?? 2_000));
    }
    console.warn(`[hermes-api] gateway restart (${reason}) did not finish before the wait timeout`);
    return { restarted: false };
  }

  /** Fire-and-forget gateway restart after config is already on disk. */
  scheduleGatewayMcpReload(reason: string): void {
    this.gatewayMcpReloadPending = true;
    if (this.mcpGatewayReloadInFlight || this.gatewayReviveInFlight) return;
    void this.reloadGatewayForPendingMcp(reason).catch((err: Error) => {
      console.warn(`[hermes-api] background gateway reload (${reason}): ${err.message}`);
    });
  }

  private async reloadGatewayForPendingMcp(reason: string): Promise<void> {
    if (!this.gatewayAutoStart) {
      this.gatewayMcpReloadPending = false;
      return;
    }
    if (this.mcpGatewayReloadInFlight) return;
    // Stays pending; the watchdog retries once the gateway is idle.
    if (await this.deferGatewayRestartIfBusy(reason)) return;

    this.mcpGatewayReloadInFlight = true;
    try {
      const ownsGateway = this.gatewayRuns();
      const gatewayUp = ownsGateway || (await this.health());
      if (!gatewayUp) {
        this.gatewayMcpReloadPending = false;
        return;
      }
      console.log(`[hermes-api] ${reason}; restarting Hermes gateway to apply config`);
      await this.stopGateway();
      this.gatewayMcpReloadPending = false;
      await this.ensureApiServer();
    } finally {
      this.mcpGatewayReloadInFlight = false;
    }
  }

  /**
   * Restart gateway so Slack/Telegram messaging env in ~/.hermes/.env is picked up.
   * No-op start when gateway auto-start is disabled.
   */
  async restartGateway(projectRoot = process.cwd()): Promise<{ running: boolean; autoStart: boolean }> {
    await syncHermesMessagingEnv(projectRoot);
    if (await this.deferGatewayRestartIfCronActive("explicit restartGateway")) {
      return this.getGatewayStatus();
    }
    await this.stopOwnedGatewayProcess();
    if (!this.gatewayAutoStart) {
      return this.getGatewayStatus();
    }
    await this.ensureApiServer();
    return this.getGatewayStatus();
  }

  private async runResponsesApi(record: RunRecord, params: StartRunParams): Promise<void> {
    await this.ensureApiServer();
    const controller = new AbortController();
    const historyKey = params.conversationId || "hitl-camofox";
    const conversationHistory = this.histories.get(historyKey) ?? [];
    this.activeControllers.set(record.id, controller);
    this.inFlightTurns += 1;

    try {
      const res = await fetch(`${this.opts.apiBaseUrl.replace(/\/+$/, "")}/v1/responses`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.opts.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "hermes-agent",
          input: composePrompt(params),
          conversation_history: conversationHistory,
          store: false,
          stream: true,
          instructions: "You are driving a human-in-the-loop shared browser. The human may also interact through jWeb. Use browser tools when useful.",
        }),
        signal: controller.signal,
      });

      if (!res.ok || !res.body) throw new Error(`Hermes API request failed: ${res.status} ${await res.text().catch(() => "")}`);
      const hermesSessionId = res.headers.get("x-hermes-session-id");
      if (hermesSessionId) {
        this.lastSessionId = hermesSessionId;
        record.sessionId = hermesSessionId;
      }
      await this.readResponsesStream(record, res.body);
      if (record.status === "succeeded" && record.finalResponse) {
        this.rememberHistory(historyKey, params.prompt, record.finalResponse);
      }
    } finally {
      this.inFlightTurns = Math.max(0, this.inFlightTurns - 1);
      this.activeControllers.delete(record.id);
    }
  }

  private rememberHistory(key: string, userPrompt: string, assistantResponse: string): void {
    const next: ChatMessage[] = [
      ...(this.histories.get(key) ?? []),
      { role: "user", content: userPrompt },
      { role: "assistant", content: assistantResponse },
    ];
    this.histories.set(key, next.slice(-MAX_HISTORY_MESSAGES));
  }

  private async readResponsesStream(record: RunRecord, body: ReadableStream<Uint8Array>): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let eventName = "message";
    let finalText = "";

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buffer.indexOf("\n\n")) >= 0) {
        const raw = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        let data = "";
        for (const line of raw.split(/\r?\n/)) {
          if (line.startsWith("event:")) eventName = line.slice(6).trim();
          if (line.startsWith("data:")) data += line.slice(5).trim();
        }
        if (!data || data === "[DONE]") continue;
        const parsed = JSON.parse(data) as Record<string, unknown>;
        if (eventName === "response.output_text.delta" && typeof parsed.delta === "string") {
          finalText += parsed.delta;
          this.pushEvent(record, "stdout", parsed.delta);
        } else if ((eventName === "response.output_item.added" || eventName === "response.output_item.done") && typeof parsed.item === "object" && parsed.item) {
          const item = parsed.item as { type?: string; name?: string; arguments?: string };
          if (item.type === "function_call") this.pushEvent(record, "system", `tool ${item.name ?? "function_call"} ${item.arguments ?? ""}`.trim());
        } else if (eventName === "response.completed") {
          record.finalResponse = finalText;
          record.endedAt = new Date().toISOString();
          this.markStatus(record, "succeeded");
        } else if (eventName === "response.failed") {
          record.finalResponse = finalText || "Hermes API response failed.";
          record.endedAt = new Date().toISOString();
          this.markStatus(record, "failed");
        }
        eventName = "message";
      }
    }

    if (record.status === "running") {
      record.finalResponse = finalText;
      record.endedAt = new Date().toISOString();
      this.markStatus(record, "succeeded");
    }
  }

  private async readChatCompletionStream(
    body: ReadableStream<Uint8Array>,
    callbacks: StreamHermesChatCallbacks,
    clientToolNames?: Set<string>,
  ): Promise<string> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let finalText = "";
    const pendingToolCalls = new Map<
      number,
      { id: string; name: string; arguments: string; started: boolean; ended: boolean }
    >();

    const flushClientToolEnd = (pending: {
      id: string;
      name: string;
      arguments: string;
      started: boolean;
      ended: boolean;
    }): void => {
      if (pending.ended || !pending.started) return;
      pending.ended = true;
      callbacks.onClientToolCall?.({
        toolCallId: pending.id,
        toolCallName: pending.name,
        argumentsDelta: pending.arguments,
        phase: "end",
      });
    };

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let idx: number;
      while ((idx = buffer.indexOf("\n\n")) >= 0) {
        const raw = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const event = this.parseSseEvent(raw);
        if (!event.data || event.data === "[DONE]") continue;

        if (event.name === "hermes.tool.progress" || event.name === "claude.tool.progress") {
          const parsed = this.parseJson(event.data);
          if (parsed && typeof parsed === "object") {
            const normalized = this.normalizeToolEvent(parsed as Record<string, unknown>);
            const shortName = normalized.tool.replace(/^.*\./, "");
            if (clientToolNames?.has(normalized.tool) || clientToolNames?.has(shortName)) {
              continue;
            }
            callbacks.onTool?.(normalized);
          }
          continue;
        }

        const parsed = this.parseJson(event.data) as
          | {
              choices?: Array<{
                finish_reason?: string | null;
                delta?: {
                  content?: string | null;
                  reasoning?: string | null;
                  reasoning_content?: string | null;
                  tool_calls?: Array<{
                    index?: number;
                    id?: string;
                    type?: string;
                    function?: { name?: string; arguments?: string };
                  }>;
                };
              }>;
            }
          | undefined;
        const choice = parsed?.choices?.[0];
        const delta = choice?.delta;
        const content = delta?.content || "";
        const reasoning = delta?.reasoning || delta?.reasoning_content || "";
        if (content) {
          finalText += content;
          callbacks.onDelta?.(content);
        } else if (reasoning) {
          callbacks.onReasoning?.(reasoning);
        }

        if (delta?.tool_calls?.length) {
          for (const tc of delta.tool_calls) {
            const index = typeof tc.index === "number" ? tc.index : 0;
            let pending = pendingToolCalls.get(index);
            if (!pending) {
              pending = {
                id: tc.id ?? `call_${index}_${Date.now()}`,
                name: tc.function?.name ?? "",
                arguments: "",
                started: false,
                ended: false,
              };
              pendingToolCalls.set(index, pending);
            }
            if (tc.id) pending.id = tc.id;
            if (tc.function?.name) pending.name = tc.function.name;
            if (tc.function?.arguments) {
              pending.arguments += tc.function.arguments;
              if (!pending.started && pending.name) {
                pending.started = true;
                callbacks.onClientToolCall?.({
                  toolCallId: pending.id,
                  toolCallName: pending.name,
                  phase: "start",
                });
              }
              callbacks.onClientToolCall?.({
                toolCallId: pending.id,
                toolCallName: pending.name,
                argumentsDelta: tc.function.arguments,
                phase: "args",
              });
            } else if (!pending.started && pending.name && tc.id) {
              pending.started = true;
              callbacks.onClientToolCall?.({
                toolCallId: pending.id,
                toolCallName: pending.name,
                phase: "start",
              });
            }
          }
        }

        if (choice?.finish_reason === "tool_calls") {
          for (const pending of pendingToolCalls.values()) {
            flushClientToolEnd(pending);
          }
        }
      }
    }

    for (const pending of pendingToolCalls.values()) {
      flushClientToolEnd(pending);
    }

    return finalText;
  }

  private parseSseEvent(raw: string): { name: string; data: string } {
    let name = "message";
    const dataLines: string[] = [];
    for (const line of raw.split(/\r?\n/)) {
      if (line.startsWith(":")) continue;
      if (line.startsWith("event:")) {
        name = line.slice(6).trim() || "message";
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trim());
      }
    }
    return { name, data: dataLines.join("\n") };
  }

  private parseJson(value: string): unknown | undefined {
    try {
      return JSON.parse(value);
    } catch {
      return undefined;
    }
  }

  private normalizeToolEvent(raw: Record<string, unknown>): HermesChatToolEvent {
    const statusRaw = typeof raw.status === "string" ? raw.status : undefined;
    const status = statusRaw === "running" || statusRaw === "completed" ? statusRaw : undefined;
    return {
      tool: typeof raw.tool === "string" ? raw.tool : typeof raw.name === "string" ? raw.name : "tool",
      emoji: typeof raw.emoji === "string" ? raw.emoji : undefined,
      label: typeof raw.label === "string" ? raw.label : undefined,
      toolCallId: typeof raw.toolCallId === "string" ? raw.toolCallId : typeof raw.tool_call_id === "string" ? raw.tool_call_id : undefined,
      status,
      raw,
    };
  }

  /** Avoid SIGTERM mid-run — cron agent sessions die when the gateway is replaced. */
  private async deferGatewayRestartIfCronActive(reason: string): Promise<boolean> {
    if (!(await hasActiveCronExecutions(getHermesHome()))) return false;
    console.log(`[hermes-api] deferring gateway restart (${reason}) — active cron execution(s)`);
    return true;
  }

  /** Something that must not lose the gateway mid-turn (voice call, SMS job, …). */
  addGatewayBusyProbe(probe: () => Promise<string | undefined>): void {
    this.gatewayBusyProbes.push(probe);
  }

  private async gatewayBusyReason(): Promise<string | undefined> {
    if (this.inFlightTurns > 0) return `${this.inFlightTurns} Hermes turn(s) in flight`;
    // jChat, Telegram, and Slack turns go straight to the gateway, so only the gateway can count them.
    const activeTurns = await readActiveGatewayTurns(getHermesHome());
    if (activeTurns) return `the gateway runs ${activeTurns} turn(s)`;
    for (const probe of this.gatewayBusyProbes) {
      const reason = await probe().catch(() => undefined);
      if (reason) return reason;
    }
    return undefined;
  }

  /**
   * Defer an automatic gateway restart while cron runs, Hermes turns are in
   * flight, or the owner is on a live call — a restart drops api_server for
   * ~45 s (canary box 2026-09-26: five restarts under live turns). The watchdog
   * retries pending reloads every 30 s; after GATEWAY_RESTART_MAX_DEFER_MS the
   * restart goes ahead anyway.
   */
  private async deferGatewayRestartIfBusy(reason: string): Promise<boolean> {
    if (await this.deferGatewayRestartIfCronActive(reason)) return true;
    const busy = await this.gatewayBusyReason();
    if (!busy) {
      this.restartDeferredSince = 0;
      return false;
    }
    const now = Date.now();
    if (!this.restartDeferredSince) this.restartDeferredSince = now;
    if (now - this.restartDeferredSince >= GATEWAY_RESTART_MAX_DEFER_MS) {
      console.warn(
        `[hermes-api] gateway restart (${reason}) deferred ${Math.round((now - this.restartDeferredSince) / 1000)}s while ${busy} — restarting now`,
      );
      this.restartDeferredSince = 0;
      return false;
    }
    console.log(`[hermes-api] deferring gateway restart (${reason}) — ${busy}`);
    return true;
  }

  private async ensureApiServer(): Promise<{ ok: true }> {
    // Concurrent callers (watchdog + POST + chat) must share one boot wait.
    // Otherwise a second call kills a mid-boot gateway (--replace) and can leave
    // telegram/slack up with api_server unbound.
    if (this.ensureApiServerWait) return this.ensureApiServerWait;
    this.ensureApiServerWait = this.ensureApiServerUnlocked().finally(() => {
      this.ensureApiServerWait = null;
    });
    return this.ensureApiServerWait;
  }

  private async ensureApiServerUnlocked(): Promise<{ ok: true }> {
    // A gateway that stops can still answer /health, and it takes no new turn.
    await this.gatewayStop;
    const llmEnvChanged = await syncHermesLlmEnv();
    await this.ensureJoshuHermesConfig();
    if (await this.health()) {
      // Joshu restarted but a prior gateway may still own :8642 with stale env
      // (e.g. Langfuse region). Replace it when this process did not spawn it.
      const ownsGateway = this.gatewayRuns();
      const needsMcpCatalogRefresh = this.gatewayMcpReloadPending;
      if (llmEnvChanged) {
        if (!(await this.deferGatewayRestartIfBusy("LLM env sync"))) {
          console.log("[hermes-api] restarting Hermes gateway with synchronized LLM credentials");
          await this.stopGateway();
        } else {
          // The env is already synced on disk; keep the restart pending so the
          // watchdog applies the new credentials once the gateway is idle.
          this.gatewayMcpReloadPending = true;
          return { ok: true };
        }
      } else if (ownsGateway && !needsMcpCatalogRefresh) {
        return { ok: true };
      } else if (!ownsGateway && !needsMcpCatalogRefresh && !this.gatewayAutoStart) {
        return { ok: true };
      } else if (ownsGateway && needsMcpCatalogRefresh) {
        if (!(await this.deferGatewayRestartIfBusy("MCP catalog refresh"))) {
          console.log("[hermes-api] restarting owned Hermes gateway to refresh MCP tool catalog");
          await this.stopGateway();
        } else {
          // Going on would clear the pending reload without a restart.
          return { ok: true };
        }
      } else if (!ownsGateway && this.gatewayAutoStart) {
        if (!(await this.deferGatewayRestartIfBusy("takeover"))) {
          console.log("[hermes-api] replacing existing Hermes gateway with current process env");
          await this.stopGateway();
        } else {
          return { ok: true };
        }
      }
      await this.releaseStaleGbrainMcp();
    }
    if (!this.gatewayAutoStart) throw new Error("Hermes API server is not running");
    await this.releaseStaleGbrainMcp();
    const mcpReady = await waitForJoshuMcpDependencies();
    if (!mcpReady.allReady) {
      this.gatewayMcpReloadPending = true;
      console.warn(
        "[hermes-api] starting Hermes gateway before all MCP servers are healthy; will reload when connectors MCP is ready",
      );
    } else {
      this.gatewayMcpReloadPending = false;
    }

    if (!this.gatewayRuns() && !(await this.waitForApiPortFree(15_000))) {
      console.warn("[hermes-api] :8642 still busy before gateway start");
    }
    // Keeps a gateway that already runs: one slow health answer is no reason to stop it.
    await this.startGatewayAfterStop();
    let deadline = Date.now() + GATEWAY_START_MAX_MS;
    let unboundSince = 0;
    while (Date.now() < deadline) {
      if (this.gatewayStop) {
        // Another caller stops the gateway that this loop waits for, so the next start gets the full time.
        await this.gatewayStop;
        deadline = Date.now() + GATEWAY_START_MAX_MS;
      }
      if (await this.health()) return { ok: true };
      if (!this.gatewayRuns()) {
        const end = this.gateway?.exitCode ?? this.gateway?.signalCode;
        console.warn(`[hermes-api] Hermes gateway ${this.gateway ? `exited (${end})` : "stopped"}; restarting`);
        await this.releaseStaleGbrainMcp();
        const mcpReady = await waitForJoshuMcpDependencies();
        if (!mcpReady.allReady) this.gatewayMcpReloadPending = true;
        await this.waitForApiPortFree(15_000);
        await this.startGatewayAfterStop();
        unboundSince = 0;
      } else if (await this.gatewayStartedWithoutApiServer()) {
        // Telegram and Slack are up, but the bind of :8642 failed, so jChat stays dead.
        unboundSince ||= Date.now();
        if (Date.now() - unboundSince >= GATEWAY_BIND_GRACE_MS) {
          if (!(await this.replaceGatewayIfIdle("its start finished without the api_server port"))) break;
          unboundSince = 0;
        }
      } else {
        // Still starting, or slow. A stop here would start the whole wait again.
        unboundSince = 0;
      }
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    if (this.gatewayRuns() && !(await this.health())) {
      await this.replaceGatewayIfIdle(`no answer for ${GATEWAY_START_MAX_MS / 1000}s`);
    }
    throw new Error("Timed out waiting for Hermes API server");
  }

  /** The gateway says that its start is finished, but nothing listens on the api_server port. */
  private async gatewayStartedWithoutApiServer(): Promise<boolean> {
    return !(await this.isApiPortInUse()) && (await gatewayStartFinished(getHermesHome()));
  }

  private async replaceGatewayIfIdle(reason: string): Promise<boolean> {
    if (await this.deferGatewayRestartIfBusy(reason)) return false;
    console.warn(`[hermes-api] replacing the Hermes gateway: ${reason}`);
    await this.stopOwnedGatewayProcess();
    await this.waitForApiPortFree(15_000);
    await this.startGatewayAfterStop();
    return true;
  }

  private async health(): Promise<boolean> {
    try {
      const res = await fetch(`${this.opts.apiBaseUrl.replace(/\/+$/, "")}/health`, {
        headers: { Authorization: `Bearer ${this.opts.apiKey}` },
        signal: AbortSignal.timeout(2_000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  /** Start gateway in the background (e.g. when Joshu listens). Does not throw on timeout. */
  warmGatewayInBackground(): void {
    if (!this.gatewayAutoStart) return;
    this.startMcpGatewayWatchdog();
    void this.ensureApiServer().catch((err: Error) => {
      console.warn(`[hermes-api] Hermes gateway warm-up: ${err.message}`);
    });
  }

  /**
   * After hard factory reset: re-seed joshu skills, re-merge skills.disabled, restart gateway.
   * Safe on VPS (HERMES_DIR=/opt/hermes-agent) and local dev (HERMES_BIN walk-up).
   */
  async resyncHermesAfterBoxHardReset(): Promise<void> {
    if (!this.gatewayAutoStart) return;
    this.learningBootstrapPromise = undefined;
    await bootstrapHermesLearning({ seedMode: "overwrite" });
    await this.stopGateway();
    await this.ensureApiServer();
  }

  /** VPS boot: start MCP recovery watchdog without starting the gateway yet. */
  startMcpGatewayWatchdogOnly(): void {
    if (!this.gatewayAutoStart) return;
    this.startMcpGatewayWatchdog();
  }

  /** The MCP supervisor found a new process of an MCP server: the gateway must connect to it again. */
  reloadGatewayAfterMcpRestart(label: string): void {
    if (label !== "connectors MCP" && label !== "composio MCP guard") return;
    this.gatewayMcpReloadPending = true;
    void this.reloadGatewayWhenMcpReady();
  }

  private startMcpGatewayWatchdog(): void {
    if (this.mcpGatewayWatchdogTimer) return;
    this.mcpGatewayWatchdogTimer = setInterval(() => {
      void this.reviveGatewayIfDead();
      void this.reloadGatewayWhenMcpReady();
    }, 30_000);
    this.startIngressSweep();
  }

  /** Archive stale ingress tasks: once now, then every hour (change stale-ingress-sweep). */
  private startIngressSweep(): void {
    if (this.ingressSweepTimer || ingressSweepAgeHours() === 0) return;
    void runIngressSweepOnce();
    this.ingressSweepTimer = setInterval(() => {
      void runIngressSweepOnce();
    }, INGRESS_SWEEP_INTERVAL_SECONDS * 1000);
  }

  /** SIGTERM/pkill must not leave chat down until someone opens jChat status. */
  private async reviveGatewayIfDead(): Promise<void> {
    if (!this.gatewayAutoStart || this.gatewayReviveInFlight || this.gatewayStop) return;
    const ownsGateway = this.gatewayRuns();
    if (ownsGateway || (await this.health())) return;
    this.gatewayReviveInFlight = true;
    try {
      console.warn("[hermes-api] Hermes gateway down; restarting (watchdog)");
      await this.ensureApiServer();
    } catch (err) {
      console.warn(`[hermes-api] gateway watchdog restart failed: ${(err as Error).message}`);
    } finally {
      this.gatewayReviveInFlight = false;
    }
  }

  /**
   * Do a pending reload once the connectors MCP is ready, so Hermes runs tools/list again. A slow or
   * failed health answer never asks for a reload by itself: the MCP supervisor decides from the PID.
   */
  private async reloadGatewayWhenMcpReady(): Promise<void> {
    if (!this.gatewayAutoStart || this.mcpGatewayReloadInFlight || !this.gatewayMcpReloadPending) return;
    if (!(await probeMcpHttpHealth(resolveConnectorsMcpHealthUrl()))) return;

    const ownsGateway = this.gatewayRuns();
    const gatewayUp = ownsGateway || (await this.health());
    if (!gatewayUp) {
      this.gatewayMcpReloadPending = false;
      return;
    }

    if (await this.deferGatewayRestartIfBusy("connectors MCP ready")) return;

    this.mcpGatewayReloadInFlight = true;
    try {
      console.log("[hermes-api] connectors MCP ready; restarting Hermes gateway for full MCP tool catalog");
      await this.stopGateway();
      this.gatewayMcpReloadPending = false;
      await this.ensureApiServer();
    } catch (err) {
      console.warn(`[hermes-api] MCP gateway reload failed: ${(err as Error).message}`);
      this.gatewayMcpReloadPending = true;
    } finally {
      this.mcpGatewayReloadInFlight = false;
    }
  }

  /** Kill legacy Hermes-spawned stdio gbrain proxies only (Joshu owns HTTP MCP). */
  private async releaseStaleGbrainMcp(): Promise<void> {
    try {
      await execFile("pkill", ["-f", "gbrain-mcp-readonly-proxy"], { timeout: 5_000 });
    } catch {
      /* no legacy proxy running */
    }
  }

  /** True while the gateway process that this Joshu API started runs. A process that a signal ended has no exit code. */
  private gatewayRuns(): boolean {
    const gateway = this.gateway;
    return gateway !== undefined && !gateway.killed && gateway.exitCode === null && !gateway.signalCode;
  }

  /**
   * Start the gateway after the stop that runs now. Before the stop is done, the old process counts as a running
   * gateway, so startGateway would start nothing, and the caller would wait for a gateway that nobody started.
   */
  private async startGatewayAfterStop(): Promise<void> {
    while (this.gatewayStop) await this.gatewayStop;
    if (!this.gatewayAutoStart) throw new Error("Hermes API server is not running");
    this.startGateway();
  }

  private startGateway(): void {
    if (this.gatewayRuns()) return;
    const backupFailure = hermesUpgradeBackupFailure();
    if (backupFailure) {
      const message = `Hermes gateway not started: ${backupFailure}`;
      console.error(`[hermes-api] ${message}`);
      throw new Error(message);
    }
    const anthropicKey = resolveAnthropicApiKey();
    const openRouterKey = resolveOpenRouterApiKey();
    const hermesProvider = getJoshuHermesProvider();
    if (hermesProvider === "openrouter" && !openRouterKey) {
      console.warn(
        "[hermes-api] OPENROUTER_API_KEY missing; Hermes gateway will return empty completions. " +
          "Set OPENROUTER_API_KEY in .env or run: hermes config set OPENROUTER_API_KEY sk-or-...",
      );
    } else if (hermesProvider !== "openrouter" && !anthropicKey) {
      console.warn("[hermes-api] ANTHROPIC_API_KEY missing; Hermes gateway will return empty completions");
    }
    const langfuseUserId = resolveLangfuseUserId();
    const gateway = spawn(this.opts.binary, ["gateway", "run", "--replace", "--quiet", "--accept-hooks"], {
      env: {
        // A CDP address in the environment wins over the browser provider of Joshu.
        ...hermesProcessEnv(process.env, this.opts.browserProvider ? HERMES_CDP_ENV_KEYS : []),
        API_SERVER_ENABLED: "true",
        API_SERVER_KEY: this.opts.apiKey,
        ANTHROPIC_API_KEY: anthropicKey,
        OPENROUTER_API_KEY: openRouterKey,
        JOSHU_HERMES_MODEL: getJoshuHermesModel(),
        JOSHU_HERMES_PROVIDER: hermesProvider,
        API_SERVER_HOST: "127.0.0.1",
        API_SERVER_PORT: "8642",
        ...(langfuseUserId ? { HERMES_LANGFUSE_USER_ID: langfuseUserId } : {}),
        ...(this.opts.cdpUrl && !this.opts.browserProvider ? { BROWSER_CDP_URL: this.opts.cdpUrl } : {}),
        // Project plugins live under <repo>/.hermes/plugins. This repo is trusted
        // by the Joshu host, so enable Hermes's opt-in project plugin scanner.
        HERMES_ENABLE_PROJECT_PLUGINS: process.env.HERMES_ENABLE_PROJECT_PLUGINS || "true",
        // The terminal tool inherits this env and runs in the owner's Desktop.
        // Stop Python from leaving __pycache__ folders there.
        PYTHONDONTWRITEBYTECODE: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.gateway = gateway;
    this.gatewayStartCount += 1;
    // Read both output pipes. A pipe without a reader holds approximately 87 KB.
    // When the stdout pipe is full, the next print() in the Hermes gateway blocks,
    // and every later turn stops at "starting API call #N" until a restart.
    // Spec: openspec hermes-gateway (change gateway-stdout-drain).
    gateway.stdout.setEncoding("utf8");
    gateway.stdout.on("data", (chunk) => console.log(`[hermes-api] ${String(chunk).trim()}`));
    gateway.stderr.setEncoding("utf8");
    gateway.stderr.on("data", (chunk) => console.warn(`[hermes-api] ${String(chunk).trim()}`));
  }

  private async ensureJoshuHermesConfig(): Promise<void> {
    const hermesHome = getHermesHome();
    const configPath = path.join(hermesHome, "config.yaml");
    await syncHermesLocaleOverlay(hermesHome).catch((err) => {
      console.warn(`[hermes-api] Hermes locale overlay skipped: ${(err as Error).message}`);
    });
    const hindsightConfigPath = path.join(hermesHome, "hindsight", "config.json");
    const skillDir = path.resolve(process.env.JOSHU_HERMES_SKILLS_DIR || DEFAULT_JOSHU_HERMES_SKILLS_DIR);
    const pluginNames = getConfiguredJoshuPluginNames();

    await mkdir(hermesHome, { recursive: true });

    await migrateHermesUserConfig(hermesHome).catch((err) => {
      console.warn(`[hermes-api] config.user.yaml migration skipped: ${(err as Error).message}`);
    });

    const { managed, recoveredFromCorrupt } = await readManagedHermesConfig(hermesHome);
    let config: ConfigRecord = managed;
    if (recoveredFromCorrupt) {
      console.warn(
        `[hermes-api] corrupt Hermes config at ${configPath}; rebuilding product defaults + config.user.yaml`,
      );
    }

    const skills = asRecord(config.skills);
    const externalDirs = asStringArray(skills.external_dirs);
    let changed = false;
    // Product skills live in $HERMES_HOME/skills/joshu/ (seeded, writable). Drop read-only external_dirs.
    const resolvedSkillDir = path.resolve(skillDir);
    const filteredExternalDirs = externalDirs.filter((d) => path.resolve(d) !== resolvedSkillDir);
    if (JSON.stringify(filteredExternalDirs) !== JSON.stringify(externalDirs)) {
      skills.external_dirs = filteredExternalDirs;
      changed = true;
    }

    // Built-in app GUI skills (whiteboard-gui, jmail-gui, …) must exist under
    // ~/.hermes/skills/apps before skill_view / denylist sync.
    if (!this.appSkillsSyncPromise) {
      this.appSkillsSyncPromise = (async () => {
        try {
          const synced = await syncBundledAppSkillsToHermes(process.cwd());
          if (synced.copiedApps.length) {
            console.log(
              `[hermes-api] synced app skills for ${synced.copiedApps.join(", ")} → ${synced.hermesSkillsRoot}`,
            );
          } else {
            console.warn("[hermes-api] no app skills found: the companion has no instructions for the desktop apps");
          }
        } catch (err) {
          console.warn(`[hermes-api] app skills sync skipped: ${(err as Error).message}`);
        }
      })();
    }
    await this.appSkillsSyncPromise;

    const denylistEnabled = process.env.JOSHU_HERMES_SKILLS_DENYLIST_ENABLED?.trim() !== "false";
    const { disabled: productDisabledRaw, enabled: productEnabled } = await loadProductSkillsPolicy();
    const productDisabled = denylistEnabled ? productDisabledRaw : [];
    let skillsDisabledChanged = false;
    if (JSON.stringify(asStringArray(skills.disabled)) !== JSON.stringify(productDisabled)) {
      skills.disabled = productDisabled;
      changed = true;
      skillsDisabledChanged = true;
    }
    if (skillsDisabledChanged && productDisabled.length > 0) {
      console.log(
        `[hermes-api] Hermes skills policy: ${productEnabled.length} enabled, ${productDisabled.length} bundled disabled (allowlist; agent skills in ~/.hermes/skills stay enabled)`,
      );
    }

    config.skills = skills;

    let pluginsChanged = false;
    if (pluginNames.length > 0) {
      const plugins = asRecord(config.plugins);
      const enabled = asStringArray(plugins.enabled);
      for (const pluginName of pluginNames) {
        if (!enabled.includes(pluginName)) {
          enabled.push(pluginName);
          changed = true;
          pluginsChanged = true;
        }
      }
      plugins.enabled = enabled;
      config.plugins = plugins;
    }
    if (syncLangfusePluginEntries(config, process.env.JOSHU_HERMES_PLUGIN_NAMES)) {
      changed = true;
      pluginsChanged = true;
    }

    // Product sandboxes need an explicit default model; skills/browser alone are not enough.
    const modelBlock = asRecord(config.model);
    const desiredModel = getJoshuHermesModel();
    const desiredProvider = getJoshuHermesProvider();
    if (modelBlock.default !== desiredModel) {
      modelBlock.default = desiredModel;
      changed = true;
    }
    if (modelBlock.provider !== desiredProvider) {
      modelBlock.provider = desiredProvider;
      changed = true;
    }
    config.model = modelBlock;

    const desiredToolsetsRaw = envString("JOSHU_HERMES_TOOLSETS", DEFAULT_JOSHU_HERMES_TOOLSETS);
    // withCurrentToolsetNames: a box config can still have the old name mcp-joshu-connectors.
    let toolsets = withCurrentToolsetNames(parseToolsets(config.toolsets));
    if (toolsets.length === 0) {
      toolsets = withCurrentToolsetNames(parseToolsets(desiredToolsetsRaw));
    }
    if (toolsets.length === 0) {
      toolsets = ["hermes-cli", "browser"];
    }
    if (!toolsets.includes("mcp-gbrain")) {
      toolsets.push("mcp-gbrain");
    }
    if (!toolsets.includes(JOSHU_CONNECTORS_TOOLSET)) {
      toolsets.push(JOSHU_CONNECTORS_TOOLSET);
    }
    if (!toolsets.includes("kanban")) {
      toolsets.push("kanban");
    }
    // Product desktop open (jNotes, jChat, …) — always on, same as joshu-app-gui.
    {
      const plugins = asRecord(config.plugins);
      const enabled = asStringArray(plugins.enabled);
      if (!enabled.includes("joshu-desktop")) {
        enabled.push("joshu-desktop");
        changed = true;
        pluginsChanged = true;
      }
      plugins.enabled = enabled;
      config.plugins = plugins;
    }
    if (!toolsets.includes("joshu-desktop")) {
      toolsets.push("joshu-desktop");
      changed = true;
    }
    {
      const plugins = asRecord(config.plugins);
      const enabled = asStringArray(plugins.enabled);
      if (!enabled.includes("joshu-app-gui")) {
        enabled.push("joshu-app-gui");
        changed = true;
        pluginsChanged = true;
      }
      plugins.enabled = enabled;
      config.plugins = plugins;
    }
    if (!toolsets.includes("joshu-app-gui")) {
      toolsets.push("joshu-app-gui");
      changed = true;
    }
    {
      const plugins = asRecord(config.plugins);
      const enabled = asStringArray(plugins.enabled);
      if (!enabled.includes("joshu-browser-handoff")) {
        enabled.push("joshu-browser-handoff");
        changed = true;
        pluginsChanged = true;
      }
      plugins.enabled = enabled;
      config.plugins = plugins;
    }
    if (!toolsets.includes("joshu-browser-handoff")) {
      toolsets.push("joshu-browser-handoff");
      changed = true;
    }
    // Safety rails as Hermes hooks (change hermes-v0234-upgrade): the plugin has no tools,
    // so it needs no toolset.
    {
      const plugins = asRecord(config.plugins);
      const enabled = asStringArray(plugins.enabled);
      if (!enabled.includes("joshu-runtime-guard")) {
        enabled.push("joshu-runtime-guard");
        changed = true;
        pluginsChanged = true;
      }
      plugins.enabled = enabled;
      config.plugins = plugins;
    }
    // A skill that the companion loads itself keeps its stops (change technical-writing-box-skill).
    // Hooks only, so no toolset.
    {
      const plugins = asRecord(config.plugins);
      const enabled = asStringArray(plugins.enabled);
      if (!enabled.includes("joshu-skill-activation")) {
        enabled.push("joshu-skill-activation");
        changed = true;
        pluginsChanged = true;
      }
      plugins.enabled = enabled;
      config.plugins = plugins;
    }
    // Browser Use Cloud: Hermes has no CDP address, and the local browser agent does not run.
    const cdpUrlForSidecar = this.opts.browserProvider
      ? ""
      : (this.opts.cdpUrl || envString("BROWSER_CDP_URL") || "").trim();
    const sidecarBrowser = usesBrowserAgentSidecar(cdpUrlForSidecar);
    if (sidecarBrowser) {
      const plugins = asRecord(config.plugins);
      const enabled = asStringArray(plugins.enabled);
      if (!enabled.includes("joshu-browser-agent")) {
        enabled.push("joshu-browser-agent");
        changed = true;
        pluginsChanged = true;
      }
      plugins.enabled = enabled;
      config.plugins = plugins;
      if (!toolsets.includes("joshu-browser-agent")) {
        toolsets.push("joshu-browser-agent");
        changed = true;
      }
    } else {
      // Fleet Browser Use Cloud: Hermes native CDP tools only — no localhost sidecar.
      if (toolsets.includes("joshu-browser-agent")) {
        toolsets.splice(toolsets.indexOf("joshu-browser-agent"), 1);
        changed = true;
      }
      const plugins = asRecord(config.plugins);
      const enabled = asStringArray(plugins.enabled).filter((name) => name !== "joshu-browser-agent");
      if (JSON.stringify(enabled) !== JSON.stringify(plugins.enabled)) {
        plugins.enabled = enabled;
        config.plugins = plugins;
        changed = true;
        pluginsChanged = true;
      }
      if (!toolsets.includes("browser")) {
        toolsets.push("browser");
        changed = true;
      }
    }
    {
      const research = syncResearchPlugin(config, toolsets);
      if (research.changed) changed = true;
      if (research.pluginsChanged) pluginsChanged = true;
      const harness = syncSkillHarnessPlugin(config, toolsets);
      if (harness.changed) changed = true;
      if (harness.pluginsChanged) pluginsChanged = true;
      const publicApps = syncPublicAppsPlugin(config, toolsets);
      if (publicApps.changed) changed = true;
      if (publicApps.pluginsChanged) pluginsChanged = true;
      if (syncOfficePlugin(config)) {
        changed = true;
        pluginsChanged = true;
      }
    }
    // Plugin joshu-owner-projects replaces joshu-realtime-goals (change owner-projects, 4.1 and 4.6).
    {
      const owner = syncOwnerProjectsPlugins(config, toolsets);
      if (owner.changed) changed = true;
      if (owner.pluginsChanged) pluginsChanged = true;
    }

    // Shared browser. Local Chromium: the browser tools of Hermes use its CDP address
    // (BROWSER_CDP_URL). Browser Use Cloud: Hermes asks the browser provider of plugin
    // joshu-runtime-guard for the browser of each session (change worker-browsers).
    const browser = asRecord(config.browser);
    const cdpUrl = cdpUrlForSidecar;
    if (applyJoshuBrowserConfig(browser, { cdpUrl, provider: this.opts.browserProvider })) changed = true;
    config.browser = browser;

    // Web backend of web_search / web_extract (change you-web-provider): You.com when the box
    // can reach You.com (relay mode, or the own key of a self-hosted box), or else Exa when the
    // box has an Exa key. Hermes auto-detect would prefer Tavily or Firecrawl when those keys
    // exist, so the explicit backend wins.
    // Docs: https://hermes-agent.nousresearch.com/docs/user-guide/features/web-search
    if (
      applyWebBackend(config, {
        you: youAccess() !== null,
        exa: provisionEnvTrim("EXA_API_KEY") || process.env.EXA_API_KEY?.trim() || "",
      })
    ) {
      changed = true;
      pluginsChanged = true;
    }

    const mcpServers = asRecord(config.mcp_servers);
    const gbrainServer = asRecord(mcpServers.gbrain);
    const filesPaths = resolveJoshuFilesPaths(process.cwd());
    const workspaceScope = filesPaths ? resolveJoshuHermesWorkspaceScope(filesPaths) : null;

    if (workspaceScope) {
      const terminal = asRecord(config.terminal);
      if (terminal.cwd !== workspaceScope.terminalCwd) {
        terminal.cwd = workspaceScope.terminalCwd;
        changed = true;
      }
      config.terminal = terminal;
    }
    const gbrainMcpUrl = resolveGbrainMcpHttpUrl();
    const desiredGbrain = {
      url: gbrainMcpUrl,
      connect_timeout: 120,
      enabled: true,
    };
    if (
      gbrainServer.url !== desiredGbrain.url ||
      typeof gbrainServer.command === "string" ||
      gbrainServer.connect_timeout !== desiredGbrain.connect_timeout ||
      gbrainServer.enabled !== true
    ) {
      mcpServers.gbrain = desiredGbrain;
      changed = true;
    }

    const connectorsServer = asRecord(mcpServers.joshu_connectors);
    const guardActive = isActionGuardEnabled();
    const desiredConnectors = {
      url: resolveJoshuConnectorsMcpHttpUrl(),
      connect_timeout: guardActive ? 1800 : 60,
      enabled: true,
    };
    if (
      connectorsServer.url !== desiredConnectors.url ||
      connectorsServer.connect_timeout !== desiredConnectors.connect_timeout ||
      connectorsServer.enabled !== true
    ) {
      mcpServers.joshu_connectors = desiredConnectors;
      changed = true;
    }

    // Multiplayer: one team MCP server for each team of this box.
    if (syncTeamMcpServers(mcpServers, teamSlugsSync(process.cwd()), desiredConnectors.url)) changed = true;

    if (anyMeteredProviderRelayConfigured()) {
      await fetchUsageSummaryFromCp();
    }
    const metered = syncMeteredProviderMcpServers(mcpServers, process.cwd());
    if (metered.changed) changed = true;

    // aeon MCP blocks local boot when nothing listens on :8001 (60s × retries).
    const aeonServer = asRecord(mcpServers.aeon);
    if (Object.keys(aeonServer).length > 0 && process.env.JOSHU_AEON_MCP_ENABLED?.trim() !== "true") {
      if (aeonServer.enabled !== false) {
        mcpServers.aeon = { ...aeonServer, enabled: false };
        changed = true;
      }
    }

    config.mcp_servers = mcpServers;
    if (applyMcpServerAllowlist(config)) changed = true;

    const composioServer = asRecord(asRecord(config.mcp_servers).composio);
    const composioSessionActive =
      composioServer.enabled !== false &&
      typeof composioServer.url === "string" &&
      composioServer.url.length > 0;
    const cdpForBrowser = cdpUrlForSidecar;
    // Local CDP: sidecar owns the tab — drop Hermes browser to avoid two drivers.
    // Browser Use Cloud (remote CDP): keep Hermes browser; sidecar is not running.
    const browserToolsets =
      cdpForBrowser && sidecarBrowser
        ? toolsets.filter((name) => name !== "browser")
        : toolsets;
    const orderedToolsets = toolsetsWithMeteredProviders(
      toolsetsWithComposio(browserToolsets, composioSessionActive),
      metered.activeToolsets,
    );
    if (cdpForBrowser && sidecarBrowser) {
      const platformToolsets = asRecord(config.platform_toolsets);
      for (const platform of Object.keys(platformToolsets)) {
        const names = asStringArray(platformToolsets[platform]).filter((name) => name !== "browser");
        if (!names.includes("joshu-browser-agent")) names.push("joshu-browser-agent");
        platformToolsets[platform] = names;
      }
      config.platform_toolsets = platformToolsets;
    } else if (cloudBrowserEnabled()) {
      const platformToolsets = asRecord(config.platform_toolsets);
      for (const platform of Object.keys(platformToolsets)) {
        let names = asStringArray(platformToolsets[platform]).filter(
          (name) => name !== "joshu-browser-agent",
        );
        if (!names.includes("browser")) names.push("browser");
        platformToolsets[platform] = names;
      }
      config.platform_toolsets = platformToolsets;
    }
    // The media backend `joshu` follows the toolset of the content router (change content-router, D7).
    const routerActive = routerToolsetActive(metered.activeToolsets);
    const media = syncMediaBackend(config, orderedToolsets, routerActive);
    if (routerActive) {
      // Make the box skill joshu-content-cache now, so that the companion can read the route cache
      // and write hints before the first Research report (design D3).
      try {
        ensureContentCache();
      } catch (err) {
        console.warn(`[hermes-api] joshu-content-cache not made: ${(err as Error).message}`);
      }
    }
    if (media.changed) changed = true;
    if (media.pluginsChanged) pluginsChanged = true;
    if (JSON.stringify(parseToolsets(config.toolsets)) !== JSON.stringify(orderedToolsets)) {
      config.toolsets = orderedToolsets;
      changed = true;
    }

    // Ad-hoc project boards use triage + auto_decompose. EA scheduling is
    // single-worker: bridge rejects triage creates on ea-sched-* boards, and
    // scripts/patch-hermes-ea-kanban-no-autodecompose.py skips those boards in
    // Hermes auto_decompose + keeps block_loop off triage (ingress re-block is normal).
    const kanban = asRecord(config.kanban);
    if (kanban.auto_decompose !== true) {
      kanban.auto_decompose = true;
      changed = true;
    }
    if (kanban.dispatch_in_gateway !== true) {
      kanban.dispatch_in_gateway = true;
      changed = true;
    }
    const dispatchInterval = Number(kanban.dispatch_interval_seconds);
    if (!Number.isFinite(dispatchInterval) || dispatchInterval <= 0) {
      kanban.dispatch_interval_seconds = 60;
      changed = true;
    }
    config.kanban = kanban;

    const desiredCronMaxParallel = getJoshuHermesCronMaxParallel();
    const cron = asRecord(config.cron);
    const cronMaxParallel = Number(cron.max_parallel_jobs);
    if (!Number.isFinite(cronMaxParallel) || cronMaxParallel !== desiredCronMaxParallel) {
      cron.max_parallel_jobs = desiredCronMaxParallel;
      changed = true;
    }
    // Route unpinned cron jobs through cron.model so a fleet model switch is not "drift":
    // Hermes skips unpinned jobs whose creation-time model differs from model.default (#44585).
    const desiredCronModel = getJoshuHermesModel();
    const desiredCronProvider = getJoshuHermesProvider();
    if (cron.model !== desiredCronModel) {
      cron.model = desiredCronModel;
      changed = true;
    }
    if (cron.model_provider !== desiredCronProvider) {
      cron.model_provider = desiredCronProvider;
      changed = true;
    }
    config.cron = cron;

    if (syncInteractivePlatformKanbanToolsets(config, !this.opts.browserProvider)) {
      changed = true;
    }

    if (removeLegacySmsPlatformToolsets(config)) {
      changed = true;
    }

    if (syncJoshuDisableHermesNativeSmsPlatform(config)) {
      changed = true;
    }
    if (syncJoshuSlackSuggestedPrompts(config)) {
      changed = true;
    }
    // Gateway settings of design decision 8 (change owner-projects, task 4.5).
    if (syncOwnerProjectsGatewaySettings(config, { homeChannels: ownerHomeChannelsFromBox(process.cwd()) })) {
      changed = true;
    }

    const auxiliary = asRecord(config.auxiliary);
    const sessionSearch = asRecord(auxiliary.session_search);
    const desiredSessionSearchModel = envString(
      "JOSHU_HERMES_SESSION_SEARCH_MODEL",
      JOSHU_OPENROUTER_SESSION_SEARCH_MODEL,
    );
    const desiredSessionSearchProvider = envString(
      "JOSHU_HERMES_SESSION_SEARCH_PROVIDER",
      DEFAULT_JOSHU_HERMES_PROVIDER,
    );
    if (sessionSearch.provider !== desiredSessionSearchProvider) {
      sessionSearch.provider = desiredSessionSearchProvider;
      changed = true;
    }
    if (sessionSearch.model !== desiredSessionSearchModel) {
      sessionSearch.model = desiredSessionSearchModel;
      changed = true;
    }
    auxiliary.session_search = sessionSearch;
    config.auxiliary = auxiliary;

    // No-training routing and the allowed quantizations for main turns, Hermes cron jobs,
    // workers, subagents, and each auxiliary task (spec model-provider-privacy).
    if (syncJoshuOpenRouterDataPolicy(config)) changed = true;
    // OpenRouter counts main turns, cron jobs, workers, and subagents toward the Joshu app.
    if (syncJoshuOpenRouterAttribution(config)) changed = true;

    const memory = asRecord(config.memory);
    const hindsightEnabled = isJoshuHindsightEnabled();
    if (hindsightEnabled) {
      if (memory.provider !== "hindsight") {
        memory.provider = "hindsight";
        changed = true;
      }
    } else if (process.env.JOSHU_HINDSIGHT_ENABLED?.trim().toLowerCase() !== "auto" && memory.provider === "hindsight") {
      delete memory.provider;
      changed = true;
    }
    if (Object.keys(memory).length > 0) config.memory = memory;
    // Hermes installs no plugin from the network at start; the image carries every plugin
    // (spec hermes-pin, change hermes-v0234-upgrade).
    const security = asRecord(config.security);
    if (security.allow_lazy_installs !== false) {
      security.allow_lazy_installs = false;
      config.security = security;
      changed = true;
    }
    if (syncJoshuAgentLimits(config)) changed = true;
    if (syncHermesSessionAutoPrune(config)) changed = true;
    if (syncHermesReviewNotifications(config)) changed = true;
    if (syncHermesBuiltinConnectorsOff(config)) changed = true;
    {
      const ownerPrompts = syncOwnerPromptApprovalConfig(config);
      if (ownerPrompts.changed) changed = true;
      if (ownerPrompts.pluginsChanged) pluginsChanged = true;
    }
    // The Joshu SMS gateway owns SMS. Hermes v0.23 keeps its own Twilio SMS platform off when
    // config.yaml disables it, even with Twilio keys in the environment (change hermes-v0234-upgrade).
    const platforms = asRecord(config.platforms);
    const smsPlatform = asRecord(platforms.sms);
    if (smsPlatform.enabled !== false) {
      smsPlatform.enabled = false;
      platforms.sms = smsPlatform;
      config.platforms = platforms;
      changed = true;
    }
    // Room in MEMORY.md and USER.md for owner rules and box notes (spec hermes-memory).
    if (syncJoshuHermesMemoryLimits(config)) changed = true;

    // Owner IANA zone — Hermes cron hour/minute are wall-clock in this zone (not VPS UTC).
    const profileTz = readAgentProfile(process.cwd())?.timezone?.trim();
    if (profileTz) {
      const normalizedTz = normalizeIanaTimezone(profileTz);
      if (isValidIanaTimezone(normalizedTz) && config.timezone !== normalizedTz) {
        config.timezone = normalizedTz;
        changed = true;
      }
    }

    const wroteConfig = await writeMergedHermesConfig(hermesHome, config);
    if (wroteConfig && recoveredFromCorrupt) {
      console.warn(`[hermes-api] repaired Hermes config at ${configPath}`);
    } else if (wroteConfig && changed) {
      console.log(`[hermes-api] configured Joshu Hermes runtime at ${configPath}`);
    }
    if (changed && cdpUrl) {
      const where = cdpUrl.startsWith("http://127.0.0.1") || cdpUrl.startsWith("http://localhost") ? cdpUrl : "remote";
      console.log(
        `[hermes-api] browser CDP ${where} (backend off). ` +
          "Restart the Hermes gateway so navigate/click use the shared Chromium.",
      );
    }

    // Learning bootstrap runs once per Joshu process (vps-start also runs at container boot).
    // Health probes may call ensureJoshuHermesConfig concurrently — single-flight the bootstrap.
    if (!this.learningBootstrapPromise) {
      this.learningBootstrapPromise = (async () => {
        await bootstrapHermesLearning();
        // After the seed, so the box skill exists: lock the skills of list `locked`.
        await lockProductHermesSkills(
          this.opts.binary,
          process.env.HERMES_HOME?.trim() || path.join(process.env.HOME || "/root", ".hermes"),
        ).catch((err) => console.warn(`[hermes-skill-locks] ${(err as Error).message}`));
        await trySyncHermesLearningGitCron();
        // After the skills seed: a new release may have made box notes untrue.
        await tryScheduleReleaseFactsCheck();
      })();
    }
    await this.learningBootstrapPromise;

    if (pluginsChanged || skillsDisabledChanged) {
      const reason = pluginsChanged
        ? "Langfuse hooks"
        : skillsDisabledChanged
          ? "skills denylist"
          : "Slack/Telegram session reset";
      await this.stopGatewayForNewConfig(`Hermes ${reason} changed`);
    }

    const dotenvSync: Record<string, string> = {
      ...(cdpUrl ? { BROWSER_CDP_URL: cdpUrl } : {}),
    };
    const anthropicKey = resolveAnthropicApiKey();
    if (anthropicKey) dotenvSync.ANTHROPIC_API_KEY = anthropicKey;
    const openRouterKey = resolveOpenRouterApiKey();
    if (openRouterKey) dotenvSync.OPENROUTER_API_KEY = openRouterKey;
    const exaKey =
      provisionEnvTrim("EXA_API_KEY") || process.env.EXA_API_KEY?.trim() || "";
    if (exaKey) dotenvSync.EXA_API_KEY = exaKey;
    if (filesPaths && workspaceScope) {
      Object.assign(dotenvSync, joshuFilesPathEnv(filesPaths));
      dotenvSync.JOSHU_REPO_ROOT = process.cwd();
      dotenvSync.HERMES_WRITE_SAFE_ROOT = workspaceScope.writeSafeRoot;
      // HERMES.md tells the companion and workers to write scratch scripts here.
      await mkdir(HERMES_SCRATCH_DIR, { recursive: true });
    }
    const gatewayKey = envString("HERMES_API_KEY") || this.opts.apiKey;
    if (gatewayKey) {
      dotenvSync.HERMES_API_KEY = gatewayKey;
      dotenvSync.API_SERVER_KEY = envString("API_SERVER_KEY") || gatewayKey;
    }
    const langfuseBaseUrl =
      envString("HERMES_LANGFUSE_BASE_URL") || envString("HERMES_LANGFUSE_URL");
    if (langfuseBaseUrl) dotenvSync.HERMES_LANGFUSE_BASE_URL = langfuseBaseUrl;
    for (const key of [
      "HERMES_LANGFUSE_PUBLIC_KEY",
      "HERMES_LANGFUSE_SECRET_KEY",
      "HERMES_LANGFUSE_ENV",
      "HERMES_LANGFUSE_RELEASE",
      "HERMES_LANGFUSE_SAMPLE_RATE",
      "HERMES_LANGFUSE_MAX_CHARS",
      "HERMES_LANGFUSE_DEBUG",
      // Relay mode — no Langfuse secrets; plugin posts to control plane.
      "JOSHU_LANGFUSE_RELAY_URL",
      "JOSHU_LANGFUSE_MODE",
      "JOSHU_INSTANCE_ID",
      "INSTANCE_AGENT_TOKEN",
      "CONTROL_PLANE_URL",
    ] as const) {
      const value = envString(key);
      if (value) dotenvSync[key] = value;
    }
    const langfuseUserId = resolveLangfuseUserId();
    if (langfuseUserId) dotenvSync.HERMES_LANGFUSE_USER_ID = langfuseUserId;
    Object.assign(dotenvSync, buildHermesMessagingDotenvEntries(process.cwd()));

    const ownerTz =
      typeof config.timezone === "string" && config.timezone.trim()
        ? config.timezone.trim()
        : profileTz
          ? normalizeIanaTimezone(profileTz)
          : "";
    if (ownerTz && isValidIanaTimezone(ownerTz)) {
      dotenvSync.HERMES_TIMEZONE = ownerTz;
    }
    dotenvSync.HERMES_CRON_MAX_PARALLEL = String(getJoshuHermesCronMaxParallel());

    const connectorsApiBase = envString(
      "JOSHU_CONNECTORS_API_BASE",
      `http://127.0.0.1:${envString("PORT", "8788")}/joshu`,
    );
    dotenvSync.JOSHU_CONNECTORS_API_BASE = connectorsApiBase;
    const guardPolicy = loadActionGuardPolicy(process.cwd());
    if (guardPolicy.browserGateWrites) {
      dotenvSync.JOSHU_ACTION_GUARD_BROWSER_GATE = "true";
    }
    const terminalMailGuard = resolveEnvWithLocalFallback("JOSHU_TERMINAL_MAIL_GUARD");
    if (terminalMailGuard) {
      dotenvSync.JOSHU_TERMINAL_MAIL_GUARD = terminalMailGuard;
    }

    await syncHermesDotenv(dotenvSync, this.opts.browserProvider ? HERMES_CDP_ENV_KEYS : []);

    if (
      langfuseUserId &&
      langfuseUserId !== this.syncedLangfuseUserId &&
      this.gatewayRuns()
    ) {
      await this.stopGatewayForNewConfig(`HERMES_LANGFUSE_USER_ID=${langfuseUserId}`);
    }
    if (langfuseUserId) this.syncedLangfuseUserId = langfuseUserId;

    if (workspaceScope && !this.workspaceScopeLogged) {
      console.log(
        `[hermes-api] Hermes workspace scoped to ArozOS Desktop: terminal.cwd=${workspaceScope.terminalCwd}, ` +
          `HERMES_WRITE_SAFE_ROOT=${workspaceScope.writeSafeRoot}`,
      );
      this.workspaceScopeLogged = true;
    }

    if (syncHermesContextFile(process.cwd())) {
      console.log("[hermes-api] synced HERMES.md project context on Desktop");
    }

    if (hindsightEnabled) {
      await mkdir(path.dirname(hindsightConfigPath), { recursive: true });
      const next = `${JSON.stringify(buildHindsightConfig(), null, 2)}\n`;
      let current = "";
      try {
        current = await readFile(hindsightConfigPath, "utf8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          console.warn(`[hermes-api] could not read Hindsight config at ${hindsightConfigPath}: ${(err as Error).message}`);
        }
      }
      if (current !== next) {
        await writeFile(hindsightConfigPath, next, "utf8");
        console.log(`[hermes-api] configured Hermes Hindsight provider at ${hindsightConfigPath}`);
      }
    }
  }

  /** New config is on disk: stop the gateway now, or keep the restart pending while a turn runs. */
  private async stopGatewayForNewConfig(reason: string): Promise<void> {
    if (await this.deferGatewayRestartIfBusy(reason)) {
      this.gatewayMcpReloadPending = true;
      return;
    }
    console.log(`[hermes-api] ${reason}; restarting gateway`);
    await this.stopGateway();
  }

  private async stopOwnedGatewayProcess(): Promise<void> {
    if (this.gatewayRuns()) this.gateway?.kill("SIGTERM");
    await this.stopGateway();
  }

  /** After an intentional stop, start again when auto-start is on. Do not defer on cron — the daemon is already gone. */
  private async ensureGatewayAfterStop(reason: string): Promise<void> {
    if (!this.gatewayAutoStart) return;
    console.log(`[hermes-api] restarting Hermes gateway after ${reason}`);
    try {
      await this.ensureApiServer();
    } catch (err) {
      console.warn(`[hermes-api] gateway restart after ${reason} failed: ${(err as Error).message}`);
      this.warmGatewayInBackground();
    }
  }

  /** Stop the gateway. Callers at the same time share one stop, and each start waits for it. */
  private stopGateway(): Promise<void> {
    this.gatewayStop ??= this.stopGatewayDaemon().finally(() => {
      this.gateway = undefined;
      this.gatewayStop = null;
    });
    return this.gatewayStop;
  }

  private async stopGatewayDaemon(): Promise<void> {
    // Hermes removes gateway.pid before its process ends, so read the PID first.
    const pids = new Set([await this.readGatewayPid(), this.gateway?.pid]);
    try {
      // --yes: Hermes v0.23 asks before it interrupts live turns and refuses without a terminal.
      await execFile(this.opts.binary, ["gateway", "stop", "--yes"], { timeout: 10_000 });
    } catch {
      // The command can fail, or run out of time before it sends SIGTERM on a slow box. A second SIGTERM changes nothing.
      await this.killByPidFile();
    }
    if (!(await this.waitForGatewayDown(8_000))) {
      await this.killByPidFile();
      await this.waitForGatewayDown(8_000);
    }
    for (const pid of pids) {
      if (pid) await this.waitForGatewayExit(pid);
    }
    // /health can go false while :8642 is still in TIME_WAIT / half-closed.
    // Spawning the next gateway before the port is free leaves telegram+slack up
    // but api_server unbound ("address already in use") — jChat stays 503.
    if (!(await this.waitForApiPortFree(15_000))) {
      console.warn("[hermes-api] :8642 still busy after gateway stop; next start may fail to bind api_server");
    }
  }

  /**
   * Wait until the process of a stopped gateway ends. Hermes closes the api_server port and removes gateway.pid, and
   * after that its process can live for a minute, until a slow pass of the Kanban dispatcher ends. A new gateway then
   * refuses to start ("Refusing --replace"), because nothing proves that the old process belongs to this box.
   */
  private async waitForGatewayExit(pid: number): Promise<void> {
    const drainDeadline = Date.now() + GATEWAY_DRAIN_MAX_MS;
    let stoppedAt = 0;
    while (await pidRunsCommand(pid, HERMES_GATEWAY_COMMAND)) {
      // While the PID record is there, Hermes drains a turn or saves its sessions.
      if ((await this.readGatewayPid()) === pid) stoppedAt = 0;
      else stoppedAt ||= Date.now();
      const deadline = stoppedAt ? stoppedAt + GATEWAY_EXIT_GRACE_MS : drainDeadline;
      if (Date.now() >= deadline) {
        console.warn(`[hermes-api] the stopped Hermes gateway (pid ${pid}) did not end; sending SIGKILL`);
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // It ended just now.
        }
        // A process in a disk wait ends late, also after SIGKILL.
        for (let i = 0; i < 20 && (await pidRunsCommand(pid, HERMES_GATEWAY_COMMAND)); i += 1) {
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  private async waitForGatewayDown(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!(await this.health())) return true;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return false;
  }

  /** True when nothing accepts TCP on the Hermes api_server port. */
  private async waitForApiPortFree(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!(await this.isApiPortInUse())) return true;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return !(await this.isApiPortInUse());
  }

  private async isApiPortInUse(): Promise<boolean> {
    const base = this.opts.apiBaseUrl.replace(/\/+$/, "");
    let host = "127.0.0.1";
    let port = 8642;
    try {
      const u = new URL(base);
      host = u.hostname || host;
      port = u.port ? Number(u.port) : port;
    } catch {
      /* keep defaults */
    }
    return await new Promise<boolean>((resolve) => {
      const socket = net.createConnection({ host, port });
      const done = (inUse: boolean) => {
        socket.removeAllListeners();
        socket.destroy();
        resolve(inUse);
      };
      socket.setTimeout(500);
      socket.once("connect", () => done(true));
      socket.once("timeout", () => done(true));
      socket.once("error", (err: NodeJS.ErrnoException) => {
        done(err.code !== "ECONNREFUSED");
      });
    });
  }

  /** The PID in gateway.pid, or undefined when Hermes removed the file. */
  private async readGatewayPid(): Promise<number | undefined> {
    try {
      const raw = await readFile(path.join(getHermesHome(), "gateway.pid"), "utf8");
      return (JSON.parse(raw) as { pid?: number }).pid;
    } catch {
      return undefined;
    }
  }

  private async killByPidFile(): Promise<void> {
    try {
      const pid = await this.readGatewayPid();
      if (!pid) return;
      // gateway.pid is on a persistent volume, so the PID can belong to a different process.
      if (await pidRunsCommand(pid, HERMES_GATEWAY_COMMAND)) {
        process.kill(pid, "SIGTERM");
      } else {
        console.warn(`[hermes-api] gateway.pid names pid ${pid}, which does not run the Hermes gateway; not stopping it`);
      }
    } catch {
      // Best-effort only.
    }
  }

  private pushEvent(record: RunRecord, stream: RunEvent["stream"], text: string): void {
    const event: RunEvent = { ts: new Date().toISOString(), stream, text };
    record.events.push(event);
    this.emit("event", { runId: record.id, event });
  }

  private markStatus(record: RunRecord, status: RunStatus): void {
    if (record.status === status) return;
    record.status = status;
    this.emit("status", { runId: record.id, status });
  }
}
