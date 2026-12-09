#!/usr/bin/env node
/**
 * Unit tests for cloud browser idle / orphan reconcile logic.
 */
import assert from "node:assert/strict";

process.env.CONTROL_PLANE_URL = "https://cp.test";
process.env.INSTANCE_AGENT_TOKEN = "test-token";
process.env.JOSHU_INSTANCE_ID = "inst-1";

const remoteSession = {
  browserId: "bu-123",
  cdpUrl: "wss://cdp.test/session",
  liveUrl: "https://live.test/view",
  timeoutAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
};

let remoteActive = true;
/** Whether the Browser Use CDP discovery endpoint answers (false = browser gone, 502). */
let cdpAlive = true;
let fetchCalls = [];
function mockResponse(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  };
}

global.fetch = async (url, init = {}) => {
  fetchCalls.push({ url: String(url), init });
  const u = String(url);
  if (u.endsWith("/api/instances/browser-use/browsers") && init.method === "GET") {
    if (!remoteActive) return mockResponse(404, { error: "browser_not_running" });
    return mockResponse(200, { ok: true, ...remoteSession });
  }
  if (u.endsWith("/api/instances/browser-use/browsers") && init.method === "POST") {
    const body = JSON.parse(String(init.body || "{}"));
    if (body.action === "stop") {
      remoteActive = false;
      return mockResponse(200, { ok: true, stopped: true });
    }
    remoteActive = true;
    return mockResponse(200, { ok: true, ...remoteSession });
  }
  if (u.endsWith("/json/version")) {
    return mockResponse(cdpAlive ? 200 : 502, cdpAlive ? { Browser: "Chrome" } : {});
  }
  throw new Error(`unexpected fetch ${u} ${init.method ?? "GET"}`);
};

const mod = await import("../dist/cloudBrowser.js");
const {
  resetCloudBrowserStateForTests,
  startCloudBrowserLifecycle,
  reconcileCloudBrowserState,
  stopCloudBrowser,
  cloudBrowserSessionActive,
  cloudBrowserIdleTimeoutMs,
} = mod;

async function settle(ms = 50) {
  await new Promise((r) => setTimeout(r, ms));
}

resetCloudBrowserStateForTests();
remoteActive = true;
assert.equal(cloudBrowserIdleTimeoutMs(), 300_000);

startCloudBrowserLifecycle({
  idleMs: 1000,
  busy: () => false,
  onCdp: async () => {},
});
await settle();
// Simulate stack restart: in-memory session cleared but CP browser still billing.
remoteActive = true;
fetchCalls = [];
await reconcileCloudBrowserState();
assert.equal(fetchCalls.some((c) => c.init.method === "GET"), true);
assert.equal(
  fetchCalls.some((c) => c.init.method === "POST" && JSON.parse(c.init.body).action === "stop"),
  true,
);
assert.equal(cloudBrowserSessionActive(), false);

remoteActive = true;
resetCloudBrowserStateForTests();
startCloudBrowserLifecycle({
  idleMs: 1000,
  busy: () => true,
  onCdp: async () => {},
});
await settle();
fetchCalls = [];
await reconcileCloudBrowserState();
assert.equal(cloudBrowserSessionActive(), true);
assert.equal(
  fetchCalls.some((c) => c.init.method === "POST" && JSON.parse(c.init.body).action === "stop"),
  false,
);

remoteActive = true;
resetCloudBrowserStateForTests();
startCloudBrowserLifecycle({
  idleMs: 999_999,
  busy: () => false,
  onCdp: async () => {},
});
await mod.ensureCloudBrowser();
assert.equal(cloudBrowserSessionActive(), true);
// Live view: page only for the handoff page, Browser Use tabs and address bar for jWeb.
assert.equal(new URL(mod.cloudLiveFrameUrl()).searchParams.get("ui"), "false");
assert.equal(new URL(mod.cloudLiveFrameUrl({ browserChrome: true })).searchParams.get("ui"), "true");
fetchCalls = [];
await stopCloudBrowser("shutdown");
assert.equal(
  fetchCalls.some((c) => c.init.method === "POST" && JSON.parse(c.init.body).action === "stop"),
  true,
);
assert.equal(cloudBrowserSessionActive(), false);

