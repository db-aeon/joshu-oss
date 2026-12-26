import "dotenv/config";
import { hydrateProcessEnvFromProvisionFile } from "./provisionInstanceEnv.js";
import { hindsightJson } from "./hindsightClient.js";

// Fleet relay vars live in JOSHU_COMPOSE_ENV_FILE / /etc/joshu/instance.env — not in .env.
hydrateProcessEnvFromProvisionFile();

import { joshuStateDir, migrateLegacyJoshuState } from "./joshuStateDir.js";
// Before any code reads Joshu state (teams, proactive, handoffs): copy what is still in
// /opt/joshu/.joshu into the Joshu state folder in the volume (src/joshuStateDir.ts).
migrateLegacyJoshuState(process.cwd());

import "./observability/langfuse.js";
import express, { type NextFunction, type Request, type Response, type Router } from "express";
import { createProxyMiddleware } from "http-proxy-middleware";
import type { IncomingMessage } from "node:http";
import morgan from "morgan";
import type { Duplex } from "node:stream";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { getCamofoxStatus } from "./camofox.js";
import { CamofoxSessionCoordinator } from "./camofoxSession.js";
import { DockerSupervisor } from "./docker.js";
import { probeHindsightHealth } from "./hindsightHealth.js";
import {
  HermesApiRunner,
  JOSHU_BROWSER_PROVIDER,
  buildBrowserSyncSystemMessage,
  buildTurnSystemMessages,
  getJoshuHermesModel,
} from "./hermesApi.js";
import {
  browserSyncModeFromEnv,
  extractLastUserMessageText,
  resolveBrowserSyncLevel,
  type BrowserSyncMode,
} from "./hermesBrowserSyncPolicy.js";
import type { HermesChatMessage } from "./hermesApi.js";
import { WebSocketServer } from "ws";
import { homedir } from "node:os";
import { GatewayConnection, dialGatewaySocket } from "./jchat/gatewaySocket.js";
import { JChatBrowserSession } from "./jchat/relay.js";
import { hermesStoredSessionsPage, readStoredSessions } from "./jchat/storedSessions.js";
import { JChatSessionIndex } from "./jchat/sessionIndex.js";
import { JChatUploadStore, UploadLimitError, uploadFileHeaders } from "./jchat/uploads.js";
import { buildAppAgentSystemMessages } from "./agUiAppContext.js";
import { getAppManifest } from "./appRegistry.js";
import { JChatDeviceLog } from "./jchat/devices.js";
import { getHermesHomeDir, spawnHermesPython } from "./hermesVoiceRuntime.js";
import { registerInstanceHealthRoutes } from "./instanceHealth.js";
import { FeatureCheckRunner, boxFeatureChecks, hermesConfigPath } from "./featureChecks.js";
import { exaApiKey } from "./research/pipeline/exa.js";
import { socialSourcesHealth } from "./research/social/health.js";
import { hermesHome } from "./proactive/boards.js";
import { registerInstanceOwnerEmailRoutes } from "./instanceOwnerEmail.js";
import { registerDesktopLoginRoutes } from "./desktopLogin.js";
import { readHermesGatewayPreference, writeHermesGatewayPreference } from "./hermesGatewayPreference.js";
import { hasCompanionIdentityBootstrap, syncCompanionIdentityFromEnv } from "./companionIdentitySync.js";
import { registerBoxStateRoutes } from "./boxStateApi.js";
import { registerBoxSecretsRoutes } from "./boxSecrets/routes.js";
import { registerAuthRecoveryRoutes } from "./authRecovery/routes.js";
import { registerOnboardingRoutes } from "./onboardingApi.js";
import { setupMentionInstruction, takeSetupMention } from "./onboarding/setupMention.js";
import { registerDay0Routes } from "./day0/day0Api.js";
import { registerHermesCronRoutes } from "./hermesCronApi.js";
import { syncAllAppManifestCronJobs } from "./appCronSync.js";
import { unpinCronJobsFromControlPlaneModels } from "./hermesReleaseModel.js";
import { syncBoxCronJobs } from "./onboarding/boxCronSync.js";
import { registerHermesChatSessionListener } from "./hermesChatSessionPush.js";
import { SSE_HEADERS, sseSend, startSseHeartbeat } from "./httpSse.js";
import { registerResearchRoutes } from "./research/routes.js";
import { registerRouterMediaRoutes } from "./contentRouter/media.js";
import { registerWebProviderRoutes } from "./webProvider/routes.js";
import { registerRecurringRoutes } from "./research/recurring/routes.js";
import { recurringRuntime } from "./research/recurring/runtime.js";
import { retireLast30days } from "./research/retireLast30days.js";
import { migrateWatchOnBox } from "./research/recurring/watchMigration.js";
import {
  handleHermesDashboardUpgrade,
  hermesDashboardPathSegment,
  hermesDashboardProxyPath,
  hermesDashboardUpgradePrefixes,
  registerHermesDashboardRoutes,
} from "./hermesDashboard.js";
import { registerBrainRoutes, probeGbrainHealth } from "./brainApi.js";
import { registerShareChatRoutes, registerShareChatSlackEventsRoute, registerShareChatComposioTriggersRoute, registerShareChatTeamsBotRoute } from "./shareChat/routes.js";
import { registerFilesRoutes } from "./filesApi.js";
import { officeFileType } from "./office/officeEditor.js";
import { registerOfficeRoutes } from "./office/routes.js";
import { OfficeUseLog } from "./office/use.js";
import { registerExcalidrawCwmRoutes } from "./excalidrawApi.js";
import { registerWhiteboardMediaRoutes } from "./excalidrawMediaApi.js";
import { registerWhiteboardViewRoutes } from "./whiteboardViewPage.js";
import { cachedWhiteboardMediaUsage } from "./excalidraw/mediaUsage.js";
import { resolveJoshuFilesPaths } from "./joshuFilesPaths.js";
import { registerDesktopActionRoutes, drainDesktopActionsForChat, desktopActionFromHermesToolRaw } from "./desktopActionApi.js";
import { registerAppGuiActionRoutes } from "./appGuiActionApi.js";
import { registerNylasRoutes } from "./nylas/routes.js";
import { registerComposioRoutes } from "./composioRoutes.js";
import { registerConnectorRoutes } from "./connectors/routes.js";
import { registerConnectorsApiAccess } from "./connectors/apiAccess.js";
import { registerConnectorComposioRoutes } from "./connectors/composioRoutes.js";
import { registerEaTriageRoutes } from "./ea/triageRoutes.js";
import { registerProactiveRoutes } from "./proactive/routes.js";
import { registerOwnerReminderRoutes } from "./ownerReminders/routes.js";
import { ownerTasksService, startTaskSnapshotRefresh } from "./ownerTasks/index.js";
import { registerOwnerProjectsRoutes } from "./ownerTasks/routes.js";
import { teamRoomStore, teamService } from "./teams/index.js";
import { teamWakeMinutes } from "./teams/wake.js";
import { registerTeamRoutes } from "./teams/routes.js";
import { ownerReminderService } from "./ownerReminders/service.js";
import { setProactiveHermesRunner } from "./proactive/composeMessage.js";
import { realignHermesCronToOwnerTimezone, setOwnerTimezoneChangeHandler } from "./hermesOwnerTimezone.js";
import { registerActionGuardRoutes } from "./actionGuard/routes.js";
import { registerOwnerChannelRoutes } from "./ownerChannel/routes.js";
import { applyMessagingToHermesAndWait, registerSafetySettingsRoutes } from "./safetySettings/routes.js";
import { createSlackConnectController, registerSlackOAuthCallbackRoute } from "./slackConnect/routes.js";
import { registerTelephoneRoutes } from "./telephoneSettings/routes.js";
import {
  isConnectorsMcpRequiredForHealth,
  probeMcpHttpHealth,
  resolveConnectorsMcpHealthUrl,
  waitForJoshuMcpDependencies,
} from "./mcpDependencyHealth.js";
import { isJoshuMcpSupervisorEnabled, startJoshuMcpSupervisor } from "./mcpSupervisor.js";
import { startConnectorScheduler } from "./connectors/scheduler.js";
import { isComposioEnabled, syncComposioHermesMcp } from "./composioApi.js";
import { registerVoiceWebRoutes } from "./voiceWebApi.js";
import { registerTwilioVoiceRoutes } from "./twilioPhoneGateway.js";
import { registerTwilioSmsRoutes } from "./twilioSmsGateway.js";
import { registerAgUiRoutes } from "./agUiApi.js";
import { hasSignedInDesktopCookie, isDirectLocalhostRequest, verifyArozosDesktopSession, verifyArozosDesktopSocket } from "./httpLocalhost.js";
import { RealtimeGoalBroker } from "./realtimeGoals/broker.js";
import { createOwnerOutboxSenders } from "./ownerChannel/outbox/ownerOutboxSenders.js";
import { configureOwnerProjectsOutbox, startOwnerProjectsOutbox } from "./ownerChannel/outbox/index.js";
import { ownerOnCall } from "./ownerChannel/outbox/outboxPolicy.js";
import { recordJchatTurn } from "./ownerChannel/outbox/recordWriters.js";
import { registerOwnerOutboxRoutes } from "./ownerChannel/outbox/routes.js";
import { removeLegacyApprovalRecords } from "./ownerPrompts/legacy.js";
import { registerOwnerPromptRoutes } from "./ownerPrompts/routes.js";
import { publicAppsHealth } from "./publicApps/health.js";
import { registerPublicAppRoutes } from "./publicApps/routes.js";
import { ownerPromptStore } from "./ownerPrompts/store.js";
import { registerVoiceScribeRoutes } from "./ownerTasks/voiceRoutes.js";
import { migrateRealtimeGoalsToTasks } from "./ownerTasks/migration.js";
import { registerRealtimeGoalRoutes } from "./realtimeGoals/routes.js";
import { InlineJobs, registerInlineJobRoutes } from "./realtimeGoals/inlineJobs.js";
import { registerRealtimeGoalVoiceRoutes } from "./realtimeGoals/voiceCallback.js";
import { registerAppInvokeRoutes } from "./appInvokeApi.js";
import {
  browserHandoffViewerAllowed,
  browserOfHandoffViewer,
  getPendingHandoffPinUrl,
  registerBrowserHandoffRoutes,
} from "./browserHandoff/index.js";
import { HandoffBrowserSessions } from "./browserHandoff/handoffBrowserSession.js";
import {
  getPendingHandoffForBrowser,
  markHandoffsBrowserStopped,
  pendingHandoffBlocksCloudBrowser,
} from "./browserHandoff/store.js";
import { browserAgentPhase, readBrowserAgentStatus, registerBrowserAgentRoutes, screencastInputAllowed } from "./browserAgent.js";
import {
  CLOUD_BROWSER_SCREEN,
  cloudBrowserEnabled,
  cloudBrowserIdleTimeoutMs,
  cloudCdpUrl,
  cloudLiveFrameUrl,
  cloudBrowserId,
  cloudBrowserSessionActive,
  ensureCloudBrowser,
  cloudBrowserRelayUpstream,
  restartCloudBrowserForOwner,
  ensureLiveCloudBrowser,
  hermesBrowserActivityRecent,
  noteHermesBrowserActivity,
  noteLiveFramePoll,
  stopCloudBrowser,
  takeCloudBrowserRestartNotice,
  touchCloudBrowser,
  fillCloudBrowserWindow,
  startCloudBrowserLifecycle,
} from "./cloudBrowser.js";
import { startCloudBrowserActivePage } from "./cloudBrowserActivePage.js";
import { BrowserScreencastHub, screencastWsPath } from "./browserScreencast.js";
import { CdpRelay, cdpRelayPort } from "./cdpRelay.js";
import { callCronBridge } from "./hermesCronBridge.js";
import { callKanbanBridge } from "./hermesKanbanBridge.js";
import { browserCallerFromBody, browserEnsureAnswer, registerWorkerBrowserRoutes } from "./workerBrowserRoutes.js";
import { registerSavedLoginsRoutes } from "./savedLoginsRoutes.js";
import {
  startWorkerBrowserLifecycle,
  stopAllWorkerBrowsers,
  touchWorkerBrowser,
  workerBrowserCdpUrl,
  workerBrowserId,
  workerBrowserLiveUrl,
} from "./workerBrowsers.js";
import { registerHindsightRecallRoute } from "./hindsightRecallApi.js";
import type { CreateRunRequest, CreateRunResponse, RunRecord, StatusReport } from "./types.js";

