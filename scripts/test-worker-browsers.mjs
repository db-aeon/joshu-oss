#!/usr/bin/env node
/**
 * Tests of the worker browsers (change worker-browsers, spec shared-browser): the session name
 * of a caller, the start of a worker browser through the control plane, the limit of four, the
 * stop cases, the browser that a pending browser handoff keeps, the restart notice of each
 * browser, and the routes for the Hermes plugin and for jWeb.
 *
 * The control plane and the CDP addresses of Browser Use are fakes behind `fetch`. Each worker
 * browser gets a real CDP relay on a local port.
 *
 *   npm run test:worker-browsers
 */
import assert from "node:assert/strict";
import express from "express";

process.env.CONTROL_PLANE_URL = "https://cp.test";
process.env.INSTANCE_AGENT_TOKEN = "test-token";
process.env.JOSHU_INSTANCE_ID = "inst-1";

const realFetch = globalThis.fetch;
const WORKER_LIMIT = 4;
const NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** The fake control plane: the worker browsers by name, as the control plane change makes them. */
const cp = {
  browsers: new Map(),
  calls: [],
  down: false,
  /** True for a control plane without worker browsers: it ignores the name. */
  old: false,
  /** True for a control plane that answers with a browser of another name. */
  wrongName: false,
  made: 0,
  /** Host names of the CDP addresses that do not answer. */
  dead: new Set(),
  /** Page address of each worker browser, by name. */
  pages: new Map(),
};

function json(status, body) {
  return { status, ok: status >= 200 && status < 300, json: async () => body };
}

function sessionOf(name) {
  cp.made += 1;
  return {
    browserId: `bu-${name}-${cp.made}`,
    cdpUrl: `wss://${name}-${cp.made}.cdp.test`,
    liveUrl: `https://live.test/${name}-${cp.made}?token=secret`,
    timeoutAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  };
}

globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  if (url.startsWith("http://127.0.0.1:")) return realFetch(input, init);
  if (url.startsWith("https://cp.test/api/instances/browser-use/browsers")) {
    if (cp.down) throw new Error("fetch failed");
    assert.equal(init.headers.Authorization, "Bearer inst-1.test-token");
    if ((init.method ?? "GET") === "GET") {
      cp.calls.push({ action: "list" });
      return json(200, { ok: true, shared: null, workers: [...cp.browsers.keys()].map((name) => ({ name })) });
    }
    const body = JSON.parse(String(init.body || "{}"));
    cp.calls.push(body);
    if (body.action === "ensure") {
      if (cp.old) return json(200, { ok: true, ...sessionOf("shared") });
      assert.match(body.name, NAME_RE);
      if (cp.wrongName) return json(200, { ok: true, name: "k-other", ...sessionOf("k-other") });
      if (!cp.browsers.has(body.name)) {
        if (cp.browsers.size >= WORKER_LIMIT) return json(409, { error: "worker_browser_limit" });
        cp.browsers.set(body.name, sessionOf(body.name));
      }
      return json(200, { ok: true, name: body.name, ...cp.browsers.get(body.name) });
    }
    if (body.action === "stop") {
      cp.browsers.delete(body.name);
      return json(200, { ok: true, stopped: true });
    }
    if (body.action === "keep") return json(200, { ok: true, workers: body.names });
    return json(400, { error: "invalid_action" });
  }
  const cdp = url.match(/^https:\/\/([^/]+)\.cdp\.test\/json\/(version|list)$/);
  if (cdp) {
    if (cp.dead.has(cdp[1])) return json(502, {});
    if (cdp[2] === "version") return json(200, { Browser: "Chrome" });
    const name = cdp[1].replace(/-\d+$/, "");
    const page = cp.pages.get(name);
    return json(200, page ? [{ type: "page", url: page }] : []);
  }
  throw new Error(`unexpected fetch ${url}`);
};

const workers = await import("../src/workerBrowsers.ts");
const routes = await import("../src/workerBrowserRoutes.ts");
const cloud = await import("../src/cloudBrowser.ts");
const store = await import("../src/browserHandoff/store.ts");