// --- Live view: the tab bar stays hidden, and a stop of the session stops the active page module ---
const { cloudBrowserActivePageRunning, startCloudBrowserActivePage } = await import(
  "../dist/cloudBrowserActivePage.js"
);
remoteActive = true;
resetCloudBrowserStateForTests();
startCloudBrowserLifecycle({ idleMs: 999_999, busy: () => false, onCdp: async () => {} });
await mod.ensureCloudBrowser();
assert.match(mod.cloudLiveFrameUrl(), /[?&]ui=false(&|$)/);
startCloudBrowserActivePage(remoteSession.cdpUrl);
assert.equal(cloudBrowserActivePageRunning(), true);
await stopCloudBrowser("shutdown");
assert.equal(cloudBrowserActivePageRunning(), false);

// --- Idle stop: restart notice for the companion, onStop with the reason ---
{
  const { runCloudBrowserTickForTests, takeCloudBrowserRestartNotice } = mod;
  const stops = [];
  let busy = true;
  remoteActive = true;
  resetCloudBrowserStateForTests();
  startCloudBrowserLifecycle({
    idleMs: 1,
    busy: () => busy,
    onCdp: async () => {},
    onStop: (reason) => stops.push(reason),
  });
  await mod.ensureCloudBrowser();
  await settle(10);
  await runCloudBrowserTickForTests();
  assert.equal(cloudBrowserSessionActive(), true, "busy (for example an unopened handoff) blocks the idle stop");
  busy = false;
  await runCloudBrowserTickForTests();
  assert.equal(cloudBrowserSessionActive(), false);
  assert.deepEqual(stops, ["idle"]);
  const notice = takeCloudBrowserRestartNotice();
  assert.ok(notice, "an idle stop leaves a restart notice");
  assert.match(notice.message, /Joshu stopped the shared browser at /);
  assert.match(notice.message, /The website did not cause this/);
  assert.equal(takeCloudBrowserRestartNotice(), null, "the restart notice is read once");

  // After the idle stop, a reconnect to the CDP relay starts no browser (issue #383).
  const postsBeforeRelay = fetchCalls.length;
  assert.throws(() => mod.cloudBrowserRelayUpstream(), /shared_browser_stopped/);
  await settle(10);
  assert.equal(cloudBrowserSessionActive(), false, "a relay reconnect does not wake the browser");
  assert.equal(fetchCalls.length, postsBeforeRelay, "a relay reconnect asks the control plane for nothing");
  await runCloudBrowserTickForTests();
  assert.equal(cloudBrowserSessionActive(), false);

  // A restart notice older than 6 hours is dropped.
  await mod.ensureCloudBrowser();
  await settle(10);
  await runCloudBrowserTickForTests();
  assert.equal(takeCloudBrowserRestartNotice(Date.now() + 7 * 3600_000), null);

  // A shutdown stop calls onStop but leaves no restart notice.
  await mod.ensureCloudBrowser();
  await stopCloudBrowser("shutdown");
  assert.deepEqual(stops, ["idle", "idle", "shutdown"]);
  assert.equal(takeCloudBrowserRestartNotice(), null);

  // The owner restarts the browser in jWeb: one stop, one new browser, and a notice that names the owner.
  await mod.ensureCloudBrowser();
  const posts = (action) =>
    fetchCalls.filter((c) => c.init.method === "POST" && JSON.parse(c.init.body).action === action).length;
  const stopsBefore = posts("stop");
  const ensuresBefore = posts("ensure");
  const restartedSession = await mod.restartCloudBrowserForOwner();
  assert.ok(restartedSession.cdpUrl, "the restart returns the new browser");
  assert.equal(posts("stop"), stopsBefore + 1);
  assert.equal(posts("ensure"), ensuresBefore + 1);
  assert.equal(cloudBrowserSessionActive(), true, "a new shared browser runs after the restart");
  assert.deepEqual(stops, ["idle", "idle", "shutdown", "owner"]);
  const ownerNotice = takeCloudBrowserRestartNotice();
  assert.ok(ownerNotice, "a restart by the owner leaves a restart notice");
  assert.match(ownerNotice.message, /The owner restarted the shared browser at /);
  assert.match(ownerNotice.message, /The website did not cause this/);

  // A lifecycle tick during the restart, after the stop and before the new browser answers: the
  // reconcile waits for the restart and does not stop the new browser as an orphan. The control
  // plane lists the new browser before its answer to the ensure call reaches the box.
  const tickFetch = global.fetch;
  let releaseEnsure;
  const ensureHeld = new Promise((resolve) => {
    releaseEnsure = resolve;
  });
  let ensureStarted;
  const ensureSeen = new Promise((resolve) => {
    ensureStarted = resolve;
  });
  global.fetch = async (url, init = {}) => {
    if (String(url).endsWith("/api/instances/browser-use/browsers") && init.method === "POST") {
      const body = JSON.parse(String(init.body || "{}"));
      if (body.action === "ensure") {
        const answer = await tickFetch(url, init);
        ensureStarted();
        await ensureHeld;
        return answer;
      }
    }
    return tickFetch(url, init);
  };
  const stopsBeforeRace = posts("stop");
  const restartRun = mod.restartCloudBrowserForOwner();
  await ensureSeen;
  assert.equal(cloudBrowserSessionActive(), false, "the session is empty between the stop and the new browser");
  const tickRun = runCloudBrowserTickForTests();
  await settle(10);
  releaseEnsure();
  await restartRun;
  await tickRun;
  global.fetch = tickFetch;
  assert.equal(posts("stop"), stopsBeforeRace + 1, "the tick stops no browser during the restart");
  assert.equal(cloudBrowserSessionActive(), true, "the new shared browser still runs after the tick");
  assert.deepEqual(stops, ["idle", "idle", "shutdown", "owner", "owner"]);
  takeCloudBrowserRestartNotice();
  await stopCloudBrowser("shutdown");
}