function envOr(name: string, fallback: string): string {
  const value = process.env[name];
  return value && value.length > 0 ? value : fallback;
}

/** CAMOFOX_START_URL — http(s) or about:blank. Never coerce about:blank → news.google. */
function normalizeHttpUrl(raw: string): string {
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (!trimmed || lower === "about:blank") return "about:blank";
  if (lower === "about:home") return "about:home";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("unsupported protocol");
    }
    return parsed.toString();
  } catch {
    // Prefer blank over a surprise News navigation when env is malformed.
    return "about:blank";
  }
}

function isBlankBrowserUrl(url: string | undefined): boolean {
  const value = (url ?? "").trim().toLowerCase();
  return !value || value === "about:blank" || value === "about:home";
}

function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function readBrowserSyncMode(value: unknown): BrowserSyncMode | undefined {
  if (typeof value !== "string") return undefined;
  const mode = value.trim().toLowerCase();
  if (mode === "auto" || mode === "off" || mode === "light" || mode === "full") return mode;
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isHermesChatMessage(value: unknown): value is HermesChatMessage {
  if (!isRecord(value)) return false;
  if (value.role !== "system" && value.role !== "user" && value.role !== "assistant") return false;
  if (typeof value.content === "string") return true;
  if (!Array.isArray(value.content)) return false;
  return value.content.every((part) => {
    if (!isRecord(part) || typeof part.type !== "string") return false;
    if (part.type === "text") return typeof part.text === "string";
    if (part.type === "image_url") {
      return isRecord(part.image_url) && typeof part.image_url.url === "string" && part.image_url.url.startsWith("data:image/");
    }
    return false;
  });
}

/** When set (e.g. /joshu), all HTTP routes are mounted under this prefix (ArozOS subservice). */
const PUBLIC_BASE_PATH = envOr("PUBLIC_BASE_PATH", "").replace(/\/+$/, "");

function withPublicBase(urlPath: string): string {
  const p = (urlPath.startsWith("/") ? urlPath : `/${urlPath}`).replace(/\/+$/, "") || "/";
  if (!PUBLIC_BASE_PATH) return p;
  const base = PUBLIC_BASE_PATH.replace(/\/+$/, "");
  // The path may already include the prefix; do not double-prefix.
  if (p === base || p.startsWith(`${base}/`)) return p;
  return `${base}${p}`.replace(/\/+$/, "") || "/";
}

const PORT = Number(envOr("JOSHU_PORT", envOr("PORT", "8788")));
const HOST = envOr("HOST", "127.0.0.1");
const VOICE_REALTIME_TARGET = envOr("VOICE_REALTIME_URL", "http://127.0.0.1:8792").replace(/\/+$/, "");
const CAMOFOX_URL = envOr("CAMOFOX_URL", "http://localhost:9377");
const BROWSER_CDP_URL = envOr("BROWSER_CDP_URL", "");
const HERMES_BIN = envOr("HERMES_BIN", path.join(homedir(), ".hermes", "hermes-agent", "venv", "bin", "hermes"));
const HERMES_API_BASE_URL = envOr("HERMES_API_BASE_URL", "http://127.0.0.1:8642");
const HERMES_API_KEY = envOr("HERMES_API_KEY", "change-me-local-dev");
const HERMES_API_AUTO_START_ENV = envOr("HERMES_API_AUTO_START", "true") !== "false";
const JOSHU_DEFER_HERMES_GATEWAY_WARM = envOr("JOSHU_DEFER_HERMES_GATEWAY_WARM", "false") === "true";
const HITL_CAMOFOX_USER_ID = envOr("HITL_CAMOFOX_USER_ID", "hitl-camofox");
const HITL_CAMOFOX_SESSION_KEY = envOr("HITL_CAMOFOX_SESSION_KEY", "hitl-main");
const HITL_CAMOFOX_SINGLE_TAB = envOr("HITL_CAMOFOX_SINGLE_TAB", "true") !== "false";
const CAMOFOX_AUTO_RESTART = envOr("CAMOFOX_AUTO_RESTART", "true") !== "false";
const CAMOFOX_CONTAINER = envOr("CAMOFOX_CONTAINER", "camofox-hitl");
const DOCKER_BIN = envOr("DOCKER_BIN", "docker");
const CAMOFOX_RESTART_COOLDOWN_MS = Number(envOr("CAMOFOX_RESTART_COOLDOWN_MS", "15000"));
const CAMOFOX_VIEWPORT_WIDTH = Number(envOr("CAMOFOX_VIEWPORT_WIDTH", "1024"));
const CAMOFOX_VIEWPORT_HEIGHT = Number(envOr("CAMOFOX_VIEWPORT_HEIGHT", "768"));
const CAMOFOX_START_URL = normalizeHttpUrl(envOr("CAMOFOX_START_URL", "https://joshu.me/"));
const HINDSIGHT_API_URL = envOr("HINDSIGHT_API_URL", "http://127.0.0.1:8888").replace(/\/+$/, "");
const HINDSIGHT_BANK_ID = envOr("HINDSIGHT_BANK_ID", "joshu");
const HINDSIGHT_API_KEY = envOr("HINDSIGHT_API_KEY", "");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const cloudBrowserActive = () => cloudBrowserEnabled(PROJECT_ROOT);
const CDP_HTTP_URL = cloudBrowserActive() ? "" : (process.env.BROWSER_CDP_URL || "").trim();
const SCRENCAST_WS_PATH = screencastWsPath(PUBLIC_BASE_PATH);
const browserScreencast = CDP_HTTP_URL
  ? new BrowserScreencastHub({
      cdpHttpUrl: CDP_HTTP_URL,
      inputAllowed: () => screencastInputAllowed(PROJECT_ROOT),
    })
  : null;
if (browserScreencast) {
  setInterval(() => {
    void readBrowserAgentStatus();
  }, 2000);
}
const HERMES_API_AUTO_START =
  readHermesGatewayPreference(PROJECT_ROOT) ?? HERMES_API_AUTO_START_ENV;
const PUBLIC_DIR = path.resolve(PROJECT_ROOT, "public");

/**
 * Cloud browser: Hermes talks to a fixed local CDP relay, so a new Browser Use
 * session no longer rewrites Hermes config and restarts the gateway. The browser
 * provider of plugin joshu-runtime-guard gives Hermes the address of the relay
 * (change worker-browsers), so Hermes gets no CDP address in its config or environment.
 */
const cdpRelay =
  cloudBrowserActive()
    ? new CdpRelay({
        port: cdpRelayPort(),
        // A reconnect to the relay must not wake the browser (issue #383); Hermes wakes it with
        // POST /api/browser/ensure before each browser tool call.
        resolveUpstream: async () => cloudBrowserRelayUpstream(),
      })
    : undefined;
if (cdpRelay) {
  void cdpRelay.start().catch((err: Error) => {
    console.warn(`[cdp-relay] failed to start: ${err.message}`);
  });
}

const runner = new HermesApiRunner({
  binary: HERMES_BIN,
  cdpUrl: cloudBrowserActive() ? "" : BROWSER_CDP_URL,
  browserProvider: cloudBrowserActive() ? JOSHU_BROWSER_PROVIDER : undefined,
  apiBaseUrl: HERMES_API_BASE_URL,
  apiKey: HERMES_API_KEY,
  autoStartGateway: HERMES_API_AUTO_START,
});
const realtimeGoalBroker = new RealtimeGoalBroker(PROJECT_ROOT, undefined, {
  outboxSenders: (broker) => createOwnerOutboxSenders(PROJECT_ROOT, broker),
});
// Change owner-projects: each open realtime goal becomes a task once (task 9.2), and the broker
// routes no owner messages. The Kanban bridge is a subprocess, so it works at start.
startTaskSnapshotRefresh(PROJECT_ROOT);
void migrateRealtimeGoalsToTasks(PROJECT_ROOT)
  .then((r) => console.info("[owner-projects] migration", JSON.stringify(r)))
  .catch((e) => console.warn("[owner-projects] migration failed", (e as Error).message));
// The broker stays constructed for the call presence, the voice routes, and callbacks; only its
// outbox runs (live call offers, callbacks after a callback yes), not its goal ticks.
const outboxPass = setInterval(() => {
  void realtimeGoalBroker.dispatchOutbox().catch((error: unknown) => {
    console.warn(`[owner-outbox] realtime-goal outbox pass failed: ${(error as Error).message}`);
  });
}, 10_000);
outboxPass.unref?.();
// The outbox of tasks (change owner-projects): the live call and the callback come from the
// realtime-goal outbox, which keeps the call presence and places callbacks.
configureOwnerProjectsOutbox({
  liveCall: async () => {
    const { presence } = await realtimeGoalBroker.ownerOutbox.snapshot();
    return ownerOnCall(presence, Date.now()) ? (presence.activeCall?.callSid ?? null) : null;
  },
  handoffCallback: async (item) => {
    const answer = await realtimeGoalBroker.ownerOutbox.addAnswer({
      jobId: `owner-task:${item.id}`,
      origin: { channel: "pstn_voice", sessionKey: "pstn:owner" },
      title: item.title,
      text: item.text,
      routeOverride: "voice",
      singleTry: true,
    });
    realtimeGoalBroker.kickOutbox();
    return { ok: true, brokerItemId: answer.id };
  },
  handoffState: async (brokerItemId) => {
    const item = await realtimeGoalBroker.ownerOutbox.get(brokerItemId);
    if (!item) return "gone";
    if (item.state === "heard") return "heard";
    return item.state === "ready" || item.state === "offered" ? "open" : "gone";
  },
});
startOwnerProjectsOutbox(PROJECT_ROOT);
// No gateway restarts (MCP reload, env sync) while the owner is on a live call.
runner.addGatewayBusyProbe(() => realtimeGoalBroker.gatewayBusyReason());
// Voice think turns with a time budget; answers nobody heard go to the owner outbox.
const inlineJobs = new InlineJobs(runner, realtimeGoalBroker, PROJECT_ROOT, realtimeGoalBroker.store.directory);
void inlineJobs.recover().catch((error: unknown) => {
  console.warn(`[inline-jobs] recovery failed: ${(error as Error).message}`);
});

// jChat on the Hermes gateway socket (change jchat-full-chat): the session index and the uploads of the relay.
const JCHAT_HERMES_HOME = process.env.HERMES_HOME || path.join(homedir(), ".hermes");
const jchatSessionIndex = new JChatSessionIndex(joshuStateDir(PROJECT_ROOT));
const jchatUploads = new JChatUploadStore(joshuStateDir(PROJECT_ROOT));
const jchatDevices = new JChatDeviceLog(joshuStateDir(PROJECT_ROOT));
const officeUse = new OfficeUseLog(joshuStateDir(PROJECT_ROOT));
const jchatRelayWss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 1024 * 1024 });

