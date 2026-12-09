/**
 * Worker browsers (change worker-browsers, spec shared-browser).
 *
 * When the shared browser is a Browser Use Cloud session, each worker and each run of a Hermes
 * cron job gets its own Browser Use Cloud browser on the browser profile of the box. The box asks
 * the control plane for a browser by name, and the control plane holds the limit of four.
 *
 * The Browser Use address of a worker browser stays in this process. Hermes gets the address of
 * a CDP relay on a local port, one relay for each worker browser.
 */
import { createHash } from "node:crypto";

import { CdpRelay } from "./cdpRelay.js";
import {
  cdpEndpointAlive,
  cloudBrowserCpFetch,
  fillCloudBrowserWindow,
  parseCloudSessionBody,
  setWorkerBrowserRestartNotice,
  type CloudSession,
} from "./cloudBrowser.js";

const BROWSERS_PATH = "/api/instances/browser-use/browsers";
/** Joshu stops a worker browser that no browser call used for this long. */
export const WORKER_BROWSER_IDLE_MS = 5 * 60_000;
/** The control plane stops a worker browser that no `keep` call named for 15 minutes. */
const KEEP_EVERY_MS = 3 * 60_000;
const TASK_STATUS_EVERY_MS = 60_000;
/** A worker browser that answered a CDP probe this recently is trusted without a new probe. */
const LIVE_PROBE_TTL_MS = 30_000;
const SITE_TTL_MS = 5_000;
const NAME_MAX = 64;
/** Statuses of a Kanban task that end the use of its worker browser. */
const ENDED_TASK_STATUSES = new Set(["done", "blocked", "archived", "cancelled"]);

/** Who makes a browser call: the values that the `pre_tool_call` hook of Hermes sends. */
export type BrowserCaller = {
  hermesTaskId?: string;
  hermesSessionId?: string;
  kanbanTaskId?: string;
  kanbanBoard?: string;
};

export type WorkerKind = "kanban" | "cron";

export type WorkerIdentity = {
  /** Session name of the browser calls, and name of the worker browser at the control plane. */
  name: string;
  kind: WorkerKind;
  kanbanTaskId?: string;
  kanbanBoard?: string;
  cronJobId?: string;
};

export type WorkerBrowserStopReason = "idle" | "closed" | "run_ended" | "task_ended" | "shutdown" | "orphan";

export type WorkerBrowserErrorCode = "browser_busy" | "browser_unavailable";