// --- One restart notice for each browser (change worker-browsers) ---
{
  const { setWorkerBrowserRestartNotice, takeCloudBrowserRestartNotice } = mod;
  resetCloudBrowserStateForTests();
  // Scenario "Two workers use the browser after an idle stop": Joshu stopped the worker browsers
  // of two workers after 5 minutes without a call.
  setWorkerBrowserRestartNotice("k-t_1", "idle", 5 * 60_000);
  setWorkerBrowserRestartNotice("k-t_2", "idle", 6 * 60_000);
  // The shared browser did not stop: a call of the companion gets no notice.
  assert.equal(takeCloudBrowserRestartNotice(), null);
  const first = takeCloudBrowserRestartNotice(Date.now(), "k-t_1");
  assert.match(first.message, /^Joshu stopped the browser of this task at .* after 5 minutes with no browser call/);
  assert.match(first.message, /The website did not cause this/);
  assert.equal(takeCloudBrowserRestartNotice(Date.now(), "k-t_1"), null, "one notice for each browser");
  const second = takeCloudBrowserRestartNotice(Date.now(), "k-t_2");
  assert.equal(second.idleMinutes, 6);
  // The Kanban task ended, and a later call of the same task gets the reason.
  setWorkerBrowserRestartNotice("k-t_3", "task_ended", 60_000);
  assert.match(takeCloudBrowserRestartNotice(Date.now(), "k-t_3").message, /because its Kanban task was done, blocked, or archived/);
  // A restart notice older than 6 hours is dropped, at the read and at the next stop.
  setWorkerBrowserRestartNotice("k-t_4", "idle", 5 * 60_000);
  assert.equal(takeCloudBrowserRestartNotice(Date.now() + 7 * 3600_000, "k-t_4"), null);
  setWorkerBrowserRestartNotice("k-t_5", "idle", 5 * 60_000, Date.now() - 7 * 3600_000);
  setWorkerBrowserRestartNotice("k-t_6", "idle", 5 * 60_000);
  assert.equal(takeCloudBrowserRestartNotice(Date.now() - 7 * 3600_000 + 1000, "k-t_5"), null, "the next stop dropped the old notice");
  assert.ok(takeCloudBrowserRestartNotice(Date.now(), "k-t_6"));
  // The shared browser has no worker notice.
  setWorkerBrowserRestartNotice("", "idle", 5 * 60_000);
  assert.equal(takeCloudBrowserRestartNotice(), null);
  resetCloudBrowserStateForTests();
}