const camofoxSession = new CamofoxSessionCoordinator({
  camofoxUrl: CAMOFOX_URL,
  cdpUrl: cloudBrowserActive() ? "" : BROWSER_CDP_URL,
  userId: HITL_CAMOFOX_USER_ID,
  sessionKey: HITL_CAMOFOX_SESSION_KEY,
  singleTab: HITL_CAMOFOX_SINGLE_TAB,
  viewportWidth: cloudBrowserActive() ? CLOUD_BROWSER_SCREEN.width : CAMOFOX_VIEWPORT_WIDTH,
  viewportHeight: cloudBrowserActive() ? CLOUD_BROWSER_SCREEN.height : CAMOFOX_VIEWPORT_HEIGHT,
  lockViewport: cloudBrowserActive(),
});
if (cloudBrowserActive()) {
  const idleMs = cloudBrowserIdleTimeoutMs();
  startCloudBrowserLifecycle({
    idleMs,
    busy: () =>
      browserAgentPhase() === "running" ||
      pendingHandoffBlocksCloudBrowser(PROJECT_ROOT) ||
      hermesBrowserActivityRecent(120_000),
    onCdp: async (cdpUrl) => {
      camofoxSession.useCdpUrl(cdpUrl);
      // The live view shows the active page; follow sign-in popups for the owner.
      startCloudBrowserActivePage(cdpUrl);
      await fillCloudBrowserWindow(cdpUrl).catch((err: Error) => {
        console.warn(`[cloud-browser] window fill skipped: ${err.message}`);
      });
      // Same endpoint for Hermes; the new generation tells it to reconnect.
      cdpRelay?.rotate();
    },
    // browser_handoff_status tells the companion why a staged page is gone.
    onStop: (reason) => markHandoffsBrowserStopped(PROJECT_ROOT, reason),
  });
  // One Browser Use Cloud browser for each worker and each run of a Hermes cron job.
  startWorkerBrowserLifecycle({
    handoffPending: (name) => getPendingHandoffForBrowser(PROJECT_ROOT, name) !== null,
    onStop: (name, reason) => {
      markHandoffsBrowserStopped(PROJECT_ROOT, reason, Date.now(), name);
    },
    kanbanTask: async (taskId, board) => {
      const result = await callKanbanBridge({ action: "show", task_id: taskId, ...(board ? { board } : {}) });
      return result.success && result.task ? { status: result.task.status, title: result.task.title } : null;
    },
    cronJobName: async (jobId) => {
      const result = await callCronBridge({ action: "list", include_disabled: true });
      return result.jobs?.find((job) => job.job_id === jobId)?.name;
    },
  });
}

/** The browser session object of each browser handoff: the shared one, or one of a worker browser. */
const handoffSessions = new HandoffBrowserSessions<CamofoxSessionCoordinator>({
  shared: camofoxSession,
  workerCdpUrl: workerBrowserCdpUrl,
  open: (cdpUrl, browser) =>
    new CamofoxSessionCoordinator({
      camofoxUrl: CAMOFOX_URL,
      cdpUrl,
      userId: HITL_CAMOFOX_USER_ID,
      sessionKey: `handoff-${browser}`,
      // The tabs of a worker browser belong to the worker: the one-tab rule is for the shared browser.
      singleTab: false,
      viewportWidth: CLOUD_BROWSER_SCREEN.width,
      viewportHeight: CLOUD_BROWSER_SCREEN.height,
      lockViewport: true,
    }),
});

const dockerSupervisor = new DockerSupervisor({
  dockerBin: DOCKER_BIN,
  containerName: CAMOFOX_CONTAINER,
  enabled: CAMOFOX_AUTO_RESTART,
  cooldownMs: CAMOFOX_RESTART_COOLDOWN_MS,
});

let lastCamofoxBootstrapAt = 0;

/** Start URL for bootstrap — pinned checkout page wins during pending owner handoff
 *  unless the user already progressed on the same origin (OAuth callback, etc.). */
function resolveCamofoxBootstrapUrl(): string | undefined {
  const pinUrl = getPendingHandoffPinUrl(PROJECT_ROOT);
  const lastUrl = runner.getLastBrowserUrl();
  if (pinUrl && lastUrl) {
    try {
      const pin = new URL(pinUrl);
      const last = new URL(lastUrl);
      if (pin.origin === last.origin && pin.pathname !== last.pathname) {
        if (/\/authentication\/.+\/callback/i.test(last.pathname) || last.searchParams.has("code")) {
          return `${last.origin}/`;
        }
        return `${last.origin}${last.pathname}`;
      }
    } catch {
      /* keep pin */
    }
  }
  if (pinUrl && !isBlankBrowserUrl(pinUrl)) return pinUrl;
  return isBlankBrowserUrl(CAMOFOX_START_URL) ? undefined : CAMOFOX_START_URL;
}

/** Open CAMOFOX_START_URL (default joshu.me) when Camofox has no tab or only a blank page. */
async function bootstrapCamofoxStartUrl(force = false): Promise<void> {
  const now = Date.now();
  if (!force && now - lastCamofoxBootstrapAt < 5_000) return;
  lastCamofoxBootstrapAt = now;

  try {
    const health = await fetch(`${CAMOFOX_URL.replace(/\/+$/, "")}/health`, { signal: AbortSignal.timeout(3_000) });
    if (!health.ok) return;

    // Retry once — a brief /tabs glitch must not treat a live session as missing
    // (ensureTab used to navigate existing tabs to CAMOFOX_START_URL).
    let tab = await camofoxSession.currentTab().catch(() => undefined);
    if (!tab) {
      tab = await camofoxSession.currentTab().catch(() => undefined);
    }
    // No tab after a cold boot: always create one so jWeb has a live page.
    // Omit the URL when the start URL is about:blank.
    const bootstrapUrl = resolveCamofoxBootstrapUrl();
    if (!tab) {
      tab = await camofoxSession.ensureTab(bootstrapUrl);
      runner.rememberBrowserTarget(tab.url, HITL_CAMOFOX_USER_ID);
      console.log(`[joshu] shared browser opened bootstrap URL: ${tab.url}`);
    } else if (isBlankBrowserUrl(tab.url) && bootstrapUrl) {
      tab = await camofoxSession.ensureTab(bootstrapUrl);
      runner.rememberBrowserTarget(tab.url, HITL_CAMOFOX_USER_ID);
      console.log(`[joshu] shared browser opened bootstrap URL: ${tab.url}`);
    }
    await camofoxSession.fitViewport(tab.tabId).catch((err: Error) => {
      console.warn(`[joshu] shared browser viewport fit skipped: ${err.message}`);
    });
    const metrics = await camofoxSession.readViewportMetrics(tab.tabId);
    const targetW = CAMOFOX_VIEWPORT_WIDTH;
    const targetH = CAMOFOX_VIEWPORT_HEIGHT;
    if (metrics && Math.abs(metrics.innerWidth - targetW) > 8) {
      console.warn(
        `[joshu] shared browser layout width is ${metrics.innerWidth}px (expected ~${targetW}px). ` +
          `Restart the local Chromium container: bash scripts/ensure-camofox-container.sh`,
      );
    }
  } catch (err) {
    console.warn(`[joshu] shared browser start URL bootstrap skipped: ${(err as Error).message}`);
  }
}

/** Keep Joshu's view aligned with the single shared HITL tab Hermes should adopt. */
async function alignSharedBrowserTab(opts: { observe?: boolean } = {}): Promise<{
  tab?: Awaited<ReturnType<CamofoxSessionCoordinator["currentTab"]>>;
  observation?: Awaited<ReturnType<CamofoxSessionCoordinator["observe"]>>;
}> {
  const tab = await camofoxSession.enforceSingleTab().catch(() => undefined);
  if (!tab) return {};

  if (opts.observe) {
    const observation = await camofoxSession.observe(tab).catch((err: Error) => {
      console.warn(`[joshu] failed to observe shared browser tab: ${err.message}`);
      return undefined;
    });
    const url = observation?.url ?? tab.url;
    runner.rememberBrowserTarget(url, HITL_CAMOFOX_USER_ID);
    return {
      tab: observation?.tab ?? { ...tab, url },
      observation,
    };
  }

  runner.rememberBrowserTarget(tab.url, HITL_CAMOFOX_USER_ID);
  return { tab };
}

/**
 * The Joshu context of one jChat turn: the owner's time, the shared browser state, and the setup mention
 * (at most once a day, change owner-setup-board). Both the old stream route and the jChat relay use it,
 * so a jChat turn gets the same context on both transports (change jchat-full-chat, D5).
 */
async function prepareJChatTurnContext(opts: {
  userText: string;
  ownerText: string;
  browserSyncOverride?: BrowserSyncMode;
}): Promise<HermesChatMessage[]> {
  if (isComposioEnabled()) {
    await syncComposioHermesMcp(PROJECT_ROOT).catch(() => undefined);
  }
  await runner.ensureGatewayReady().catch(() => undefined);
  const priorUrl = runner.getLastBrowserUrl();
  const aligned = await alignSharedBrowserTab({ observe: false });
  const tab = aligned.tab;
  const currentUrl = tab?.url;
  const syncMode = opts.browserSyncOverride ?? browserSyncModeFromEnv();
  const syncLevel = resolveBrowserSyncLevel({
    userText: opts.userText,
    priorUrl,
    currentUrl,
    hasTab: Boolean(tab),
    mode: syncMode,
  });

  let browserObservation: string | undefined;
  if (syncLevel === "full" && tab) {
    const observation = await camofoxSession.observe(tab).catch((err: Error) => {
      console.warn(`[joshu] hermes-chat browser observe failed: ${err.message}`);
      return undefined;
    });
    if (observation) {
      const url = observation.url ?? observation.tab.url;
      runner.rememberBrowserTarget(url, HITL_CAMOFOX_USER_ID);
      browserObservation = formatBrowserObservation(observation);
    }
  } else if (currentUrl) {
    runner.rememberBrowserTarget(currentUrl, HITL_CAMOFOX_USER_ID);
  }

  const browserContext =
    syncLevel === "off"
      ? null
      : buildBrowserSyncSystemMessage({
          level: syncLevel,
          currentUrl: currentUrl ?? tab?.url,
          title: tab?.title,
          browserObservation,
          priorUrl,
        });

  const turnSystemMessages = buildTurnSystemMessages(PROJECT_ROOT, { browser: browserContext });
  const setupMention = opts.ownerText
    ? await takeSetupMention(PROJECT_ROOT, "jchat").catch(() => null)
    : null;
  if (setupMention) {
    turnSystemMessages.push({ role: "system", content: setupMentionInstruction(setupMention) });
  }
  return turnSystemMessages;
}

/**
 * The note that the old jChat page sent as its system prompt on each turn. The relay sends it in the
 * turn context, so the companion keeps the same jChat guidance (change jchat-full-chat).
 */
const JCHAT_SURFACE_NOTE =
  "You are Hermes Agent running inside Joshu's ArozOS desktop, in jChat. Use markdown, concise explanations, and tools when useful. " +
  "For outbound email, send from the agent Nylas mailbox via mcp_joshu_connectors_nylas_send_message (joshu-connectors MCP) — not Composio Gmail send, not browser Gmail login, not execute_code or curl to the Joshu REST API. " +
  "For mail find/search/recall, load joshu-mail skill (gbrain → mirrors → Composio workbench). " +
  "For meeting follow-up status (blocked meetings, outreach sent?, scheduling threads), load ea-scheduling via skill_view and call scheduling_list_meeting_tasks before claiming mail was not sent. " +
  "Use Composio MCP for Slack, GitHub, Notion, and other connected apps without local mirrors. " +
  "To open a desktop app or file on screen, use desktop_open (module name or path under joshu's files). " +
  "If a tool needs authentication, ask them to open the Connectors desktop app or complete the OAuth link you receive.";

function hindsightHeaders(): Record<string, string> {
  return HINDSIGHT_API_KEY ? { Authorization: `Bearer ${HINDSIGHT_API_KEY}` } : {};
}

function addQueryIfPresent(target: URLSearchParams, source: Request["query"], name: string): void {
  const value = source[name];
  const first = Array.isArray(value) ? value[0] : value;
  if (typeof first === "string" && first.trim()) target.set(name, first.trim());
}

