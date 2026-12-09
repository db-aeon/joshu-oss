/**
 * Single gbrain serve stdio session — shared by HTTP MCP clients and REST inspect.
 */

import { spawn } from "node:child_process";
import { watch } from "node:fs";
import { appendFileSync, existsSync, fstatSync, statSync } from "node:fs";
import path from "node:path";
import { filterReadOnlyToolList, isReadOnlyGbrainTool } from "./gbrain-mcp-readonly.mjs";
import { stageDesktopForGbrainSync } from "./gbrain-desktop-git.mjs";
import {
  assessGbrainIndexHealth,
  countIndexableMarkdown,
  parseMcpListPageCount,
} from "./gbrain-index-health.mjs";
import { extractMcpToolText } from "./gbrain-mcp-rest.mjs";
import { normalizeGbrainQueryArgs } from "./gbrain-query-args.mjs";

/**
 * @param {(msg: string) => void} log
 */
/**
 * Desktop paths whose changes never schedule a reindex:
 * - `.git/`, `.metadata/`: git internals and ArozOS trash (noise, and would re-index trash).
 * - `.joshu/` at any depth: Joshu's own JSON state (realtime goals, Nylas profile).
 *   The realtime goals broker rewrites `state.json` every few seconds; each
 *   tmp-file rename reindexed File Brain and kept its toast on (2026-10-24).
 * - `*.tmp`: the temporary half of an atomic write; the rename onto the real
 *   file sends its own event.
 *
 * @param {string} lower lowercased path relative to the Desktop, with `/` separators
 */
function isIgnoredWatchPath(lower) {
  if (
    lower === ".git" ||
    lower.startsWith(".git/") ||
    lower === ".metadata" ||
    lower.startsWith(".metadata/")
  ) {
    return true;
  }
  if (lower.split("/").includes(".joshu")) return true;
  return lower.endsWith(".tmp");
}

/** @param {string} filename */
export function shouldWatchPath(filename) {
  if (!filename) return false;
  const lower = filename.replace(/\\/g, "/").toLowerCase();
  if (isIgnoredWatchPath(lower)) return false;
  if (lower.endsWith(".shortcut")) return false;
  return lower.endsWith(".md") || lower.endsWith(".mdx");
}

/**
 * ArozOS "delete" is a rename into `.metadata/.trash/`. The recursive watcher
 * often only reports the folder name (`Appliances`) — not each `.md` — so an
 * extension-only filter would never schedule reindex and deleted folders stay
 * in File Brain until the next periodic tick.
 *
 * @param {string} eventType
 * @param {string} filename
 */
export function shouldWatchFsEvent(eventType, filename) {
  if (!filename) return eventType === "rename";
  const lower = filename.replace(/\\/g, "/").toLowerCase();
  if (isIgnoredWatchPath(lower)) return false;
  if (shouldWatchPath(filename)) return true;
  // Directory / non-markdown rename or delete (folder trash, move, remove).
  if (eventType === "rename") return true;
  return false;
}

/**
 * Reads one line that `gbrain serve` wrote to stdout. Stdout carries the MCP replies (one
 * JSON object per line), but gbrain 0.40 also prints progress text there, for example
 * `<slug>: embedded 3 chunks` after a sync. A line that does not start with `{` is that
 * text, not a broken reply.
 *
 * @param {string} line one line of stdout, without the line break
 * @returns {{ kind: "message", message: Record<string, unknown> } | { kind: "text" } | { kind: "invalid", error: string }}
 */