const MIN = 60_000;
const calls = (action) => cp.calls.filter((call) => call.action === action);
const ensureDeps = {
  cloud: true,
  ensureShared: async () => ({ cdpUrl: "http://127.0.0.1:9333", generation: 7 }),
  takeNotice: (browser) => cloud.takeCloudBrowserRestartNotice(Date.now(), browser),
};
const ensure = (caller) => routes.browserEnsureAnswer(caller, ensureDeps);
const kanban = (id) => ({ kanbanTaskId: id, kanbanBoard: "default", hermesTaskId: `task-${id}` });
const cron = (job, run) => ({ hermesTaskId: `cron:${job}:${run}`, hermesSessionId: `s-${run}` });

async function reset() {
  await workers.resetWorkerBrowsersForTests();
  cloud.resetCloudBrowserStateForTests();
  cp.browsers.clear();
  cp.calls.length = 0;
  cp.down = false;
  cp.old = false;
  cp.wrongName = false;
  cp.dead.clear();
  cp.pages.clear();
}

// --- The session name of a caller ---
{
  // A conversation with the owner has no worker browser.
  assert.equal(workers.workerIdentity({ hermesTaskId: "conv-1", hermesSessionId: "s-1" }), null);
  assert.equal(workers.workerIdentity({}), null);
  assert.deepEqual(workers.workerIdentity(kanban("t_1a2b")), {
    name: "k-t_1a2b",
    kind: "kanban",
    kanbanTaskId: "t_1a2b",
    kanbanBoard: "default",
  });
  assert.deepEqual(workers.workerIdentity(cron("job1", "run1")), { name: "c-job1-run1", kind: "cron", cronJobId: "job1" });
  // Two runs of one job get two names.
  assert.notEqual(workers.workerIdentity(cron("job1", "run1")).name, workers.workerIdentity(cron("job1", "run2")).name);
  // The control plane accepts each name, also for a long id or an id with other characters.
  const long = "x".repeat(80);
  for (const caller of [kanban(`${long}a`), kanban(`${long}b`), kanban("board/7 #9"), cron("a:b", "c d")]) {
    assert.match(workers.workerIdentity(caller).name, NAME_RE);
  }
  assert.notEqual(workers.workerIdentity(kanban(`${long}a`)).name, workers.workerIdentity(kanban(`${long}b`)).name);
}

// --- Local Chromium: no session name and no worker browser ---
{
  await reset();
  const answer = await routes.browserEnsureAnswer(kanban("t_1"), { ...ensureDeps, cloud: false });
  assert.deepEqual(answer, { status: 200, body: { ok: true, backend: "local", cdpUrl: "" } });
  assert.equal(cp.calls.length, 0);
}

// --- Scenario "Companion browses in a conversation with the owner": the shared browser ---
{
  await reset();
  const answer = await ensure({ hermesTaskId: "conv-1", hermesSessionId: "s-1" });
  assert.deepEqual(answer, {
    status: 200,
    body: { ok: true, backend: "cloud", session: "", cdpUrl: "http://127.0.0.1:9333", generation: 7 },
  });
  assert.equal(cp.calls.length, 0, "no worker browser for the owner");
}