/** A GET to Hindsight, or a POST when `jsonBody` is given (request code in src/hindsightClient.ts). */
function proxyHindsightJson(
  pathname: string,
  query = new URLSearchParams(),
  jsonBody?: unknown,
): Promise<{ status: number; body: unknown }> {
  return hindsightJson(pathname, query, jsonBody, { apiUrl: HINDSIGHT_API_URL, bankId: HINDSIGHT_BANK_ID, apiKey: HINDSIGHT_API_KEY });
}

function buildAppRouter(): {
  router: Router;
  hermesDashboardProxy:
    | (ReturnType<typeof createProxyMiddleware> & {
        upgrade?: (req: unknown, socket: unknown, head: unknown) => void;
      })
    | undefined;
} {
  const router = express.Router();
  router.use(morgan("dev"));

  registerTwilioVoiceRoutes(router, runner, PUBLIC_BASE_PATH);
  registerRealtimeGoalVoiceRoutes(router, realtimeGoalBroker, PUBLIC_BASE_PATH);
  registerInlineJobRoutes(router, inlineJobs);
  registerTwilioSmsRoutes(router, PUBLIC_BASE_PATH);
  setProactiveHermesRunner(runner);
  // Hermes caches the timezone per process: after the owner sets or changes it,
  // fix the stored cron next_run_at values and restart the gateway (deferred while busy).
  setOwnerTimezoneChangeHandler(async (timezone) => {
    try {
      const { realigned } = await realignHermesCronToOwnerTimezone();
      if (realigned > 0) {
        console.info(`[hermes-timezone] realigned ${realigned} cron job(s) to ${timezone}`);
      }
    } finally {
      runner.scheduleGatewayMcpReload(`owner timezone changed to ${timezone}`);
    }
  });

  registerBrainRoutes(router);
  // Share-chat JSON routes register after express.json() below.
  // files routes (incl. POST /write) also need express.json() — see below.

  const featureChecks = new FeatureCheckRunner(
    boxFeatureChecks({
      fetch,
      hermesConfigPath: hermesConfigPath(hermesHome()),
      exaKey: exaApiKey,
      hindsight: {
        enabled: () => envOr("JOSHU_HINDSIGHT_ENABLED", "auto") !== "false",
        apiUrl: HINDSIGHT_API_URL,
        bankId: HINDSIGHT_BANK_ID,
        headers: hindsightHeaders,
      },
      socialSourcesHealth: () => socialSourcesHealth(),
      publicApps: () => publicAppsHealth(PROJECT_ROOT),
    }),
  );
  featureChecks.start();
  registerInstanceHealthRoutes(router, {
    whiteboardMedia: cachedWhiteboardMediaUsage(
      () => resolveJoshuFilesPaths(process.cwd())?.filesRoot ?? null,
    ),
    probeHermes: async () => {
      const running = await runner.probeGatewayHealth();
      if (!runner.isAutoStartGateway() && !running) {
        return { available: true };
      }
      return { available: running };
    },
    probeCamofox: async () => {
      try {
        const health = await fetch(`${CAMOFOX_URL.replace(/\/+$/, "")}/health`, {
          signal: AbortSignal.timeout(3_000),
        });
        return { reachable: health.ok };
      } catch {
        return { reachable: false };
      }
    },
    probeHindsight: () => probeHindsightHealth(HINDSIGHT_API_URL),
    probeGbrain: probeGbrainHealth,
    probeConnectorsMcp: async () => {
      const ok = await probeMcpHttpHealth(resolveConnectorsMcpHealthUrl());
      return { ok };
    },
    connectorsMcpRequired: isConnectorsMcpRequiredForHealth(),
    probeTwilio: async () => {
      if (!process.env.TWILIO_AUTH_TOKEN?.trim()) return { ok: true };
      const available = await runner.probeGatewayHealth();
      return { ok: available };
    },
    capabilities: () => featureChecks.report(),
  });

  // Raw body routes must register before express.json().
  registerShareChatSlackEventsRoute(router);
  registerShareChatComposioTriggersRoute(router);
  registerShareChatTeamsBotRoute(router);
  // jChat uploads (change jchat-full-chat, D6): one file per request, the name in X-File-Name.
  router.post(
    "/api/jchat/uploads",
    express.raw({ limit: "26mb", type: () => true }),
    async (req: Request, res: Response) => {
      if (!(await verifyArozosDesktopSession(req))) {
        return res.status(403).json({ error: "authenticated desktop session required" });
      }
      const body = req.body;
      if (!Buffer.isBuffer(body)) return res.status(400).json({ error: "The file is empty." });
      let name = "file";
      try {
        name = decodeURIComponent(String(req.headers["x-file-name"] ?? "file"));
      } catch {
        /* keep the default name */
      }
      try {
        const upload = await jchatUploads.save({ name, mime: String(req.headers["content-type"] ?? ""), bytes: body });
        return res.json({ id: upload.id, name: upload.name, mime: upload.mime, size: upload.size });
      } catch (error) {
        if (error instanceof UploadLimitError) return res.status(413).json({ error: error.message });
        console.warn(`[jchat] upload failed: ${(error as Error).message}`);
        return res.status(500).json({ error: "The file could not be saved." });
      }
    },
    (error: unknown, _req: Request, res: Response, _next: NextFunction) => {
      const tooBig = (error as { type?: string })?.type === "entity.too.large";
      res.status(tooBig ? 413 : 400).json({ error: tooBig ? "Each file can be up to 25 MB." : "The file could not be read." });
    },
  );
  // The file of a jChat upload, for the chip of an owner message (change jchat-history-attachments, D3).
  router.get("/api/jchat/uploads/:id/file", async (req: Request, res: Response) => {
    if (!(await verifyArozosDesktopSession(req))) {
      return res.status(403).json({ error: "authenticated desktop session required" });
    }
    const found = jchatUploads.fileOf(String(req.params.id ?? ""));
    // The owner opens this in a browser tab, so the answer is a sentence, not JSON.
    if (!found) return res.status(404).type("text/plain").send("This file is no longer on the box. Add it to the chat again if your companion needs it.");
    return res.sendFile(found.file, { headers: uploadFileHeaders(found.upload), dotfiles: "allow" });
  });
  router.post("/api/hermes-chat/transcribe", express.raw({ limit: "15mb", type: "*/*" }), async (req: Request, res: Response) => {
    const body = req.body;
    if (!Buffer.isBuffer(body) || body.length === 0) {
      return res.status(400).json({ error: "Expected raw audio body (WAV)" });
    }

    let tmpDir: string | undefined;
    try {
      tmpDir = await mkdtemp(path.join(tmpdir(), "joshu-stt-"));
      const wavPath = path.join(tmpDir, "clip.wav");
      await writeFile(wavPath, body);

      const { stdout, stderr, code } = await spawnHermesPython("hermes-chat-transcribe.py", [wavPath]);
      const trimmed = stdout.trim();
      const lastLine = trimmed.split("\n").pop() ?? trimmed;

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(lastLine) as Record<string, unknown>;
      } catch {
        console.warn("[joshu] transcribe JSON parse failed:", lastLine.slice(0, 500), stderr);
        return res.status(502).json({
          error: "Hermes transcribe produced invalid JSON",
          stderr: stderr.slice(0, 2000),
          exitCode: code,
        });
      }

      if (!parsed.success) {
        return res.status(502).json({
          success: false,
          transcript: "",
          error: typeof parsed.error === "string" ? parsed.error : "Transcription failed",
        });
      }

      res.json({
        success: true,
        transcript: typeof parsed.transcript === "string" ? parsed.transcript : "",
        provider: parsed.provider,
      });
    } catch (error) {
      console.warn("[joshu] transcribe error:", error);
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    } finally {
      if (tmpDir) await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  router.use(express.json({ limit: "12mb" }));
  // Before any /api/connectors, /api/nylas, or /api/onboarding route (spec connectors-api-access).
  registerConnectorsApiAccess(router);

  registerFilesRoutes(router);
  registerOfficeRoutes(router, {
    projectRoot: PROJECT_ROOT,
    // The two variables are only for local development, where the office editor runs in a container.
    localApiBase: process.env.JOSHU_OFFICE_API_BASE?.trim() || `http://127.0.0.1:${PORT}${PUBLIC_BASE_PATH}`,
    trustLocalhost: process.env.JOSHU_OFFICE_TRUST_LOCALHOST === "1",
    chats: jchatSessionIndex,
  });

  // CP-initiated owner email (needs JSON body; localhost-only inside the handler).
  registerInstanceOwnerEmailRoutes(router, { projectRoot: process.cwd() });
  registerDesktopLoginRoutes(router, {
    ownerUser: () => process.env.JOSHU_AROZ_USER?.trim() ?? "",
    boxHost: () => process.env.CUSTOMER_DOMAIN?.trim() ?? "",
  });

  registerExcalidrawCwmRoutes(router);
  registerWhiteboardMediaRoutes(router);
  registerWhiteboardViewRoutes(router, { projectRoot: PROJECT_ROOT, publicBasePath: PUBLIC_BASE_PATH });
  registerShareChatRoutes(router);

  registerDesktopActionRoutes(router);
  registerAppGuiActionRoutes(router, PROJECT_ROOT);

  registerBoxStateRoutes(router, {
    onHardResetComplete: () => runner.resyncHermesAfterBoxHardReset(),
  });
  registerOnboardingRoutes(router, { projectRoot: PROJECT_ROOT });
  registerBoxSecretsRoutes(router, { projectRoot: PROJECT_ROOT, runner });
  registerAuthRecoveryRoutes(router);
  registerDay0Routes(router, { projectRoot: PROJECT_ROOT });
  registerRealtimeGoalRoutes(router, realtimeGoalBroker);

  registerHermesCronRoutes(router);
  registerResearchRoutes(router, { projectRoot: PROJECT_ROOT });
  registerRouterMediaRoutes(router, { projectRoot: PROJECT_ROOT });
  registerWebProviderRoutes(router, { projectRoot: PROJECT_ROOT });
  registerRecurringRoutes(router, { projectRoot: PROJECT_ROOT, runtime: () => recurringRuntime(PROJECT_ROOT) });
  registerNylasRoutes(router, { projectRoot: PROJECT_ROOT });
  registerComposioRoutes(router, { projectRoot: PROJECT_ROOT, runner });
  registerConnectorComposioRoutes(router, { projectRoot: PROJECT_ROOT, runner });
  registerConnectorRoutes(router, { projectRoot: PROJECT_ROOT, runner });
  registerEaTriageRoutes(router, { projectRoot: PROJECT_ROOT });
  registerProactiveRoutes(router, { projectRoot: PROJECT_ROOT });
  registerOwnerReminderRoutes(router, () => ownerReminderService(PROJECT_ROOT));
  registerOwnerProjectsRoutes(router, () => ownerTasksService(PROJECT_ROOT), PROJECT_ROOT);
  const teams = () =>
    teamService(PROJECT_ROOT, {
      standupModel: getJoshuHermesModel,
      onTeamsChanged: () => runner.applyConfigAndReloadGatewayInBackground("Multiplayer teams changed"),
    });
  registerTeamRoutes(router, { store: () => teamRoomStore(PROJECT_ROOT), service: teams });
  // Team stand-ups made by an older Joshu get the current prompt (full path of the team folder).
  setTimeout(() => {
    void teams()
      .syncStandupPrompts()
      .then((out) => {
        for (const r of out) if (!r.updated) console.warn(`[teams] prompt of the team stand-up of ${r.slug} not updated: ${r.error}`);
      })
      .catch((error: Error) => console.warn(`[teams] team stand-up prompts: ${error.message}`));
  }, 30_000).unref();
  // Existing team stand-ups get the current toolsets (`no_mcp`, spec team-standup).
  void teams()
    .syncStandupJobs()
    .then((synced) => {
      for (const s of synced) {
        if (s.updated) console.info(`[teams] team stand-up of ${s.slug}: toolsets updated`);
        else console.warn(`[teams] team stand-up of ${s.slug}: toolsets not synced: ${s.error}`);
      }
    })
    .catch((error: Error) => console.warn(`[teams] team stand-up toolset sync failed: ${error.message}`));
  // Early team stand-up and waiting team texts (change boss-mode-promise-fixes).
  const wakeMinutes = teamWakeMinutes();
  if (wakeMinutes > 0) {
    let wakeInFlight = false;
    setInterval(() => {
      if (wakeInFlight) return;
      wakeInFlight = true;
      void teams()
        .wakeCheck()
        .catch((error: Error) => console.warn(`[teams] wake check failed: ${error.message}`))
        .finally(() => {
          wakeInFlight = false;
        });
    }, wakeMinutes * 60_000).unref();
  }
  const slackConnect = createSlackConnectController({
    projectRoot: PROJECT_ROOT,
    hermesBinary: HERMES_BIN,
    session: camofoxSession,
    applyToHermes: (onWaiting) => applyMessagingToHermesAndWait(PROJECT_ROOT, runner, onWaiting),
  });
  // Public: the shared browser follows the Slack redirect without a desktop session.
  registerSlackOAuthCallbackRoute(router, slackConnect);
  registerSafetySettingsRoutes(router, { projectRoot: PROJECT_ROOT, hermesBinary: HERMES_BIN, runner, slackConnect });
  registerTelephoneRoutes(router, { projectRoot: PROJECT_ROOT });
  registerOwnerChannelRoutes(router, { projectRoot: PROJECT_ROOT });
  registerOwnerOutboxRoutes(router, { projectRoot: PROJECT_ROOT, apiKey: HERMES_API_KEY });
  // The owner prompt store (change owner-prompt-store). Start ends the owner prompts whose producer
  // was in the process before this start, and starts the expiry timer.
  registerOwnerPromptRoutes(router, {
    projectRoot: PROJECT_ROOT,
    apiKey: HERMES_API_KEY,
    isJChatSession: (sessionId) => jchatSessionIndex.isJChatSession(sessionId),
  });
  try {
    for (const removed of removeLegacyApprovalRecords(PROJECT_ROOT)) console.log(`[owner-prompts] removed ${removed}`);
  } catch (error) {
    console.warn(`[owner-prompts] removal of old approval records failed: ${(error as Error).message}`);
  }
  void ownerPromptStore(PROJECT_ROOT)
    .start()
    .then((cancelled) => {
      if (cancelled.length) console.log(`[owner-prompts] cancelled ${cancelled.length} owner prompt(s) of the last start`);
    })
    .catch((error) => console.warn(`[owner-prompts] start failed: ${(error as Error).message}`));
  // Public apps (change public-apps). No route of the companion sets a public app online: the publish
  // route opens an owner prompt, and the handle listens for the answer of the owner.
  registerPublicAppRoutes(router, {
    projectRoot: PROJECT_ROOT,
    apiKey: HERMES_API_KEY,
    isJChatSession: (sessionId) => jchatSessionIndex.isJChatSession(sessionId),
    chats: jchatSessionIndex,
  }).start();
  registerVoiceScribeRoutes(router, { projectRoot: PROJECT_ROOT });
  registerActionGuardRoutes(router, { projectRoot: PROJECT_ROOT });
  registerBrowserHandoffRoutes(router, { projectRoot: PROJECT_ROOT, handoffSessions, runner });
  registerWorkerBrowserRoutes(router, {
    cloud: cloudBrowserActive,
    sharedRelayUrl: () => cdpRelay?.url ?? "",
    verifyDesktopSession: verifyArozosDesktopSession,
  });
  // The logins screen of jWeb (change saved-logins): the desktop session of the owner only.
  registerSavedLoginsRoutes(router);
  registerBrowserAgentRoutes(router, PROJECT_ROOT);
  registerVoiceWebRoutes(router);

  const joshuApiBase = `http://127.0.0.1:${PORT}${withPublicBase("/api")}`;
  registerAppInvokeRoutes(router, PROJECT_ROOT, joshuApiBase);
  registerAgUiRoutes(router, runner, PROJECT_ROOT, realtimeGoalBroker);

  router.get("/api/hermes-chat/voice-settings", async (_req: Request, res: Response) => {
    try {
      const cfgPath = path.join(getHermesHomeDir(), "config.yaml");
      const raw = await readFile(cfgPath, "utf8").catch(() => "");
      let silenceThreshold = 200;
      let silenceDurationSec = 3;
      if (raw.trim()) {
        try {
          const doc = YAML.parse(raw) as Record<string, unknown> | null | undefined;
          const voice = doc?.voice;
          if (voice && typeof voice === "object" && !Array.isArray(voice)) {
            const v = voice as Record<string, unknown>;
            const st = v.silence_threshold;
            const sd = v.silence_duration;
            if (typeof st === "number" && !Number.isNaN(st)) silenceThreshold = st;
            if (typeof sd === "number" && !Number.isNaN(sd)) silenceDurationSec = sd;
          }
        } catch {
          /* ignore malformed YAML */
        }
      }
      res.json({ ok: true, silenceThreshold, silenceDurationSec });
    } catch (error) {
      res.status(500).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  });

  const hermesDashboardProxy = registerHermesDashboardRoutes(router, {
    proxyPath: hermesDashboardPathSegment(),
    publicBasePath: PUBLIC_BASE_PATH,
  });

  router.use(express.static(PUBLIC_DIR, {
    etag: false,
    extensions: ["html"],
    maxAge: 0,
    setHeaders: (res) => {
      res.setHeader("Cache-Control", "no-store");
    },
  }));

  router.get("/api/status", async (_req: Request, res: Response) => {
    let [hermes, cam, docker] = await Promise.all([
      runner.probe(),
      getCamofoxStatus({ camofoxUrl: CAMOFOX_URL }),
      dockerSupervisor.report(),
    ]);

    if (!cam.camofox.reachable && dockerSupervisor.enabled) {
      docker = await dockerSupervisor.ensureRunning("camofox health probe failed");
      cam = await getCamofoxStatus({ camofoxUrl: CAMOFOX_URL, timeoutMs: 5_000 });
    }

    // Do not bootstrap on status poll — every 8s from jWeb was treating blank/proxy
    // errors as a cue to ensureTab(START_URL) and fought mid-flow Slack work.
    // Bootstrap only on boot / fit-viewport / explicit restart (force=true callers).
    const currentTab = await camofoxSession.currentTab().catch(() => undefined);
    if (currentTab) {
      runner.rememberBrowserTarget(currentTab.url, HITL_CAMOFOX_USER_ID);
    }

    const liveView = cloudBrowserActive()
      ? { mode: "cloud" as const }
      : { mode: "screencast" as const, websocketPath: SCRENCAST_WS_PATH };
    const report: StatusReport = {
      hermes: { available: hermes.available, binary: HERMES_BIN, version: hermes.version, error: hermes.error },
      camofox: cam.camofox,
      docker,
      liveView,
      browserAgent: { phase: browserAgentPhase() },
      browserViewport: cloudBrowserActive()
        ? { width: CLOUD_BROWSER_SCREEN.width, height: CLOUD_BROWSER_SCREEN.height }
        : { width: CAMOFOX_VIEWPORT_WIDTH, height: CAMOFOX_VIEWPORT_HEIGHT },
      activeSessionId: runner.getActiveSessionId(),
      lastBrowserUrl: runner.getLastBrowserUrl(),
      lastCamofoxUserId: runner.getLastCamofoxUserId() ?? HITL_CAMOFOX_USER_ID,
    };
    res.json(report);
  });

  router.post("/api/camofox/restart", async (_req: Request, res: Response) => {
    if (cloudBrowserActive()) {
      // Browser Use Cloud: stop the shared browser and start a new one on the same profile.
      // The Hermes gateway keeps running; its next browser_* call gets the new address.
      try {
        await restartCloudBrowserForOwner();
        res.json({ ok: true, cloud: true });
      } catch (err) {
        console.warn(`[cloud-browser] restart by the owner failed: ${(err as Error).message}`);
        res.status(502).json({ ok: false, cloud: true, error: "browser_unavailable" });
      }
      return;
    }
    const docker = await dockerSupervisor.restart("manual API request");
    const cam = await getCamofoxStatus({ camofoxUrl: CAMOFOX_URL, timeoutMs: 5_000 });
    await bootstrapCamofoxStartUrl(true);
    res.json({ docker, camofox: cam.camofox });
  });

  router.post("/api/camofox/sync", async (_req: Request, res: Response) => {
    try {
      await runner.ensureGatewayReady().catch(() => undefined);
      const priorUrl = runner.getLastBrowserUrl();
      const aligned = await alignSharedBrowserTab({ observe: true });
      const currentUrl = aligned.observation?.url ?? aligned.tab?.url;
      res.json({
        ok: true,
        tab: aligned.tab,
        currentUrl,
        priorUrl,
        urlChanged: Boolean(priorUrl && currentUrl && priorUrl !== currentUrl),
      });
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  });

  /** Hermes browser_* tools call this to reset the cloud idle timer. Localhost only. */
  router.post("/api/browser/touch", (req: Request, res: Response) => {
    if (!isDirectLocalhostRequest(req)) {
      res.status(403).json({ error: "browser touch is localhost-only" });
      return;
    }
    if (cloudBrowserActive()) noteHermesBrowserActivity();
    res.json({ ok: true });
  });

  /**
   * The `pre_tool_call` hook of plugin joshu-runtime-guard calls this before each Hermes browser
   * call, with the task id and the session id of Hermes and the Kanban task id of the caller.
   * Cloud: the answer has the session name that Joshu sets for the call ("" = the shared
   * browser), and the route wakes the shared browser or starts the worker browser of the name.
   * Local backends: no-op. Localhost only.
   */
  router.post("/api/browser/ensure", async (req: Request, res: Response) => {
    if (!isDirectLocalhostRequest(req)) {
      res.status(403).json({ error: "browser ensure is localhost-only" });
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    const answer = await browserEnsureAnswer(browserCallerFromBody(req.body), {
      cloud: cloudBrowserActive(),
      ensureShared: async () => {
        const live = await ensureLiveCloudBrowser();
        return cdpRelay ? { cdpUrl: cdpRelay.url, generation: cdpRelay.generation } : { cdpUrl: live.cdpUrl };
      },
      takeNotice: (browser) => takeCloudBrowserRestartNotice(Date.now(), browser),
    });
    res.status(answer.status).json(answer.body);
  });

  /** Sidecar reads the cloud CDP socket. Localhost only. Do not log the URL. */
  router.get("/api/browser/cdp", (req: Request, res: Response) => {
    if (!isDirectLocalhostRequest(req)) {
      res.status(403).json({ error: "browser cdp is localhost-only" });
      return;
    }
    const cdpUrl = cloudCdpUrl();
    if (!cdpUrl) {
      res.status(404).json({ error: "browser_not_running" });
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.json({ cdpUrl });
  });

  /**
   * Gated picture URL. jWeb needs a desktop session. The phone needs the
   * signed handoff link and the box-password cookie. The URL is not on /api/status.
   */
  router.get("/api/browser/live-frame", async (req: Request, res: Response) => {
    const handoffViewer = browserHandoffViewerAllowed(req);
    const allowed = handoffViewer || (await verifyArozosDesktopSession(req));
    if (!allowed) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }
    if (!cloudBrowserActive()) {
      res.status(404).json({ error: "cloud_browser_off" });
      return;
    }
    // jWeb asks for the browser chrome of Browser Use (tabs, address bar). The phone
    // handoff page keeps the page only.
    const browserChrome = !handoffViewer && String(req.query.chrome || "").trim() === "1";
    // A worker browser: the browser of the handoff for a handoff page, and the row that the owner
    // picked in the browser list for jWeb. No command changes the page of any browser.
    const workerBrowser = handoffViewer
      ? browserOfHandoffViewer(req, PROJECT_ROOT)
      : String(req.query.browser || "").trim();
    if (workerBrowser) {
      const url = workerBrowserLiveUrl(workerBrowser, { browserChrome });
      if (!url) {
        res.status(404).json({ error: "browser_not_running" });
        return;
      }
      const waitsForOwner = getPendingHandoffForBrowser(PROJECT_ROOT, workerBrowser) !== null;
      if (handoffViewer) touchWorkerBrowser(workerBrowser);
      res.setHeader("Cache-Control", "no-store");
      // jWeb shows a worker browser as view only while the worker uses it. The owner can type in
      // it while it waits for the owner in a browser handoff.
      res.json({
        url,
        browserId: workerBrowserId(workerBrowser),
        browser: workerBrowser,
        agentDriving: !handoffViewer && !waitsForOwner,
      });
      return;
    }
    try {
      // Active session: touch only when a real viewer is active (handoff or visible jWeb tab).
      const viewerActive =
        handoffViewer || String(req.query.viewer || "").trim().toLowerCase() === "active";
      if (cloudBrowserSessionActive()) {
        if (viewerActive) touchCloudBrowser();
        const url = cloudLiveFrameUrl({ browserChrome });
        if (!url) {
          res.status(503).json({ error: "live_frame_unavailable" });
          return;
        }
        res.setHeader("Cache-Control", "no-store");
        res.json({ url, browserId: cloudBrowserId(), agentDriving: browserAgentPhase() === "running" });
        return;
      }
      // Cold start: debounce desktop jWeb so a one-shot window restore does not spin up
      // Browser Use while the owner is asleep. Real viewers poll every 8s; handoff skips.
      const { shouldEnsure } = handoffViewer ? { shouldEnsure: true } : noteLiveFramePoll();
      if (!shouldEnsure) {
        res.setHeader("Cache-Control", "no-store");
        res.json({ url: null, warming: true, agentDriving: false });
        return;
      }
      await ensureCloudBrowser();
      const url = cloudLiveFrameUrl({ browserChrome });
      if (!url) {
        res.status(503).json({ error: "live_frame_unavailable" });
        return;
      }
      res.setHeader("Cache-Control", "no-store");
      res.json({ url, browserId: cloudBrowserId(), agentDriving: browserAgentPhase() === "running" });
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  });

  router.post("/api/camofox/fit-viewport", async (_req: Request, res: Response) => {
    try {
      // Cloud browser starts from debounced live-frame, navigate, warm, or browser_task.
      if (cloudBrowserActive()) {
        if (!cloudBrowserSessionActive()) {
          res.json({
            ok: true,
            skipped: true,
            width: CLOUD_BROWSER_SCREEN.width,
            height: CLOUD_BROWSER_SCREEN.height,
          });
          return;
        }
        touchCloudBrowser();
      }
      // Also the jWeb warm path after a browser restart — creates a
      // tab when health shows browserConnected:false.
      await bootstrapCamofoxStartUrl(true);
      let tab = (await alignSharedBrowserTab()).tab;
      if (!tab) {
        tab = await camofoxSession.ensureTab(resolveCamofoxBootstrapUrl());
        runner.rememberBrowserTarget(tab.url, HITL_CAMOFOX_USER_ID);
      }
      await camofoxSession.fitViewport(tab.tabId);
      const metrics = await camofoxSession.readViewportMetrics(tab.tabId);
      res.json({
        ok: true,
        width: cloudBrowserActive() ? CLOUD_BROWSER_SCREEN.width : CAMOFOX_VIEWPORT_WIDTH,
        height: cloudBrowserActive() ? CLOUD_BROWSER_SCREEN.height : CAMOFOX_VIEWPORT_HEIGHT,
        tab,
        metrics,
      });
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  });

  // Agent/kanban warm alias — same bootstrap as fit-viewport without viewport resize.
  router.post("/api/camofox/warm", async (_req: Request, res: Response) => {
    try {
      if (cloudBrowserActive()) {
        await ensureCloudBrowser();
        touchCloudBrowser();
      }
      await bootstrapCamofoxStartUrl(true);
      let tab = (await alignSharedBrowserTab()).tab;
      if (!tab) {
        tab = await camofoxSession.ensureTab(resolveCamofoxBootstrapUrl());
        runner.rememberBrowserTarget(tab.url, HITL_CAMOFOX_USER_ID);
      }
      res.json({ ok: true, warmed: true, tab });
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  });

  router.post("/api/camofox/shim", async (_req: Request, res: Response) => {
    const { tab } = await alignSharedBrowserTab();
    res.json({ ok: true, tab });
  });

  /** Navigate the shared HITL tab via Playwright (jWeb URL bar). */
  router.post("/api/camofox/navigate", async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as { url?: unknown };
      const raw = typeof body.url === "string" ? body.url.trim() : "";
      if (cloudBrowserActive()) await ensureCloudBrowser();
      if (!raw) return res.status(400).json({ error: "url is required" });
      let url: string;
      try {
        url = new URL(raw.includes("://") ? raw : `https://${raw}`).toString();
      } catch {
        return res.status(400).json({ error: `url is not a valid URL: ${raw}` });
      }
      await runner.ensureGatewayReady().catch(() => undefined);
      const tab = await camofoxSession.ensureTab(url, { navigateExisting: true });
      runner.rememberBrowserTarget(tab.url, HITL_CAMOFOX_USER_ID);
      const observation = await camofoxSession.observe(tab).catch((err: Error) => {
        console.warn(`[joshu] shared browser navigate observe failed: ${err.message}`);
        return undefined;
      });
      res.json({
        ok: true,
        tab,
        currentUrl: observation?.url ?? tab.url,
        title: observation?.title ?? tab.title,
      });
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  });

  /** Paste/type into the focused page control via Playwright (correct braces/JSON). */
  router.post("/api/camofox/insert-text", async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as { text?: unknown; selectAll?: unknown };
      const text = typeof body.text === "string" ? body.text : "";
      if (!text) return res.status(400).json({ error: "text is required" });
      const selectAll = body.selectAll === true;
      await camofoxSession.insertText(text, { selectAll });
      const tab = await camofoxSession.currentTab().catch(() => undefined);
      res.json({ ok: true, chars: text.length, tab });
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  });

  /**
   * Scroll / page-nav through Playwright.
   * jWeb bridges host wheel + Arrow/Page/Home/End here when the live view is engaged.
   */
  router.post("/api/camofox/scroll", async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as { direction?: unknown; amount?: unknown; key?: unknown };
      if (typeof body.key === "string" && body.key.trim()) {
        await camofoxSession.pressKey(body.key.trim());
        res.json({ ok: true, key: body.key.trim() });
        return;
      }
      const rawDir = typeof body.direction === "string" ? body.direction.toLowerCase() : "down";
      const direction = (["up", "down", "left", "right"].includes(rawDir) ? rawDir : "down") as
        | "up"
        | "down"
        | "left"
        | "right";
      const amount = typeof body.amount === "number" ? body.amount : Number(body.amount);
      await camofoxSession.scrollPage({
        direction,
        amount: Number.isFinite(amount) ? amount : undefined,
      });
      res.json({ ok: true, direction, amount: Number.isFinite(amount) ? amount : 400 });
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  });

  /** Copy selection / focused Slack token from the shared browser. */
  router.post("/api/camofox/copy-selection", async (_req: Request, res: Response) => {
    try {
      const text = await camofoxSession.readSelection();
      res.json({ ok: true, text, chars: text.length });
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  });

  // Clears HITL history and recycles the Hermes gateway (stop + start). Used by
  // jWeb browser restart / forget-session — must not leave :8642 down.
  router.post("/api/hermes/reset", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { purgeTabs?: boolean };
    await runner.reset();
    let closedTabs = 0;
    if (body.purgeTabs) {
      const before = await camofoxSession.listTabs().catch(() => []);
      await camofoxSession.closeAllTabs().catch(() => undefined);
      closedTabs = before.length;
    }
    res.json({ ok: true, closedTabs });
  });

  router.get("/api/hermes/gateway", async (_req: Request, res: Response) => {
    try {
      const status = await runner.getGatewayStatus();
      res.json({ ok: true, ...status, apiBaseUrl: HERMES_API_BASE_URL });
    } catch (error) {
      res.status(500).json({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  router.post("/api/hermes/gateway", async (req: Request, res: Response) => {
    const enabled = (req.body as { enabled?: unknown } | undefined)?.enabled;
    if (typeof enabled !== "boolean") {
      res.status(400).json({ error: "enabled (boolean) is required" });
      return;
    }
    try {
      writeHermesGatewayPreference(PROJECT_ROOT, enabled);
      const status = await runner.setGatewayEnabled(enabled);
      res.json({ ok: true, ...status, apiBaseUrl: HERMES_API_BASE_URL });
    } catch (error) {
      res.status(500).json({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  router.get("/api/hermes-chat/status", async (req: Request, res: Response) => {
    try {
      // Status is polled by jChat — keep it fast; Composio sync runs on stream/connect routes.
      if (req.query.after_mcp_boot === "1") {
        await runner.prepareGatewayAfterMcpBoot();
      } else {
        await runner.ensureGatewayReady();
      }
      res.json({
        ok: true,
        apiBaseUrl: HERMES_API_BASE_URL,
        composio: { enabled: isComposioEnabled() },
      });
    } catch (error) {
      res.status(503).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  });

  router.get("/api/hermes-chat/sessions", async (req: Request, res: Response) => {
    const limitRaw = Number(req.query.limit);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(1, limitRaw), 80) : 40;
    try {
      await runner.ensureGatewayReady().catch(() => undefined);
      const { listJchatHermesSessions } = await import("./hermesChatSessions.js");
      const sessions = await listJchatHermesSessions(limit);
      res.json({ ok: true, sessions });
    } catch (error) {
      res.status(503).json({
        ok: false,
        sessions: [],
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  router.get("/api/hermes-chat/sessions/:sessionId/messages", async (req: Request, res: Response) => {
    const sessionId = readString(req.params.sessionId);
    if (!sessionId) return res.status(400).json({ error: "sessionId is required" });
    try {
      await runner.ensureGatewayReady().catch(() => undefined);
      const { loadJchatSessionMessages } = await import("./hermesChatSessions.js");
      const payload = await loadJchatSessionMessages(sessionId);
      res.json({ ok: true, ...payload });
    } catch (error) {
      res.status(503).json({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  /** SSE — jChat subscribes while a session is open; server pushes when async jobs append to SessionDB. */
  router.get("/api/hermes-chat/sessions/:sessionId/events", (req: Request, res: Response) => {
    const sessionId = readString(req.params.sessionId);
    if (!sessionId) return res.status(400).json({ error: "sessionId is required" });

    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();

    registerHermesChatSessionListener(sessionId, res);

    const ping = setInterval(() => {
      try {
        res.write(": ping\n\n");
      } catch {
        clearInterval(ping);
      }
    }, 30_000);
    req.on("close", () => clearInterval(ping));
  });

  router.get("/api/hindsight/status", async (_req: Request, res: Response) => {
    try {
      const health = await proxyHindsightJson("health");
      res.status(health.status).json({
        ok: health.status >= 200 && health.status < 300,
        bankId: HINDSIGHT_BANK_ID,
        apiUrl: HINDSIGHT_API_URL,
        health: health.body,
      });
    } catch (error) {
      res.status(503).json({
        ok: false,
        bankId: HINDSIGHT_BANK_ID,
        apiUrl: HINDSIGHT_API_URL,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  registerHindsightRecallRoute(router, {
    hindsightApiUrl: HINDSIGHT_API_URL,
    hindsightApiKey: HINDSIGHT_API_KEY,
    bankId: HINDSIGHT_BANK_ID,
    proxyHindsightJson,
  });

  router.get("/api/hindsight/graph/:kind", async (req: Request, res: Response) => {
    const kind = req.params.kind;
    const query = new URLSearchParams();
    const bankId = encodeURIComponent(HINDSIGHT_BANK_ID);
    let path: string;

    if (kind === "constellation") {
      path = `v1/default/banks/${bankId}/graph`;
      for (const name of ["limit", "type", "q", "tags", "tags_match", "document_id", "chunk_id"]) {
        addQueryIfPresent(query, req.query, name);
      }
    } else if (kind === "cooccurrence") {
      path = `v1/default/banks/${bankId}/entities/graph`;
      for (const name of ["limit", "min_count"]) {
        addQueryIfPresent(query, req.query, name);
      }
    } else {
      return res.status(400).json({ error: "kind must be constellation or cooccurrence" });
    }

    try {
      const upstream = await proxyHindsightJson(path, query);
      res.status(upstream.status).json(upstream.body);
    } catch (error) {
      res.status(503).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  router.post("/api/hermes-chat/stream", async (req: Request, res: Response) => {
    if (!(await verifyArozosDesktopSession(req))) {
      return res.status(403).json({ error: "authenticated desktop session required" });
    }
    const body = (req.body ?? {}) as {
      sessionId?: unknown;
      model?: unknown;
      messages?: unknown;
      browserSync?: unknown;
      sourceMessageId?: unknown;
    };
    const sessionId = readString(body.sessionId);
    const model = readString(body.model);
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const browserSyncOverride = readBrowserSyncMode(body.browserSync);

    if (!sessionId) return res.status(400).json({ error: "sessionId is required" });
    if (messages.length === 0 || !messages.every(isHermesChatMessage)) {
      return res.status(400).json({ error: "messages must contain valid Hermes chat messages" });
    }

    res.set(SSE_HEADERS);
    res.flushHeaders?.();

    const controller = new AbortController();
    res.on("close", () => controller.abort());
    const stopHeartbeat = startSseHeartbeat(res);

    try {
      sseSend(res, "status", { status: "running" });
      const ownerText = extractLastUserMessageText(messages);
      const jchatOrigin = {
        channel: "jchat" as const,
        sessionKey: `joshu-hermes-chat:${sessionId}`,
        sessionId,
        messageId: readString(body.sourceMessageId) || undefined,
      };
      if (ownerText) {
        await realtimeGoalBroker.recordOwnerTurn(jchatOrigin, ownerText);
        await recordJchatTurn(PROJECT_ROOT, { sessionId, direction: "in", text: ownerText });
      }
      const turnSystemMessages = await prepareJChatTurnContext({
        userText: extractLastUserMessageText(messages),
        ownerText,
        browserSyncOverride,
      });
      let activeSessionId = sessionId;

      const result = await runner.streamHermesChat(
        {
          sessionId,
          model: model || undefined,
          messages: [...turnSystemMessages, ...messages],
          signal: controller.signal,
        },
        {
          onSession: (nextSessionId) => {
            activeSessionId = nextSessionId;
            sseSend(res, "session", { sessionId: nextSessionId });
          },
          onDelta: (text) => sseSend(res, "delta", { text }),
          onReasoning: (text) => sseSend(res, "reasoning", { text }),
          onTool: (tool) => {
            sseSend(res, "tool", tool);
            const toolName = tool.tool?.replace(/^.*\./, "") ?? "";
            if (toolName === "desktop_open" && tool.status === "completed") {
              let actions = drainDesktopActionsForChat(activeSessionId);
              if (actions.length === 0) {
                const fromTool = desktopActionFromHermesToolRaw(tool.raw);
                if (fromTool) actions = [fromTool];
              }
              for (const action of actions) {
                sseSend(res, "desktop_action", { action });
              }
            }
          },
        },
      );
      const actions = drainDesktopActionsForChat(activeSessionId);
      for (const action of actions) {
        sseSend(res, "desktop_action", { action });
      }
      if (result.finalText?.trim()) {
        await realtimeGoalBroker.recordBoxTurn(jchatOrigin, result.finalText, "hermes");
        await recordJchatTurn(PROJECT_ROOT, { sessionId, direction: "out", text: result.finalText });
      }
      sseSend(res, "done", result);
    } catch (error) {
      if (!controller.signal.aborted) {
        sseSend(res, "error", { error: error instanceof Error ? error.message : String(error) });
      }
    } finally {
      stopHeartbeat();
      res.end();
    }
  });

  router.post("/api/runs", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Partial<CreateRunRequest>;
    const prompt = (body.prompt ?? "").trim();
    if (!prompt) return res.status(400).json({ error: "prompt is required" });

    let initialUrl: string | undefined;
    if (body.initialUrl?.trim()) {
      try {
        initialUrl = new URL(body.initialUrl.trim()).toString();
      } catch {
        return res.status(400).json({ error: `initialUrl is not a valid URL: ${body.initialUrl}` });
      }
    }

    let currentUrl: string | undefined;
    let browserObservation: string | undefined;
    const priorUrl = runner.getLastBrowserUrl();

    // Hermes must adopt the same tab the user sees in jWeb — enforce single-tab
    // and snapshot the live page before composing the run prompt.
    await runner.ensureGatewayReady().catch(() => undefined);

    if (initialUrl) {
      // Explicit run initialUrl — allowed to replace the current page.
      const tab = await camofoxSession.ensureTab(initialUrl, { navigateExisting: true });
      const observation = await camofoxSession.observe(tab).catch((err: Error) => {
        console.warn(`[joshu] failed to observe shared browser tab after initialUrl: ${err.message}`);
        return undefined;
      });
      currentUrl = observation?.url ?? tab.url;
      browserObservation = observation ? formatBrowserObservation(observation) : undefined;
      runner.rememberBrowserTarget(currentUrl, HITL_CAMOFOX_USER_ID);
    } else {
      const aligned = await alignSharedBrowserTab({ observe: true });
      currentUrl = aligned.observation?.url ?? aligned.tab?.url;
      browserObservation = aligned.observation ? formatBrowserObservation(aligned.observation) : undefined;
    }

    const browserUrlChanged = Boolean(priorUrl && currentUrl && priorUrl !== currentUrl);

    const record = runner.startRun({
      prompt,
      initialUrl,
      currentUrl,
      browserObservation,
      browserUrlChanged,
      conversationId: body.conversationId,
    });
    const out: CreateRunResponse = { runId: record.id };
    res.status(202).json(out);
  });

  router.get("/api/runs", (_req: Request, res: Response) => {
    res.json({ runs: runner.listRuns().map(summarize) });
  });

  router.get("/api/runs/:id", (req: Request, res: Response) => {
    const run = runner.getRun(req.params.id ?? "");
    if (!run) return res.status(404).json({ error: "run not found" });
    res.json(run);
  });

  router.post("/api/runs/:id/cancel", (req: Request, res: Response) => {
    const ok = runner.cancelRun(req.params.id ?? "");
    if (!ok) return res.status(404).json({ error: "run not found or already finished" });
    res.json({ ok: true });
  });

  router.get("/api/runs/:id/events", (req: Request, res: Response) => {
    const run = runner.getRun(req.params.id ?? "");
    if (!run) return res.status(404).end();

    res.set(SSE_HEADERS);
    res.flushHeaders?.();

    for (const event of run.events) sseSend(res, "log", event);
    sseSend(res, "status", { status: run.status });

    if (isTerminal(run.status)) {
      sseSend(res, "final", summarize(run));
      res.end();
      return;
    }

    const onEvent = (payload: { runId: string; event: unknown }): void => {
      if (payload.runId === run.id) sseSend(res, "log", payload.event);
    };
    const onStatus = (payload: { runId: string; status: string }): void => {
      if (payload.runId !== run.id) return;
      sseSend(res, "status", { status: payload.status });
      if (isTerminal(payload.status)) {
        void camofoxSession.enforceSingleTab().catch((err: Error) => {
          console.warn(`[joshu] post-run single-tab cleanup failed: ${err.message}`);
        });
        const fresh = runner.getRun(run.id);
        if (fresh) sseSend(res, "final", summarize(fresh));
        res.end();
      }
    };

    runner.on("event", onEvent);
    runner.on("status", onStatus);
    req.on("close", () => {
      runner.off("event", onEvent);
      runner.off("status", onStatus);
    });
  });

  return { router, hermesDashboardProxy };
}

const { router: appRouter, hermesDashboardProxy } = buildAppRouter();

function stripWsCompressionHeaders(req: IncomingMessage): void {
  delete req.headers["sec-websocket-extensions"];
}

function voiceRtPathFilter(publicBasePath: string): (pathname: string) => boolean {
  const prefixes = ["/voice-rt"];
  if (publicBasePath) {
    prefixes.push(`${publicBasePath.replace(/\/+$/, "")}/voice-rt`);
  }
  return (pathname) => prefixes.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

/** Forward /voice-rt/* to packages/voice-realtime (local ngrok can use Joshu :8788 only). */
const voiceRealtimeProxy = createProxyMiddleware({
  target: VOICE_REALTIME_TARGET,
  changeOrigin: true,
  ws: true,
  pathFilter: voiceRtPathFilter(PUBLIC_BASE_PATH),
  on: {
    // Browser negotiates permessage-deflate with Joshu; forwarding it breaks frames (RSV1 / WS 1002).
    proxyReqWs: (proxyReq) => {
      proxyReq.removeHeader("sec-websocket-extensions");
    },
  },
}) as ReturnType<typeof createProxyMiddleware> & {
  upgrade?: (req: unknown, socket: unknown, head: unknown) => void;
};

const app = express();
app.use("/voice-rt", voiceRealtimeProxy);
if (PUBLIC_BASE_PATH) {
  app.use(`${PUBLIC_BASE_PATH}/voice-rt`, voiceRealtimeProxy);
  app.use(PUBLIC_BASE_PATH, appRouter);
  app.get("/", (_req: Request, res: Response) => {
    res.redirect(302, `${PUBLIC_BASE_PATH}/`);
  });
} else {
  app.use(appRouter);
}

function summarize(r: RunRecord): Omit<RunRecord, "events"> & { eventCount: number } {
  const { events, ...rest } = r;
  return { ...rest, eventCount: events.length };
}

function isTerminal(status: string): boolean {
  return status === "succeeded" || status === "failed" || status === "cancelled";
}

function formatBrowserObservation(observation: Awaited<ReturnType<CamofoxSessionCoordinator["observe"]>>): string {
  return [
    `URL: ${observation.url ?? observation.tab.url}`,
    observation.title ? `Title: ${observation.title}` : undefined,
    typeof observation.refsCount === "number" ? `Element refs: ${observation.refsCount}` : undefined,
    "",
    observation.snapshot,
  ].filter((line): line is string => typeof line === "string").join("\n");
}

let shuttingDown = false;
async function shutdownCloudBrowser(reason: string): Promise<void> {
  if (!cloudBrowserActive() || shuttingDown) return;
  shuttingDown = true;
  try {
    await Promise.all([stopCloudBrowser("shutdown"), stopAllWorkerBrowsers()]);
    console.log(`[cloud-browser] stopped on ${reason}`);
  } catch (err) {
    console.warn(`[cloud-browser] stop on ${reason} failed:`, (err as Error).message);
  }
}

// Express 4 does not catch a rejected promise of an async route handler. Without this handler,
// one bad request exits Node, and the restart of the stack takes the Hermes gateway down with it.
process.on("unhandledRejection", (reason) => {
  console.error("[joshu] unhandled promise rejection:", reason);
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    void shutdownCloudBrowser(signal).finally(() => process.exit(0));
  });
}

const server = app.listen(PORT, HOST, () => {
  console.log(
    `[joshu] listening on http://${HOST}:${PORT}\n` +
      `  PUBLIC_BASE_PATH=${PUBLIC_BASE_PATH || "(root)"}\n` +
      `  CAMOFOX_URL=${CAMOFOX_URL}\n` +
      `  CAMOFOX_START_URL=${CAMOFOX_START_URL}\n` +
      `  HERMES_BIN=${HERMES_BIN}`,
  );
  const companionSync = syncCompanionIdentityFromEnv(PROJECT_ROOT, { forceSoul: true });
  if (companionSync.identityWritten || companionSync.soulWritten || companionSync.hermesContextWritten) {
    console.log(
      `[joshu] companion identity synced identity=${companionSync.identityWritten} soul=${companionSync.soulWritten} hermesContext=${companionSync.hermesContextWritten}`,
    );
  } else if (hasCompanionIdentityBootstrap()) {
    // First-boot race: Aroz user/Desktop may appear after Joshu listen — retry a few times.
    void (async () => {
      for (const delayMs of [5_000, 15_000, 30_000, 60_000]) {
        await new Promise((r) => setTimeout(r, delayMs));
        const retry = syncCompanionIdentityFromEnv(PROJECT_ROOT, { forceSoul: true });
        if (retry.identityWritten || retry.soulWritten) {
          console.log(
            `[joshu] companion identity synced (deferred ${delayMs}ms) identity=${retry.identityWritten} soul=${retry.soulWritten}`,
          );
          return;
        }
      }
      console.warn(
        "[joshu] companion identity bootstrap present but identity.json still not written after retries",
      );
    })();
  }
  void bootstrapCamofoxStartUrl(true);
  // A run of a recurring report that Joshu stopped (a deploy or a crash) is a failed run (change
  // recurring-research-reports, design decision D3).
  void (async () => {
    const recovered = await recurringRuntime(PROJECT_ROOT)?.runner.recoverInterrupted().catch((err: Error) => {
      console.warn(`[research-recurring] start-up check failed: ${err.message}`);
      return [];
    });
    if (recovered?.length) console.info(`[research-recurring] marked interrupted runs failed: ${recovered.join(", ")}`);
  })();
  void (async () => {
    // First pass at listen; a second pass after 20s catches Aroz volume / docker-cp overlays.
    for (const delayMs of [0, 20_000]) {
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      try {
        const synced = await syncAllAppManifestCronJobs(PROJECT_ROOT);
        console.log(`[joshu] app manifest cron synced jobs=${synced}${delayMs ? ` (deferred ${delayMs}ms)` : ""}`);
        // Watched topics move to a recurring report first, then the last30days leftovers go
        // (changes recurring-research-reports and research-reports).
        const watch = await migrateWatchOnBox(PROJECT_ROOT);
        if (watch?.error) console.warn(`[research-recurring] Watch migration failed: ${watch.error}`);
        await retireLast30days(PROJECT_ROOT);
      } catch (err) {
        console.warn(
          `[joshu] app manifest cron sync failed${delayMs ? ` (deferred ${delayMs}ms)` : ""}:`,
          err instanceof Error ? err.message : String(err),
        );
      }
      // Boxes that finished setup on an older release, or never finished it, lack these jobs.
      await syncBoxCronJobs(PROJECT_ROOT, `[joshu]${delayMs ? ` (deferred ${delayMs}ms)` : ""}`);
    }
    // Cron jobs pinned to an old control plane model follow the model of the release again.
    try {
      const { unpinned } = await unpinCronJobsFromControlPlaneModels();
      if (unpinned > 0) console.info(`[joshu] unpinned ${unpinned} cron job(s) from old control plane models`);
    } catch (err) {
      console.warn("[joshu] cron model unpin failed:", err instanceof Error ? err.message : String(err));
    }
  })();
  void import("./shareChat/triggerSubscribe.js")
    .then(({ startShareChatSlackbotTriggerSubscribe }) =>
      startShareChatSlackbotTriggerSubscribe(PROJECT_ROOT),
    )
    .catch((err) => {
      console.warn(
        "[joshu] share-chat slackbot subscribe skipped:",
        err instanceof Error ? err.message : String(err),
      );
    });
  if (HERMES_API_AUTO_START) {
    if (JOSHU_DEFER_HERMES_GATEWAY_WARM) {
      console.log(
        "[joshu] Hermes gateway warm deferred until connectors MCP boot (vps-start after_mcp_boot nudge)",
      );
      runner.startMcpGatewayWatchdogOnly();
    } else {
      void (async () => {
        const mcpReady = await waitForJoshuMcpDependencies();
        if (!mcpReady.allReady) {
          console.warn(
            "[joshu] Hermes gateway warm delayed: MCP HTTP dependencies not fully healthy; watchdog will reload when ready",
          );
        }
        runner.warmGatewayInBackground();
      })();
    }
  }
  const connectorsCron = (process.env.JOSHU_CONNECTORS_CRON ?? "true").trim().toLowerCase();
  if (connectorsCron !== "false" && connectorsCron !== "0") {
    startConnectorScheduler(PROJECT_ROOT);
  }
  if (isJoshuMcpSupervisorEnabled()) {
    startJoshuMcpSupervisor({
      projectRoot: PROJECT_ROOT,
      onServiceRestarted: (label) => runner.reloadGatewayAfterMcpRestart(label),
    });
  }
});

// WebSocket upgrades: browser screencast, voice-realtime (/voice-rt, incl. Twilio media), Hermes dashboard.
const hermesDashboardUpgradePrefixesList = hermesDashboardUpgradePrefixes(
  hermesDashboardProxyPath(PUBLIC_BASE_PATH),
  PUBLIC_BASE_PATH,
);

/** The jChat relay socket (change jchat-full-chat, D1): desktop sign-in required, then one gateway connection. */
async function handleJChatRelayUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
  if (!(await verifyArozosDesktopSocket(req as unknown as Request))) {
    socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  stripWsCompressionHeaders(req);
  jchatRelayWss.handleUpgrade(req, socket, head, (ws) => {
    const session = new JChatBrowserSession(
      { send: (text) => ws.send(text), close: () => ws.close() },
      {
        index: jchatSessionIndex,
        uploads: jchatUploads,
        prompts: ownerPromptStore(PROJECT_ROOT),
        ownerSignedIn: () => hasSignedInDesktopCookie(req),
        log: (line) => console.warn(line),
        connectGateway: async ({ onEvent, onClose }) => {
          await runner.ensureGatewayReady().catch(() => undefined);
          const connection = new GatewayConnection({
            dial: () => dialGatewaySocket(JCHAT_HERMES_HOME),
            onEvent,
            onClose,
          });
          await connection.start();
          return connection;
        },
        hooks: {
          buildTurnContext: async ({ ownerText, app }) => {
            const messages = await prepareJChatTurnContext({ userText: ownerText, ownerText });
            // The panel of a desktop app (change office-companion-edits): its instructions and what the owner sees.
            const manifest = app ? getAppManifest(app.id) : undefined;
            if (app && manifest) messages.push(...buildAppAgentSystemMessages(manifest, { mode: "embedded", gui: app.state }));
            return [JCHAT_SURFACE_NOTE, ...messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))];
          },
          // The owner message record (change owner-projects) gets each jChat turn.
          onOwnerTurn: async ({ sessionId, text }) => {
            await recordJchatTurn(PROJECT_ROOT, { sessionId, direction: "in", text });
            await realtimeGoalBroker.recordOwnerTurn(
              { channel: "jchat", sessionKey: `joshu-hermes-chat:${sessionId}`, sessionId },
              text,
            );
          },
          onAppMessage: ({ id, label }) => {
            const type = id === "office-app" ? officeFileType(label) : null;
            if (type) officeUse.add("request", type);
          },
          onOwnerDevice: ({ sessionId, device }) => jchatDevices.append({ sessionId, device }),
          onBoxTurn: async ({ sessionId, text }) => {
            await recordJchatTurn(PROJECT_ROOT, { sessionId, direction: "out", text });
            await realtimeGoalBroker.recordBoxTurn(
              { channel: "jchat", sessionKey: `joshu-hermes-chat:${sessionId}`, sessionId },
              text,
              "hermes",
            );
          },
          listLegacySessions: async () => (await import("./hermesChatSessions.js")).listJchatHermesSessions(200),
          listStoredSessions: () => readStoredSessions(hermesStoredSessionsPage(HERMES_API_BASE_URL, HERMES_API_KEY)),
          getStoredSession: async (sessionId) => {
            const res = await fetch(`${HERMES_API_BASE_URL}/api/sessions/${encodeURIComponent(sessionId)}`, {
              headers: { Authorization: `Bearer ${HERMES_API_KEY}` },
              signal: AbortSignal.timeout(5000),
            });
            if (res.status === 404) return null;
            if (!res.ok) throw new Error(`Hermes session read failed with status ${res.status}`);
            const body = (await res.json()) as { session?: Record<string, unknown> };
            return body.session ?? {};
          },
          getNewestMessageAt: async (sessionId) => {
            const res = await fetch(
              `${HERMES_API_BASE_URL}/api/sessions/${encodeURIComponent(sessionId)}/messages?order=latest&limit=1`,
              { headers: { Authorization: `Bearer ${HERMES_API_KEY}` }, signal: AbortSignal.timeout(5000) },
            );
            if (!res.ok) throw new Error(`Hermes message read failed with status ${res.status}`);
            const body = (await res.json()) as { data?: Array<{ timestamp?: unknown }> };
            const at = body.data?.at(-1)?.timestamp;
            return typeof at === "number" ? at : null;
          },
          drainDesktopActions: ({ sessionId, toolPayload }) => {
            const actions: unknown[] = drainDesktopActionsForChat(sessionId);
            if (actions.length === 0 && toolPayload) {
              const fromTool = desktopActionFromHermesToolRaw({ result: toolPayload.result, args: toolPayload.args });
              if (fromTool) actions.push(fromTool);
            }
            return actions;
          },
        },
      },
    );
    ws.on("message", (data) => {
      void session.handleBrowserFrame(String(data));
    });
    ws.on("close", () => {
      session.close();
    });
    session.start().catch((error: Error) => {
      console.warn(`[jchat-relay] gateway connection failed: ${error.message}`);
      try {
        ws.send(JSON.stringify({ event: "relay.unavailable", error: "Your companion is starting. Try again in a moment." }));
      } catch {
        /* closed */
      }
      ws.close(1011, "gateway unavailable");
    });
  });
}

{
  server.on("upgrade", (req, socket, head) => {
    const pathOnly = (req.url ?? "").split("?")[0] ?? "";
    if (pathOnly.endsWith("/api/jchat/ws")) {
      void handleJChatRelayUpgrade(req, socket as Duplex, head as Buffer);
      return;
    }
    if (browserScreencast && (pathOnly === SCRENCAST_WS_PATH || pathOnly.endsWith("/api/browser/screencast"))) {
      browserScreencast.handleUpgrade(req, socket as Duplex, head as Buffer);
      return;
    }
    const voiceRtPrefixes = ["/voice-rt"];
    if (PUBLIC_BASE_PATH) {
      voiceRtPrefixes.push(`${PUBLIC_BASE_PATH}/voice-rt`);
    }
    if (voiceRtPrefixes.some((p) => pathOnly.startsWith(p)) && voiceRealtimeProxy.upgrade) {
      stripWsCompressionHeaders(req);
      voiceRealtimeProxy.upgrade(req, socket, head);
      return;
    }
    if (pathOnly.startsWith("/voice-rt") && voiceRealtimeProxy.upgrade) {
      stripWsCompressionHeaders(req);
      voiceRealtimeProxy.upgrade(req, socket, head);
      return;
    }
    if (
      handleHermesDashboardUpgrade(
        req,
        socket as Duplex,
        head as Buffer,
        hermesDashboardProxy,
        hermesDashboardUpgradePrefixesList,
      )
    ) {
      return;
    }
  });
}