export class WorkerBrowserError extends Error {
  constructor(
    readonly code: WorkerBrowserErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export type WorkerBrowserHooks = {
  /** True while a browser handoff of the worker browser is pending. Joshu keeps that browser. */
  handoffPending?: (name: string) => boolean;
  /** Called after Joshu stopped a worker browser that was up. */
  onStop?: (name: string, reason: WorkerBrowserStopReason) => void;
  /** Status and title of a Kanban task, from the Kanban bridge. */
  kanbanTask?: (taskId: string, board?: string) => Promise<{ status?: string; title?: string } | null>;
  /** Name of a Hermes cron job. */
  cronJobName?: (jobId: string) => Promise<string | undefined>;
  idleMs?: number;
};

export type WorkerBrowserReady = {
  name: string;
  /** Address of the CDP relay of the worker browser. */
  cdpUrl: string;
  /** Changes when a new browser is behind the name. Hermes then drops its cached session. */
  generation: string;
};

export type WorkerBrowserRow = {
  name: string;
  kind: WorkerKind;
  /** Title of the Kanban task, or name of the Hermes cron job. */
  label: string;
  /** Host name of the page, or "" when the browser shows no website. */
  site: string;
  /** True while the worker browser waits for the owner in a browser handoff. */
  handoff: boolean;
};

type Worker = WorkerIdentity & {
  session: CloudSession;
  relay: CdpRelay;
  generation: string;
  lastCall: number;
  probedAt: number;
  /** A status of the Kanban task does not stop the browser before this time. */
  keepUntil: number;
  taskCheckedAt: number;
  label?: string;
  labelAsked?: boolean;
  site?: string;
  siteAt?: number;
};

const workers = new Map<string, Worker>();
const starting = new Map<string, Promise<Worker>>();
let hooks: WorkerBrowserHooks = {};
let timer: ReturnType<typeof setInterval> | null = null;
let lastKeepAt = 0;
/** True until one read of the control plane found the browsers that this process does not know. */
let orphanCheckDue = true;

function safePart(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
}

/**
 * A name that the control plane accepts: at most 64 letters, digits, hyphens, and underscores.
 * A longer name keeps its start and gets a hash of the full text, so two long ids stay different.
 */
export function workerBrowserName(prefix: "k" | "c", raw: string): string {
  const full = `${prefix}-${safePart(raw) || "x"}`;
  if (full.length <= NAME_MAX) return full;
  const hash = createHash("sha256").update(raw).digest("hex").slice(0, 12);
  return `${full.slice(0, NAME_MAX - hash.length - 1)}-${hash}`;
}

/**
 * The worker of a browser call, or null for a conversation with the owner, whose calls run in the
 * shared browser. A Kanban worker has its task id in `HERMES_KANBAN_TASK`. The task id of a run of
 * a Hermes cron job is `cron:<job id>:<run id>`.
 */
export function workerIdentity(caller: BrowserCaller): WorkerIdentity | null {
  const kanbanTaskId = (caller.kanbanTaskId ?? "").trim();
  if (kanbanTaskId) {
    return {
      name: workerBrowserName("k", kanbanTaskId),
      kind: "kanban",
      kanbanTaskId,
      kanbanBoard: (caller.kanbanBoard ?? "").trim() || undefined,
    };
  }
  const taskId = (caller.hermesTaskId ?? "").trim();
  if (taskId.startsWith("cron:")) {
    const [, jobId = "", ...run] = taskId.split(":");
    return {
      name: workerBrowserName("c", `${jobId}-${run.join("-")}`),
      kind: "cron",
      cronJobId: jobId || undefined,
    };
  }
  return null;
}

/** Hermes caches the address of the relay with the id of the browser, so both are in the value. */
function generationOf(session: CloudSession, relayUrl: string): string {
  return createHash("sha256").update(`${session.browserId} ${relayUrl}`).digest("hex").slice(0, 12);
}

function ready(worker: Worker): WorkerBrowserReady {
  return { name: worker.name, cdpUrl: worker.relay.url, generation: worker.generation };
}

async function postBrowsers(body: Record<string, unknown>, timeoutMs: number): Promise<Response> {
  return cloudBrowserCpFetch(BROWSERS_PATH, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

async function stopAtControlPlane(name: string): Promise<void> {
  try {
    const res = await postBrowsers({ action: "stop", name }, 30_000);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } catch (err) {
    // The control plane stops a worker browser that no `keep` call names for 15 minutes.
    orphanCheckDue = true;
    console.warn(`[worker-browser] stop of ${name} at the control plane failed: ${(err as Error).message}`);
  }
}

async function startWorker(identity: WorkerIdentity): Promise<Worker> {
  const { name } = identity;
  let res: Response;
  try {
    res = await postBrowsers({ action: "ensure", name }, 45_000);
  } catch (err) {
    throw new WorkerBrowserError("browser_unavailable", `control plane: ${(err as Error).message}`);
  }
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (res.status === 409 && body.error === "worker_browser_limit") {
    throw new WorkerBrowserError("browser_busy", "the box runs the highest number of worker browsers");
  }
  if (!res.ok) {
    throw new WorkerBrowserError("browser_unavailable", `control plane: ${String(body.error || res.status)}`);
  }
  // A control plane without worker browsers ignores the name and answers with the shared browser.
  if (body.name !== name) {
    throw new WorkerBrowserError("browser_unavailable", "the control plane answered for another browser");
  }
  let session: CloudSession;
  try {
    session = parseCloudSessionBody(body);
  } catch (err) {
    throw new WorkerBrowserError("browser_unavailable", (err as Error).message);
  }
  const relay = new CdpRelay({
    port: 0,
    label: name,
    resolveUpstream: async () => {
      const current = workers.get(name);
      if (!current || current.relay !== relay) throw new Error("worker browser stopped");
      return current.session.cdpUrl;
    },
  });
  try {
    await relay.start();
  } catch (err) {
    await stopAtControlPlane(name);
    throw new WorkerBrowserError("browser_unavailable", `CDP relay: ${(err as Error).message}`);
  }
  const now = Date.now();
  const worker: Worker = {
    ...identity,
    session,
    relay,
    generation: generationOf(session, relay.url),
    lastCall: now,
    probedAt: now,
    keepUntil: 0,
    taskCheckedAt: 0,
  };
  workers.set(name, worker);
  console.log(`[worker-browser] started ${name} (${workers.size} running)`);
  // The live view has no empty band when the window fills the screen of Browser Use.
  void fillCloudBrowserWindow(session.cdpUrl).catch(() => undefined);
  return worker;
}

async function alive(worker: Worker): Promise<boolean> {
  const now = Date.now();
  if (worker.session.timeoutAt <= now) return false;
  if (now - worker.probedAt < LIVE_PROBE_TTL_MS) return true;
  if (!(await cdpEndpointAlive(worker.session.cdpUrl))) return false;
  worker.probedAt = Date.now();
  return true;
}

/**
 * The browser does not answer: forget the record, so the next call asks the control plane again.
 * The control plane returns the same browser when it still runs, and a new one when it is gone.
 */
async function forgetWorker(worker: Worker): Promise<void> {
  if (workers.get(worker.name) === worker) workers.delete(worker.name);
  await worker.relay.stop().catch(() => undefined);
}

/**
 * Makes sure that the worker browser of `identity` runs, and counts as a browser call for the idle
 * stop. Throws WorkerBrowserError `browser_busy` when the box runs four worker browsers, and
 * `browser_unavailable` when the control plane gave no browser for the name.
 */
export async function ensureWorkerBrowser(identity: WorkerIdentity): Promise<WorkerBrowserReady> {
  const current = workers.get(identity.name);
  if (current) {
    current.lastCall = Date.now();
    if (await alive(current)) return ready(current);
    console.warn(`[worker-browser] ${current.name} does not answer CDP, asking the control plane again`);
    await forgetWorker(current);
  }
  let pending = starting.get(identity.name);
  if (!pending) {
    pending = startWorker(identity).finally(() => starting.delete(identity.name));
    starting.set(identity.name, pending);
  }
  const worker = await pending;
  worker.lastCall = Date.now();
  return ready(worker);
}

/**
 * Stops one worker browser. Joshu keeps a worker browser with a pending browser handoff, except
 * at shutdown. Returns true when a browser stopped.
 */
export async function stopWorkerBrowser(name: string, reason: WorkerBrowserStopReason): Promise<boolean> {
  const worker = workers.get(name);
  if (!worker) return false;
  if (reason !== "shutdown" && hooks.handoffPending?.(name)) return false;
  workers.delete(name);
  const idleForMs = Date.now() - worker.lastCall;
  await worker.relay.stop().catch(() => undefined);
  await stopAtControlPlane(name);
  console.log(`[worker-browser] stopped ${name} (${reason})`);
  // The name of a run of a Hermes cron job is not used again, so its stop needs no notice.
  if (reason === "idle" || reason === "closed" || reason === "task_ended") {
    setWorkerBrowserRestartNotice(name, reason, idleForMs);
  }
  try {
    hooks.onStop?.(name, reason);
  } catch (err) {
    console.warn("[worker-browser] onStop:", (err as Error).message);
  }
  return true;
}

/** Stops each worker browser of the box, also one with a pending browser handoff (shutdown). */
export async function stopAllWorkerBrowsers(): Promise<void> {
  await Promise.all([...workers.keys()].map((name) => stopWorkerBrowser(name, "shutdown")));
}

/** Address of the CDP relay of a running worker browser, for the browser provider of Hermes. */
export function workerBrowserRelayUrl(name: string): string {
  return workers.get(name)?.relay.url ?? "";
}

/** Browser Use address of a running worker browser. It stays in this process. */
export function workerBrowserCdpUrl(name: string): string {
  return workers.get(name)?.session.cdpUrl ?? "";
}

/** Live view address of a running worker browser, or "". See cloudLiveFrameUrl for `browserChrome`. */
export function workerBrowserLiveUrl(name: string, opts: { browserChrome?: boolean } = {}): string {
  const liveUrl = workers.get(name)?.session.liveUrl;
  if (!liveUrl) return "";
  try {
    const url = new URL(liveUrl);
    url.searchParams.set("ui", opts.browserChrome ? "true" : "false");
    return url.toString();
  } catch {
    return "";
  }
}

/** Id of the Browser Use browser behind the name. jWeb reloads the live view when it changes. */
export function workerBrowserId(name: string): string {
  return workers.get(name)?.session.browserId ?? "";
}

export function workerBrowserRunning(name: string): boolean {
  return workers.has(name);
}

export function workerBrowserCount(): number {
  return workers.size;
}

/** Keeps a worker browser from the idle stop, for example while the owner uses its handoff page. */
export function touchWorkerBrowser(name: string): void {
  const worker = workers.get(name);
  if (worker) worker.lastCall = Date.now();
}

async function pageSite(worker: Worker): Promise<string> {
  const now = Date.now();
  if (worker.siteAt && now - worker.siteAt < SITE_TTL_MS) return worker.site ?? "";
  worker.siteAt = now;
  try {
    const base = worker.session.cdpUrl.replace(/^ws(s?):\/\//i, "http$1://").replace(/\/+$/, "");
    const res = await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(2_000) });
    const targets = (await res.json()) as Array<{ type?: string; url?: string }>;
    const page = targets.find((target) => target.type === "page" && /^https?:/i.test(target.url ?? ""));
    worker.site = page?.url ? new URL(page.url).hostname.replace(/^www\./, "") : "";
  } catch {
    worker.site = worker.site ?? "";
  }
  return worker.site ?? "";
}

async function labelOf(worker: Worker): Promise<string> {
  if (!worker.label && !worker.labelAsked) {
    worker.labelAsked = true;
    try {
      if (worker.kind === "kanban" && worker.kanbanTaskId) {
        const task = await hooks.kanbanTask?.(worker.kanbanTaskId, worker.kanbanBoard);
        worker.label = task?.title?.trim() || undefined;
      } else if (worker.kind === "cron" && worker.cronJobId) {
        worker.label = (await hooks.cronJobName?.(worker.cronJobId))?.trim() || undefined;
      }
    } catch {
      // The row shows the fallback text.
    }
  }
  return worker.label ?? (worker.kind === "cron" ? "Scheduled job" : "Task");
}

/**
 * The rows of the browser list of jWeb: one row for each running worker browser. A browser that
 * waits for the owner in a browser handoff comes first, so a narrow pane shows it without a scroll.
 */
export async function listWorkerBrowsers(): Promise<WorkerBrowserRow[]> {
  const rows = await Promise.all(
    [...workers.values()].map(async (worker) => ({
      name: worker.name,
      kind: worker.kind,
      label: await labelOf(worker),
      site: await pageSite(worker),
      handoff: hooks.handoffPending?.(worker.name) ?? false,
    })),
  );
  return rows.sort((a, b) => Number(b.handoff) - Number(a.handoff));
}

/**
 * Tells the control plane which worker browsers are in use, and stops each worker browser of the
 * box that this process does not know (a browser from before a restart of the stack container).
 */
async function keepAndStopOrphans(): Promise<void> {
  const names = [...workers.keys()];
  if (names.length > 0) {
    try {
      const res = await postBrowsers({ action: "keep", names }, 15_000);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      console.warn(`[worker-browser] keep call failed: ${(err as Error).message}`);
    }
  }
  if (!orphanCheckDue) return;
  try {
    const res = await cloudBrowserCpFetch(`${BROWSERS_PATH}?scope=all`, {
      method: "GET",
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as { workers?: Array<{ name?: string }> };
    orphanCheckDue = false;
    for (const entry of body.workers ?? []) {
      const name = entry.name ?? "";
      if (!name || workers.has(name) || starting.has(name)) continue;
      console.log(`[worker-browser] stopping ${name}: it runs with no record on the box`);
      await stopAtControlPlane(name);
    }
  } catch (err) {
    console.warn(`[worker-browser] read of the worker browsers failed: ${(err as Error).message}`);
  }
}

async function tick(nowMs = Date.now()): Promise<void> {
  const idleMs = hooks.idleMs ?? WORKER_BROWSER_IDLE_MS;
  for (const worker of [...workers.values()]) {
    if (hooks.handoffPending?.(worker.name)) {
      // After the browser handoff ends, the worker has the idle time to continue in the same browser.
      worker.lastCall = nowMs;
      worker.keepUntil = nowMs + idleMs;
      continue;
    }
    if (nowMs - worker.lastCall >= idleMs) {
      await stopWorkerBrowser(worker.name, "idle");
      continue;
    }
    if (
      worker.kind === "kanban" &&
      worker.kanbanTaskId &&
      hooks.kanbanTask &&
      nowMs >= worker.keepUntil &&
      nowMs - worker.taskCheckedAt >= TASK_STATUS_EVERY_MS
    ) {
      worker.taskCheckedAt = nowMs;
      const task = await hooks.kanbanTask(worker.kanbanTaskId, worker.kanbanBoard).catch(() => null);
      if (task?.title?.trim()) worker.label = task.title.trim();
      if (task?.status && ENDED_TASK_STATUSES.has(task.status)) {
        await stopWorkerBrowser(worker.name, "task_ended");
      }
    }
  }
  if (nowMs - lastKeepAt >= KEEP_EVERY_MS) {
    lastKeepAt = nowMs;
    await keepAndStopOrphans();
  }
}

export function startWorkerBrowserLifecycle(opts: WorkerBrowserHooks): void {
  hooks = opts;
  if (timer) return;
  timer = setInterval(() => {
    void tick().catch((err) => {
      console.warn("[worker-browser]", err instanceof Error ? err.message : err);
    });
  }, 30_000);
  timer.unref?.();
  // First run soon after the start: stop the worker browsers from before a restart.
  const first = setTimeout(() => {
    void tick().catch(() => undefined);
  }, 5_000);
  first.unref?.();
}

/** Test hook: set the hooks without the timer. */
export function setWorkerBrowserHooksForTests(opts: WorkerBrowserHooks): void {
  hooks = opts;
}

/** Test hook: run one lifecycle tick at the given time. */
export function runWorkerBrowserTickForTests(nowMs?: number): Promise<void> {
  return tick(nowMs);
}

/** Test hook: make the next ensure call probe the CDP address of the worker browser again. */
export function expireWorkerBrowserProbeForTests(name: string): void {
  const worker = workers.get(name);
  if (worker) worker.probedAt = 0;
}

/** Test hook: stop the relays and reset the module state. No call to the control plane. */
export async function resetWorkerBrowsersForTests(): Promise<void> {
  await Promise.all([...workers.values()].map((worker) => worker.relay.stop().catch(() => undefined)));
  workers.clear();
  starting.clear();
  hooks = {};
  lastKeepAt = 0;
  orphanCheckDue = true;
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}