// --- ensureLiveCloudBrowser (Hermes browser_* wake / self-heal) ---
const { ensureLiveCloudBrowser, expireCloudBrowserProbeForTests, cloudCdpUrl, hermesBrowserActivityRecent } = mod;
const ensurePosts = () =>
  fetchCalls.filter((c) => c.init.method === "POST" && JSON.parse(c.init.body).action === "ensure").length;
const probes = () => fetchCalls.filter((c) => c.url.endsWith("/json/version")).length;

// No session (idle-stopped): ensure provisions one and counts as Hermes activity.
resetCloudBrowserStateForTests();
const retargets = [];
startCloudBrowserLifecycle({
  idleMs: 999_999,
  busy: () => false,
  onCdp: async (url) => {
    retargets.push(url);
  },
});
remoteActive = false;
cdpAlive = true;
fetchCalls = [];
const woke = await ensureLiveCloudBrowser();
assert.equal(woke.cdpUrl, remoteSession.cdpUrl);
assert.equal(ensurePosts(), 1);
assert.equal(cloudBrowserSessionActive(), true);
assert.equal(hermesBrowserActivityRecent(5_000), true);
assert.deepEqual(retargets, [remoteSession.cdpUrl]);

// Fresh session: trusted without a probe or CP round trip; concurrent calls share one run.
fetchCalls = [];
const [a, b] = await Promise.all([ensureLiveCloudBrowser(), ensureLiveCloudBrowser()]);
assert.equal(a.cdpUrl, remoteSession.cdpUrl);
assert.equal(b.cdpUrl, remoteSession.cdpUrl);
assert.equal(fetchCalls.length, 0);

// While the browser runs, the relay gets its endpoint with no probe and no control plane call.
assert.equal(mod.cloudBrowserRelayUpstream(), remoteSession.cdpUrl);
assert.equal(fetchCalls.length, 0);

// Probe TTL elapsed, browser still up: one probe, no CP ensure.
expireCloudBrowserProbeForTests();
fetchCalls = [];
await ensureLiveCloudBrowser();
assert.equal(probes(), 1);
assert.equal(ensurePosts(), 0);

// Browser died behind our back (Browser Use 502): re-ensure adopts the new CDP URL.
expireCloudBrowserProbeForTests();
cdpAlive = false;
remoteSession.cdpUrl = "wss://cdp.test/session-2";
remoteSession.browserId = "bu-456";
fetchCalls = [];
const healed = await ensureLiveCloudBrowser();
assert.equal(probes(), 1);
assert.equal(ensurePosts(), 1);
assert.equal(healed.cdpUrl, "wss://cdp.test/session-2");
assert.equal(cloudCdpUrl(), "wss://cdp.test/session-2");
assert.deepEqual(retargets, ["wss://cdp.test/session", "wss://cdp.test/session-2"]);
cdpAlive = true;

// Control plane cannot provide a browser: the caller sees the error (route maps it to browser_unavailable).
resetCloudBrowserStateForTests();
startCloudBrowserLifecycle({ idleMs: 999_999, busy: () => false, onCdp: async () => {} });
const realFetch = global.fetch;
global.fetch = async (url, init = {}) => {
  if (String(url).endsWith("/api/instances/browser-use/browsers") && init.method === "POST") {
    return mockResponse(503, { error: "browser_use_create_503" });
  }
  return realFetch(url, init);
};
await assert.rejects(ensureLiveCloudBrowser(), /browser_use_create_503/);
global.fetch = realFetch;
resetCloudBrowserStateForTests();

console.log("test-cloud-browser-lifecycle — all passed");