export function parseGbrainStdoutLine(line) {
  if (!line.startsWith("{")) return { kind: "text" };
  try {
    return { kind: "message", message: JSON.parse(line) };
  } catch (err) {
    return { kind: "invalid", error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * True when stderr of this process already writes to `file`. The start script sends stderr
 * to the log file, so the bridge must not append the same line to the file a second time.
 *
 * @param {string} file
 */
export function stderrWritesTo(file) {
  try {
    const out = fstatSync(2);
    const target = statSync(file);
    return out.dev === target.dev && out.ino === target.ino;
  } catch {
    return false;
  }
}

export function createGbrainMcpBridge(log) {
  const GBRAIN_BIN = process.env.GBRAIN_BIN?.trim() || "gbrain";
  const GBRAIN_HOME = process.env.GBRAIN_HOME?.trim();
  const FILES_ROOT = process.env.JOSHU_FILES_ROOT?.trim();
  const DESKTOP_ROOT = process.env.JOSHU_DESKTOP_ROOT?.trim() || FILES_ROOT;
  /** Federated sync + fs watch path (Desktop). Git commits use files/users/ only. */
  const SYNC_ROOT = DESKTOP_ROOT || FILES_ROOT;
  const DEBOUNCE_MS = Math.max(
    500,
    Number.parseInt(process.env.GBRAIN_REINDEX_DEBOUNCE_MS || "3000", 10) || 3000,
  );
  /** Periodic git commit + sync_brain (0 = disabled; fs watch + manual reindex only). */
  const REINDEX_INTERVAL_SEC = Math.max(
    0,
    Number.parseInt(process.env.GBRAIN_REINDEX_INTERVAL_SEC || "900", 10) || 900,
  );
  const LOG_FILE = process.env.GBRAIN_LOG_FILE?.trim();
  const REINDEX_TOUCH = GBRAIN_HOME ? path.join(GBRAIN_HOME, ".joshu-reindex-touch") : undefined;
  /** Touch this file to force the next sync_brain with full=true (orphan purge / recovery). */
  const FULL_SYNC_TOUCH = GBRAIN_HOME ? path.join(GBRAIN_HOME, ".joshu-full-sync-touch") : undefined;
  const FULL_SYNC_FLAG = GBRAIN_HOME ? path.join(GBRAIN_HOME, ".joshu-gbrain-needs-full-sync") : undefined;
  /** Touch to pause every sync_brain (search keeps serving). Remove to resume. */
  const SYNC_PAUSE_FILE = GBRAIN_HOME ? path.join(GBRAIN_HOME, ".joshu-sync-paused") : undefined;
  const VERBOSE = /^(1|true|yes)$/i.test(process.env.GBRAIN_MCP_VERBOSE?.trim() || "");
  /** After sync_brain, verify index when disk has markdown (catches silent sync failures). */
  const EMPTY_INDEX_CHECK = !/^(0|false|no)$/i.test(process.env.GBRAIN_EMPTY_INDEX_CHECK?.trim() || "true");
  const EMPTY_INDEX_CHECK_SEC = Math.max(
    60,
    Number.parseInt(process.env.GBRAIN_EMPTY_INDEX_CHECK_SEC || "300", 10) || 300,
  );
  const MCP_HTTP_URL = process.env.GBRAIN_MCP_HTTP_URL?.trim() || "http://127.0.0.1:8794";
  const SYNC_RETRY_MAX = Math.max(1, Number.parseInt(process.env.GBRAIN_SYNC_RETRY_MAX || "3", 10) || 3);
  /**
   * gbrain embeds a file before its DB write, so a file that fails the write is
   * re-embedded (and billed) on every attempt. Once quick retries are spent,
   * back off exponentially instead of letting fs events / periodic ticks /
   * watchdogs re-run the same failing sync every few seconds.
   */
  const SYNC_BACKOFF_BASE_SEC = Math.max(
    60,
    Number.parseInt(process.env.GBRAIN_SYNC_BACKOFF_BASE_SEC || "900", 10) || 900,
  );
  const SYNC_BACKOFF_MAX_SEC = Math.max(
    SYNC_BACKOFF_BASE_SEC,
    Number.parseInt(process.env.GBRAIN_SYNC_BACKOFF_MAX_SEC || "21600", 10) || 21600,
  );
  let serveRespawnDelayMs = 2000;
  const SERVE_RESPAWN_MAX_MS = 60_000;
  let syncFailureStreak = 0;
  let emptyIndexStreak = 0;
  /** Epoch ms before which sync_brain is skipped (failure backoff). */
  let syncBackoffUntil = 0;
  let syncPausedLogged = false;

  /** @type {Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>} */
  const pending = new Map();
  let nextId = 1;
  let internalIdCounter = 900_000;
  /** @type {import('node:child_process').ChildProcessWithoutNullStreams | null} */
  let child = null;
  /** @type {import('node:stream').Writable | null} */
  let childWriter = null;
  let ready = false;
  /** @type {Promise<void> | null} */
  let initPromise = null;
  /** @type {Record<string, unknown> | null} */
  let initResult = null;
  let reindexTimer = null;
  let reindexInFlight = false;
  let pendingReindex = false;
  /** @type {Set<number>} */
  const internalRequestIds = new Set();

  const APPEND_TO_LOG_FILE = Boolean(LOG_FILE) && !stderrWritesTo(LOG_FILE);

  function logLine(msg) {
    const line = `[gbrain-mcp-bridge] ${msg}`;
    log(line);
    if (APPEND_TO_LOG_FILE) {
      try {
        appendFileSync(LOG_FILE, `${line}\n`);
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * gbrain serve speaks NDJSON on stdio (one JSON-RPC object per line), not Content-Length framing.
   * @param {import('node:stream').Writable} stream
   * @param {Record<string, unknown>} obj
   */
  function writeMessage(stream, obj) {
    stream.write(`${JSON.stringify(obj)}\n`);
  }

  /** @param {import('node:stream').Readable} stream */
  function createMcpReader(stream, onMessage) {
    let buffer = "";
    stream.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      while (true) {
        const newline = buffer.indexOf("\n");
        if (newline === -1) break;
        const line = buffer.slice(0, newline).replace(/\r$/, "").trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        const parsed = parseGbrainStdoutLine(line);
        if (parsed.kind === "message") onMessage(parsed.message);
        else if (parsed.kind === "invalid") logLine(`invalid JSON from gbrain: ${parsed.error}`);
        else if (VERBOSE) logLine(`gbrain stdout: ${line.slice(0, 200)}`);
      }
    });
  }

  /**
   * @param {Record<string, unknown>} msg
   */
  function handleChildMessage(msg) {
    const id = msg.id;
    if (id === undefined || id === null) return;

    if (internalRequestIds.has(id)) {
      internalRequestIds.delete(id);
      if (msg.error) {
        syncFailureStreak += 1;
        logLine(`sync_brain failed (${syncFailureStreak}/${SYNC_RETRY_MAX}): ${JSON.stringify(msg.error)}`);
        if (syncFailureStreak < SYNC_RETRY_MAX) {
          scheduleReindex(Math.min(30_000, 2000 * syncFailureStreak));
        } else {
          if (syncFailureStreak === SYNC_RETRY_MAX && FULL_SYNC_FLAG) {
            try {
              appendFileSync(FULL_SYNC_FLAG, `${new Date().toISOString()} sync_brain failures\n`);
            } catch {
              /* ignore */
            }
            logLine("sync_brain failed repeatedly — flagged for ensure-gbrain-indexed.sh full recovery");
          }
          startSyncBackoff();
        }
      } else {
        // MCP sync_brain has no skip_failed; blocked_by_failures still returns
        // a tool "success" while leaving last_commit stuck (stale File Brain).
        const resultText = extractMcpToolText(msg.result);
        const blocked =
          typeof resultText === "string" &&
          (/blocked_by_failures/i.test(resultText) ||
            /Sync blocked:/i.test(resultText));
        if (blocked) {
          syncFailureStreak += 1;
          logLine(
            `sync_brain blocked by file failures (${syncFailureStreak}/${SYNC_RETRY_MAX}) — excluding recorded paths and retrying`,
          );
          // Stay incremental: a full sync walks the filesystem and ignores the
          // gitignored failure excludes, so the same bad files would block again.
          // Trash/rename orphans already request full sync via the fs watcher.
          if (syncFailureStreak < SYNC_RETRY_MAX) {
            // stageDesktopForGbrainSync gitignores sync-failures.jsonl paths
            scheduleReindex(Math.min(30_000, 2000 * syncFailureStreak));
          } else {
            // No full-recovery flag: a restart + full sync re-embeds the same
            // per-file failures without fixing them.
            startSyncBackoff();
          }
        } else {
          syncFailureStreak = 0;
          syncBackoffUntil = 0;
          if (VERBOSE) {
            logLine("sync_brain completed");
          }
          void verifyIndexAfterSync();
        }
      }
      if (pendingReindex) {
        pendingReindex = false;
        scheduleReindex(100);
      }
      reindexInFlight = false;
      return;
    }

    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    clearTimeout(entry.timer);

    if (msg.error) {
      const errObj = msg.error;
      const message =
        typeof errObj === "object" && errObj && "message" in errObj
          ? String(/** @type {{ message?: string }} */ (errObj).message)
          : JSON.stringify(errObj);
      entry.reject(new Error(message));
      return;
    }

    entry.resolve(msg.result);
  }

  /**
   * @param {string} method
   * @param {Record<string, unknown>} [params]
   * @param {number} [timeoutMs]
   * @returns {Promise<unknown>}
   */
  function sendRequest(method, params = {}, timeoutMs = 30_000) {
    if (!childWriter) {
      return Promise.reject(new Error("gbrain serve not started"));
    }
    return new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error(`MCP ${method} timed out`));
        }
      }, timeoutMs);

      pending.set(id, { resolve, reject, timer });
      writeMessage(childWriter, { jsonrpc: "2.0", id, method, params });
    });
  }

  async function doInitialize() {
    let lastErr = new Error("MCP initialize failed");
    for (let attempt = 1; attempt <= 3; attempt++) {
      await new Promise((r) => setTimeout(r, 500 * attempt));
      try {
        const result = await sendRequest(
          "initialize",
          {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "joshu-gbrain-mcp-http", version: "1.0.0" },
          },
          30_000,
        );
        if (!result || typeof result !== "object") {
          throw new Error("MCP initialize returned empty result");
        }
        initResult = /** @type {Record<string, unknown>} */ (result);
        if (childWriter) {
          writeMessage(childWriter, { jsonrpc: "2.0", method: "notifications/initialized" });
        }
        ready = true;
        logLine(`gbrain MCP session ready (attempt ${attempt})`);
        return;
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error(String(err));
        logLine(`initialize attempt ${attempt}/3 failed: ${lastErr.message}`);
      }
    }
    throw lastErr;
  }

  async function ensureReady() {
    if (ready) return;
    if (!initPromise) {
      initPromise = doInitialize().catch((err) => {
        initPromise = null;
        throw err;
      });
    }
    await initPromise;
  }

  async function listTools() {
    await ensureReady();
    const result = await sendRequest("tools/list", {});
    if (!result || typeof result !== "object") return [];
    const tools = /** @type {{ tools?: unknown[] }} */ (result).tools;
    return filterReadOnlyToolList(Array.isArray(tools) ? tools : []);
  }

  /**
   * @param {string} name
   * @param {Record<string, unknown>} [args]
   * @param {{ allowMutating?: boolean }} [opts]
   */
  async function callTool(name, args = {}, opts = {}) {
    if (!opts.allowMutating && !isReadOnlyGbrainTool(name)) {
      throw new Error(`Tool not allowed: ${name}`);
    }
    await ensureReady();
    const toolArgs =
      name === "query" || name === "search"
        ? normalizeGbrainQueryArgs(/** @type {Record<string, unknown>} */ (args))
        : args;
    const result = await sendRequest("tools/call", { name, arguments: toolArgs });
    return result;
  }

  /**
   * @param {string} name
   * @param {Record<string, unknown>} [args]
   */
  async function callToolText(name, args = {}) {
    const result = await callTool(name, args);
    return extractMcpToolText(result);
  }

  /** When true, next sync_brain uses full=true to drop orphan pages (e.g. after trash excludes). */
  let pendingFullSync = false;

  function queueSyncBrainCall() {
    if (!childWriter) return;
    const id = internalIdCounter++;
    internalRequestIds.add(id);
    const full = pendingFullSync;
    pendingFullSync = false;
    if (VERBOSE || full) logLine(`sync_brain repo=${SYNC_ROOT}${full ? " full=true" : ""}`);
    writeMessage(childWriter, {
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: "sync_brain",
        // full: reconcile orphans when incremental last_commit skipped deletes
        // (common after ArozOS trash moves + sync blocked by a bad file).
        arguments: { repo: SYNC_ROOT, no_pull: true, ...(full ? { full: true } : {}) },
      },
    });
  }

  function isSyncPaused() {
    if (/^(1|true|yes)$/i.test(process.env.GBRAIN_SYNC_PAUSED?.trim() || "")) return true;
    return Boolean(SYNC_PAUSE_FILE && existsSync(SYNC_PAUSE_FILE));
  }

  function startSyncBackoff() {
    const exponent = Math.max(0, syncFailureStreak - SYNC_RETRY_MAX);
    const delaySec = Math.min(SYNC_BACKOFF_MAX_SEC, SYNC_BACKOFF_BASE_SEC * 2 ** exponent);
    syncBackoffUntil = Date.now() + delaySec * 1000;
    logLine(`sync_brain still failing (streak ${syncFailureStreak}) — pausing syncs for ${delaySec}s`);
  }

  async function runReindexPipeline() {
    if (!childWriter) return;
    if (isSyncPaused()) {
      if (!syncPausedLogged) logLine(`sync_brain paused (${SYNC_PAUSE_FILE ?? "GBRAIN_SYNC_PAUSED"})`);
      syncPausedLogged = true;
      return;
    }
    syncPausedLogged = false;
    if (Date.now() < syncBackoffUntil) {
      if (VERBOSE) logLine(`sync_brain skipped (backoff until ${new Date(syncBackoffUntil).toISOString()})`);
      return;
    }
    if (reindexInFlight) {
      pendingReindex = true;
      return;
    }
    if (!SYNC_ROOT) {
      logLine("JOSHU_DESKTOP_ROOT unset; skip sync_brain");
      return;
    }

    reindexInFlight = true;
    try {
      const stage = await stageDesktopForGbrainSync(SYNC_ROOT);
      if (stage.committed) {
        logLine(`desktop git commit before sync (${SYNC_ROOT})`);
      } else if (!stage.ok && stage.error) {
        logLine(`desktop git stage failed: ${stage.error}`);
      }
    } catch (err) {
      logLine(`desktop git stage failed: ${err instanceof Error ? err.message : err}`);
    }
    queueSyncBrainCall();
  }

  function scheduleReindex(delayMs = DEBOUNCE_MS) {
    if (reindexTimer) clearTimeout(reindexTimer);
    reindexTimer = setTimeout(() => {
      reindexTimer = null;
      void runReindexPipeline();
    }, delayMs);
  }

  function startFilesystemWatch() {
    if (!DESKTOP_ROOT) {
      logLine("JOSHU_DESKTOP_ROOT unset; fs watch disabled");
      return;
    }
    try {
      watch(DESKTOP_ROOT, { recursive: true }, (eventType, filename) => {
        if (!shouldWatchFsEvent(eventType, filename || "")) return;
        // Moves/trash stay incremental: the git diff carries the rename/delete and
        // gbrain applies it. A full sync re-imports what is on disk, never deletes,
        // and skips the bookmark past the move — leaving the old page orphaned.
        scheduleReindex();
      });
      logLine(`watching ${DESKTOP_ROOT} (debounce ${DEBOUNCE_MS}ms)`);
    } catch (err) {
      logLine(`fs watch failed: ${err instanceof Error ? err.message : err}`);
    }

    if (REINDEX_TOUCH) {
      try {
        watch(path.dirname(REINDEX_TOUCH), (_event, name) => {
          if (name === path.basename(REINDEX_TOUCH)) scheduleReindex(200);
          if (FULL_SYNC_TOUCH && name === path.basename(FULL_SYNC_TOUCH)) {
            pendingFullSync = true;
            logLine("full sync requested via .joshu-full-sync-touch");
            scheduleReindex(200);
          }
        });
      } catch {
        /* optional */
      }
    }
  }

  function startPeriodicReindex() {
    if (REINDEX_INTERVAL_SEC <= 0) {
      logLine("periodic reindex disabled (GBRAIN_REINDEX_INTERVAL_SEC=0)");
      return;
    }
    setInterval(() => {
      if (VERBOSE) logLine(`periodic reindex tick (${REINDEX_INTERVAL_SEC}s)`);
      void runReindexPipeline();
    }, REINDEX_INTERVAL_SEC * 1000);
    logLine(`periodic reindex every ${REINDEX_INTERVAL_SEC}s`);
  }

  async function probeIndexedPageCount() {
    if (!ready) return -1;
    try {
      const text = await callToolText("get_recent_salience", { limit: 10, days: 3650 });
      return parseMcpListPageCount(text);
    } catch {
      return -1;
    }
  }

  async function verifyIndexAfterSync() {
    if (!EMPTY_INDEX_CHECK || !DESKTOP_ROOT) return;
    try {
      const diskMarkdown = await countIndexableMarkdown(DESKTOP_ROOT, { minCount: 1 });
      if (diskMarkdown < 1) {
        emptyIndexStreak = 0;
        return;
      }
      const indexedPages = await probeIndexedPageCount();
      if (indexedPages > 0) {
        emptyIndexStreak = 0;
        return;
      }
      emptyIndexStreak += 1;
      logLine(
        `empty index after sync (${emptyIndexStreak}): disk has ${diskMarkdown}+ markdown but 0 indexed pages`,
      );
      if (emptyIndexStreak < 3) {
        pendingFullSync = true;
        scheduleReindex(5000);
        return;
      }
      if (FULL_SYNC_FLAG) {
        try {
          appendFileSync(FULL_SYNC_FLAG, `${new Date().toISOString()} empty index\n`);
        } catch {
          /* ignore */
        }
      }
      logLine("empty index persists — flagged for ensure-gbrain-indexed.sh full recovery");
    } catch (err) {
      logLine(`empty index check failed: ${err instanceof Error ? err.message : err}`);
    }
  }

  function startEmptyIndexWatchdog() {
    if (!EMPTY_INDEX_CHECK || !DESKTOP_ROOT) {
      logLine("empty-index watchdog disabled (no DESKTOP_ROOT or GBRAIN_EMPTY_INDEX_CHECK=0)");
      return;
    }
    setInterval(async () => {
      try {
        const report = await assessGbrainIndexHealth({
          desktopRoot: DESKTOP_ROOT,
          mcpBaseUrl: MCP_HTTP_URL,
        });
        if (!report.needsRecovery) {
          emptyIndexStreak = 0;
          return;
        }
        logLine(
          `empty-index watchdog: disk=${report.diskMarkdown} indexed=${report.indexedPages} — scheduling full sync_brain`,
        );
        pendingFullSync = true;
        scheduleReindex(500);
        if (emptyIndexStreak >= 2 && FULL_SYNC_FLAG) {
          try {
            appendFileSync(FULL_SYNC_FLAG, `${new Date().toISOString()} watchdog\n`);
          } catch {
            /* ignore */
          }
        }
        emptyIndexStreak += 1;
      } catch (err) {
        logLine(`empty-index watchdog error: ${err instanceof Error ? err.message : err}`);
      }
    }, EMPTY_INDEX_CHECK_SEC * 1000);
    logLine(`empty-index watchdog every ${EMPTY_INDEX_CHECK_SEC}s`);
  }

  function rejectAllPending(reason) {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    pending.clear();
    internalRequestIds.clear();
    reindexInFlight = false;
    pendingReindex = false;
  }

  let stopping = false;

  /** Ends the gbrain serve child and turns respawn off, so no serve outlives the bridge. */
  function stopServe() {
    stopping = true;
    const c = child;
    if (!c) return;
    try {
      c.kill("SIGTERM");
    } catch {
      /* already gone */
    }
    setTimeout(() => {
      try {
        if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    }, 3000).unref();
  }

  function scheduleServeRespawn(code, signal) {
    if (stopping) {
      logLine(`gbrain serve exited code=${code ?? "?"} signal=${signal ?? ""}; bridge stopping, no respawn`);
      child = null;
      return;
    }
    logLine(`gbrain serve exited code=${code ?? "?"} signal=${signal ?? ""}; respawn in ${serveRespawnDelayMs}ms`);
    ready = false;
    initResult = null;
    initPromise = null;
    childWriter = null;
    child = null;
    rejectAllPending("gbrain serve exited");

    setTimeout(() => {
      try {
        startGbrainServeChild();
      } catch (err) {
        logLine(`gbrain serve respawn failed: ${err instanceof Error ? err.message : err}`);
        scheduleServeRespawn(1, "");
      }
    }, serveRespawnDelayMs);
    serveRespawnDelayMs = Math.min(serveRespawnDelayMs * 2, SERVE_RESPAWN_MAX_MS);
  }

  function startGbrainServeChild() {
    const childEnv = { ...process.env, MCP_STDIO: "1" };
    delete childEnv.DATABASE_URL;
    delete childEnv.GBRAIN_DATABASE_URL;

    child = spawn(GBRAIN_BIN, ["serve"], {
      env: childEnv,
      stdio: ["pipe", "pipe", "inherit"],
    });

    if (!child.stdin || !child.stdout) {
      throw new Error("failed to spawn gbrain serve");
    }

    childWriter = child.stdin;
    createMcpReader(child.stdout, handleChildMessage);

    child.once("spawn", () => {
      serveRespawnDelayMs = 2000;
      void doInitialize().catch((err) => {
        logLine(`post-spawn initialize failed: ${err instanceof Error ? err.message : err}`);
      });
    });

    child.on("exit", (code, signal) => {
      scheduleServeRespawn(code, signal);
    });
  }

  function spawnGbrainServe() {
    startGbrainServeChild();
  }

  function getActivityStatus() {
    return {
      reindex_running: reindexInFlight,
      reindex_scheduled: reindexTimer != null,
      reindex_pending: pendingReindex,
      active: reindexInFlight || reindexTimer != null || pendingReindex,
      sync_paused: isSyncPaused(),
      sync_failure_streak: syncFailureStreak,
      sync_backoff_until: syncBackoffUntil > Date.now() ? new Date(syncBackoffUntil).toISOString() : null,
    };
  }

  return {
    spawnGbrainServe,
    stopServe,
    startFilesystemWatch,
    startPeriodicReindex,
    startEmptyIndexWatchdog,
    scheduleReindex,
    ensureReady,
    listTools,
    callTool,
    callToolText,
    getInitResult: () => initResult,
    isReady: () => ready,
    getActivityStatus,
  };
}