// --- Scenario "Two Hermes cron jobs use the web at the same time" ---
{
  await reset();
  const first = await ensure(cron("job1", "run1"));
  const second = await ensure(cron("job2", "run1"));
  assert.equal(first.status, 200);
  assert.equal(first.body.session, "c-job1-run1");
  assert.equal(second.body.session, "c-job2-run1");
  assert.notEqual(first.body.generation, second.body.generation);
  assert.equal(first.body.cdpUrl, undefined, "the answer for the hook has no address");
  assert.deepEqual(calls("ensure").map((call) => call.name), ["c-job1-run1", "c-job2-run1"]);
  // Each worker browser has its own CDP relay on a local port. The Browser Use address stays in the server.
  const relays = ["c-job1-run1", "c-job2-run1"].map((name) => workers.workerBrowserRelayUrl(name));
  assert.match(relays[0], /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.notEqual(relays[0], relays[1]);
  assert.equal(workers.workerBrowserCount(), 2);
  // The next call of the same run uses the same browser, with no call to the control plane.
  const again = await ensure(cron("job1", "run1"));
  assert.equal(again.body.generation, first.body.generation);
  assert.equal(calls("ensure").length, 2);
  // The live view address of a worker browser, with and without the Browser Use chrome.
  assert.match(workers.workerBrowserLiveUrl("c-job1-run1", { browserChrome: true }), /ui=true/);
  assert.match(workers.workerBrowserLiveUrl("c-job1-run1"), /ui=false/);
  assert.equal(workers.workerBrowserLiveUrl("c-none"), "");
}

// --- Scenario "Fifth worker asks for a browser" ---
{
  await reset();
  for (const id of ["t_1", "t_2", "t_3", "t_4"]) assert.equal((await ensure(kanban(id))).status, 200);
  const fifth = await ensure(kanban("t_5"));
  assert.deepEqual(fifth, { status: 409, body: { ok: false, backend: "cloud", session: "k-t_5", error: "browser_busy" } });
  assert.equal(workers.workerBrowserCount(), 4, "each other browser stays");
  assert.equal(workers.workerBrowserRelayUrl("k-t_5"), "");
  // One of the four ends: the fifth worker gets a browser on its next try.
  assert.equal(await workers.stopWorkerBrowser("k-t_1", "task_ended"), true);
  assert.equal((await ensure(kanban("t_5"))).status, 200);
}

// --- Scenario "The control plane does not answer" ---
{
  await reset();
  cp.down = true;
  const answer = await ensure(kanban("t_1"));
  assert.deepEqual(answer, { status: 502, body: { ok: false, backend: "cloud", session: "k-t_1", error: "browser_unavailable" } });
  assert.equal(workers.workerBrowserCount(), 0);
  cp.down = false;
  // A control plane without worker browsers answers with the shared browser: the box refuses it.
  cp.old = true;
  const old = await ensure(kanban("t_1"));
  assert.equal(old.status, 502);
  assert.equal(old.body.error, "browser_unavailable");
  assert.equal(workers.workerBrowserRelayUrl("k-t_1"), "", "a worker never gets the shared browser");
  cp.old = false;
  // The control plane answers with the browser of another name: the box refuses it.
  cp.wrongName = true;
  const other = await ensure(kanban("t_1"));
  assert.equal(other.status, 502);
  assert.equal(other.body.error, "browser_unavailable");
  assert.equal(workers.workerBrowserCount(), 0, "a worker never gets the browser of another worker");
}

// --- Scenario "Run of a Hermes cron job ends" ---
{
  await reset();
  await ensure(cron("job1", "run1"));
  await ensure(kanban("t_1"));
  assert.equal(await routes.browserRunEnded({ hermesTaskId: "conv-1" }), "");
  // The end of a run of a Kanban worker keeps its browser: the state of the Kanban task decides.
  assert.equal(await routes.browserRunEnded(kanban("t_1")), "");
  assert.equal(await routes.browserRunEnded(cron("job1", "run1")), "c-job1-run1");
  assert.deepEqual(calls("stop").map((call) => call.name), ["c-job1-run1"]);
  assert.deepEqual((await workers.listWorkerBrowsers()).map((row) => row.name), ["k-t_1"], "the browser list drops the row");
  // The name of a run is not used again, so its stop leaves no restart notice.
  assert.equal(cloud.takeCloudBrowserRestartNotice(Date.now(), "c-job1-run1"), null);
}

// --- Scenario "Worker stops using the web", and the restart notice of each browser ---
{
  await reset();
  const stops = [];
  workers.setWorkerBrowserHooksForTests({ onStop: (name, reason) => stops.push(`${name}:${reason}`) });
  const start = Date.now();
  const before = await ensure(kanban("t_1"));
  await ensure(kanban("t_2"));
  await workers.runWorkerBrowserTickForTests(start + 4 * MIN);
  assert.equal(workers.workerBrowserCount(), 2, "4 minutes without a call keep the browser");
  await workers.runWorkerBrowserTickForTests(start + 5 * MIN + 1000);
  assert.equal(workers.workerBrowserCount(), 0);
  assert.deepEqual(stops, ["k-t_1:idle", "k-t_2:idle"]);
  assert.equal(cp.browsers.size, 0);
  // Scenario "Two workers use the browser after an idle stop": browser_restarted once for each
  // worker, and none for the companion in the shared browser, which did not stop.
  const shared = await ensure({ hermesTaskId: "conv-1" });
  assert.equal(shared.body.restarted, undefined);
  for (const id of ["t_1", "t_2"]) {
    const first = await ensure(kanban(id));
    assert.match(first.body.restarted.message, /^Joshu stopped the browser of this task at /);
    assert.equal((await ensure(kanban(id))).body.restarted, undefined, "the notice is given one time");
  }
  // A new browser is behind the name, so the generation changes and Hermes drops its session.
  assert.notEqual((await ensure(kanban("t_1"))).body.generation, before.body.generation);
  // A restart notice older than 6 hours is dropped.
  await workers.stopWorkerBrowser("k-t_1", "idle");
  assert.equal(cloud.takeCloudBrowserRestartNotice(Date.now() + 6 * 60 * MIN + 1000, "k-t_1"), null);
}

// --- The Kanban task of a worker browser is done, blocked, or archived ---
{
  await reset();
  const status = new Map([["t_1", "running"], ["t_2", "running"], ["t_3", "running"]]);
  const stops = [];
  workers.setWorkerBrowserHooksForTests({
    kanbanTask: async (id, board) => {
      assert.equal(board, "default");
      return { status: status.get(id), title: `Title of ${id}` };
    },
    onStop: (name, reason) => stops.push(`${name}:${reason}`),
  });
  const start = Date.now();
  for (const id of ["t_1", "t_2", "t_3"]) await ensure(kanban(id));
  await workers.runWorkerBrowserTickForTests(start + MIN);
  assert.equal(workers.workerBrowserCount(), 3, "a running task keeps its browser");
  status.set("t_1", "done");
  status.set("t_2", "blocked");
  status.set("t_3", "archived");
  await workers.runWorkerBrowserTickForTests(start + 2 * MIN);
  assert.deepEqual(stops, ["k-t_1:task_ended", "k-t_2:task_ended", "k-t_3:task_ended"]);
  assert.equal(workers.workerBrowserCount(), 0);
}

// --- Scenario "Worker waits for the owner": a pending browser handoff keeps the browser ---
{
  await reset();
  let pending = true;
  const stops = [];
  workers.setWorkerBrowserHooksForTests({
    handoffPending: (name) => pending && name === "k-t_1",
    kanbanTask: async () => ({ status: "blocked", title: "Book the flight to Lisbon" }),
    onStop: (name, reason) => stops.push(`${name}:${reason}`),
  });
  const start = Date.now();
  const first = await ensure(kanban("t_1"));
  // The task is blocked for the browser handoff, and 40 minutes pass with no browser call.
  for (let minute = 1; minute <= 40; minute += 1) await workers.runWorkerBrowserTickForTests(start + minute * MIN);
  assert.equal(workers.workerBrowserCount(), 1, "the worker browser keeps running on the staged page");
  // Hermes closes its session after `browser.inactivity_timeout`: Joshu keeps the browser.
  assert.equal(await workers.stopWorkerBrowser("k-t_1", "closed"), false);
  assert.equal(await workers.stopWorkerBrowser("k-t_1", "task_ended"), false);
  assert.deepEqual(stops, []);
  assert.deepEqual(await workers.listWorkerBrowsers(), [
    { name: "k-t_1", kind: "kanban", label: "Book the flight to Lisbon", site: "", handoff: true },
  ]);
  // The owner finishes. The next call of the worker gets the same browser, with no restart notice.
  pending = false;
  const next = await ensure(kanban("t_1"));
  assert.equal(next.body.generation, first.body.generation);
  assert.equal(next.body.restarted, undefined);
  assert.equal(calls("ensure").length, 1);
  // The task is still blocked when the handoff ends: the worker has 5 minutes to continue.
  pending = true;
  await workers.runWorkerBrowserTickForTests(start + 41 * MIN);
  pending = false;
  await workers.runWorkerBrowserTickForTests(start + 43 * MIN);
  assert.equal(workers.workerBrowserCount(), 1);
  await workers.runWorkerBrowserTickForTests(start + 47 * MIN);
  assert.deepEqual(stops, ["k-t_1:idle"]);
}

// --- Scenario "The stack container restarts" and the shutdown ---
{
  await reset();
  // Two worker browsers from before the restart run at the control plane, with no record on the box.
  cp.browsers.set("k-old_1", sessionOf("k-old_1"));
  cp.browsers.set("c-old-run", sessionOf("c-old-run"));
  await ensure(kanban("t_1"));
  await workers.runWorkerBrowserTickForTests(Date.now() + 1000);
  assert.deepEqual([...cp.browsers.keys()], ["k-t_1"], "the browsers with no record are stopped");
  // The keep call names the worker browsers in use, so the control plane does not sweep them.
  assert.deepEqual(calls("keep").map((call) => call.names), [["k-t_1"]]);
  assert.equal(calls("list").length, 1);
  await workers.runWorkerBrowserTickForTests(Date.now() + 4 * MIN);
  assert.equal(calls("keep").length, 2);
  assert.equal(calls("list").length, 1, "one read after a start is enough");
  // Shutdown stops each worker browser, also one with a pending browser handoff, and leaves no notice.
  workers.setWorkerBrowserHooksForTests({ handoffPending: () => true });
  await workers.stopAllWorkerBrowsers();
  assert.equal(workers.workerBrowserCount(), 0);
  assert.equal(cp.browsers.size, 0);
  assert.equal(cloud.takeCloudBrowserRestartNotice(Date.now(), "k-t_1"), null);
}

// --- A worker browser that does not answer: the box asks the control plane again ---
{
  await reset();
  const first = await ensure(kanban("t_1"));
  cp.dead.add("k-t_1-" + cp.made);
  cp.browsers.delete("k-t_1");
  workers.expireWorkerBrowserProbeForTests("k-t_1");
  const second = await ensure(kanban("t_1"));
  assert.equal(second.status, 200);
  assert.notEqual(second.body.generation, first.body.generation);
  assert.equal(calls("stop").length, 0, "a failed probe stops no browser at the control plane");
}

// --- The browser list: the title or the job name, the site, and the handoff mark ---
{
  await reset();
  workers.setWorkerBrowserHooksForTests({
    kanbanTask: async () => ({ status: "running", title: "Book the flight to Lisbon" }),
    cronJobName: async (jobId) => (jobId === "job1" ? "Morning watchlist" : undefined),
    handoffPending: (name) => name === "k-t_7",
  });
  await ensure(cron("job1", "run1"));
  await ensure(cron("job9", "run1"));
  await ensure(kanban("t_7"));
  cp.pages.set("c-job1-run1", "https://www.finance.example/quote?s=secret");
  cp.pages.set("k-t_7", "https://air.example/checkout");
  // The browser that waits for the owner comes first. The other rows keep the order of their start.
  assert.deepEqual(await workers.listWorkerBrowsers(), [
    { name: "k-t_7", kind: "kanban", label: "Book the flight to Lisbon", site: "air.example", handoff: true },
    { name: "c-job1-run1", kind: "cron", label: "Morning watchlist", site: "finance.example", handoff: false },
    { name: "c-job9-run1", kind: "cron", label: "Scheduled job", site: "", handoff: false },
  ]);
}

// --- A browser handoff records its browser, and each browser has its own lock ---
{
  const os = await import("node:os");
  const fs = await import("node:fs");
  const path = await import("node:path");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "joshu-worker-browsers-"));
  try {
    const first = store.createHandoff(root, { pageUrl: "https://air.example/login", pageTitle: "Sign in", instructions: "Sign in.", browser: "k-t_7" });
    assert.equal(store.handoffBrowser(first), "k-t_7");
    // Scenario "One worker waits for a sign-in, another worker keeps working".
    assert.equal(store.isBrowserHandoffLocked(root, "k-t_7").locked, true);
    assert.equal(store.isBrowserHandoffLocked(root, "k-t_7").handoffId, first.id);
    assert.equal(store.isBrowserHandoffLocked(root, "k-t_8").locked, false);
    assert.equal(store.isBrowserHandoffLocked(root).locked, false, "the shared browser is not locked");
    // Scenario "Two browser handoffs wait": one pending handoff for each browser.
    const second = store.createHandoff(root, { pageUrl: "https://shop.example/cart", pageTitle: "Cart", instructions: "Pay.", browser: "k-t_8" });
    const shared = store.createHandoff(root, { pageUrl: "https://bank.example/", pageTitle: "Bank", instructions: "Sign in." });
    assert.equal(store.listPendingHandoffs(root).length, 3);
    assert.equal(store.getPendingHandoffForBrowser(root, "k-t_8").id, second.id);
    assert.equal(store.getPendingHandoffForBrowser(root, "").id, shared.id);
    assert.throws(
      () => store.createHandoff(root, { pageUrl: "https://air.example/pay", pageTitle: "Pay", instructions: "Pay.", browser: "k-t_7" }),
      new RegExp(`browser_handoff_already_pending:${first.id}`),
    );
    // A stop of one worker browser is stamped on the handoff of that browser only.
    store.markHandoffsBrowserStopped(root, "idle", Date.now(), "k-t_7");
    assert.ok(store.getHandoffRecord(root, first.id).browserStoppedAt);
    assert.equal(store.getHandoffRecord(root, second.id).browserStoppedAt, undefined);
    assert.equal(store.getHandoffRecord(root, shared.id).browserStoppedAt, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// --- The routes for the Hermes plugin (localhost) and for jWeb (desktop session) ---
{
  await reset();
  workers.setWorkerBrowserHooksForTests({});
  let desktopSession = false;
  const app = express();
  app.use(express.json());
  routes.registerWorkerBrowserRoutes(app, {
    cloud: () => true,
    sharedRelayUrl: () => "http://127.0.0.1:9333",
    verifyDesktopSession: async () => desktopSession,
  });
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (path, headers = {}) => {
    const res = await realFetch(`${base}${path}`, { headers });
    return { status: res.status, body: await res.json() };
  };
  const post = async (path, body, headers = {}) => {
    const res = await realFetch(`${base}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  try {
    await ensure(cron("job1", "run1"));
    await ensure(kanban("t_1"));
    // The browser provider of Hermes reads the address of a browser.
    assert.deepEqual(await get("/api/browser/address"), { status: 200, body: { ok: true, name: "", cdpUrl: "http://127.0.0.1:9333" } });
    const named = await get("/api/browser/address?name=c-job1-run1");
    assert.equal(named.body.cdpUrl, workers.workerBrowserRelayUrl("c-job1-run1"));
    assert.deepEqual(await get("/api/browser/address?name=c-none"), { status: 404, body: { ok: false, error: "browser_not_running" } });
    // A request through the proxy of the box is not a localhost request.
    const proxied = { "X-Forwarded-For": "203.0.113.5" };
    assert.equal((await get("/api/browser/address", proxied)).status, 403);
    assert.equal((await post("/api/browser/close", { name: "k-t_1" }, proxied)).status, 403);
    assert.equal((await post("/api/browser/run-ended", cron("job1", "run1"), proxied)).status, 403);
    assert.equal(workers.workerBrowserCount(), 2);
    // The end of a run stops the browser of a run of a Hermes cron job only.
    assert.deepEqual((await post("/api/browser/run-ended", kanban("t_1"))).body, { ok: true, stopped: false });
    assert.deepEqual((await post("/api/browser/run-ended", cron("job1", "run1"))).body, { ok: true, stopped: true });
    // Hermes closed the session of a worker browser.
    assert.deepEqual((await post("/api/browser/close", { name: "k-t_1" })).body, { ok: true, stopped: true });
    assert.deepEqual((await post("/api/browser/close", { name: "k-t_1" })).body, { ok: true, stopped: false });
    assert.deepEqual((await post("/api/browser/close", {})).body, { ok: true, stopped: false });
    assert.equal(workers.workerBrowserCount(), 0);
    // The browser list is for the desktop session of the owner only.
    await ensure(kanban("t_2"));
    assert.equal((await get("/api/browser/workers")).status, 401);
    desktopSession = true;
    const list = await get("/api/browser/workers");
    assert.deepEqual(list.body.browsers.map((row) => row.name), ["k-t_2"]);
    assert.doesNotMatch(JSON.stringify(list.body), /cdp\.test|live\.test|secret/, "the list has no Browser Use address");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

await reset();
globalThis.fetch = realFetch;
console.log("ok — worker browsers");
