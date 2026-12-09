#!/usr/bin/env npx tsx
/**
 * Unit checks for browser handoff store, tokens, lock stub, and Hermes patch marker.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { browserHandoffLockStub } from "../src/browserHandoff/lock.ts";
import { HANDOFF_VIEWPORT } from "../src/browserHandoff/routes.ts";
import {
  cancelHandoff,
  completeHandoff,
  createHandoff,
  extendHandoffExpiry,
  getHandoffRecord,
  getPendingHandoff,
  handoffMaxTtlMs,
  handoffStatusMessage,
  markHandoffsBrowserStopped,
  handoffOwnerActivityMs,
  handoffUrlForRecord,
  isBrowserHandoffLocked,
  pendingHandoffBlocksCloudBrowser,
  setHandoffLastScan,
  touchHandoffOwnerActivity,
} from "../src/browserHandoff/store.ts";
import { boxLoginRedirectLocation, sanitizeHandoffReturnPath } from "../src/browserHandoff/boxAuth.ts";
import { mintHandoffToken, mintHandoffAuthToken, verifyHandoffAuthToken, verifyHandoffToken } from "../src/browserHandoff/token.ts";
import {
  catalogForScanPrompt,
  heuristicOverlayScan,
  sanitizeCatalog,
} from "../src/browserHandoff/formCatalog.ts";
import { buildHandoffScanPrompt } from "../src/browserHandoff/formScan.ts";
import { isOauthPopupUrl } from "../src/camofoxSession.ts";
import {
  looksLikeOwnerHandoffComplete,
  smsSessionKeysCompatible,
  tryCompletePendingHandoffForOwnerSession,
  tryCompletePendingHandoffFromOwnerConfirm,
} from "../src/browserHandoff/ownerHandoffConfirm.ts";
import {
  buildSmsHandoffContinuationMessages,
  loadHandoffTaskContext,
} from "../src/browserHandoff/smsContinue.ts";

function tempProjectRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "joshu-handoff-test-"));
}

function rmRoot(root) {
  fs.rmSync(root, { recursive: true, force: true });
}

// --- token ---
const id = "00000000-0000-4000-8000-000000000099";
const expMs = Date.now() + 60_000;
const token = mintHandoffToken(id, expMs);
assert.equal(verifyHandoffToken(id, String(expMs), token).ok, true);
assert.equal(verifyHandoffToken(id, String(expMs), "bad").ok, false);
assert.equal(verifyHandoffToken(id, String(Date.now() - 1000), token).ok, false);
const pastExp = Date.now() - 60_000;
const pastTok = mintHandoffToken(id, pastExp);
assert.equal(verifyHandoffToken(id, String(pastExp), pastTok).ok, true);
const authTok = mintHandoffAuthToken(id, expMs);
assert.equal(verifyHandoffAuthToken(id, String(expMs), authTok).ok, true);
assert.equal(verifyHandoffAuthToken(id, String(expMs), token).ok, false);
assert.notEqual(authTok, token);

// --- store lifecycle ---
const root = tempProjectRoot();
try {
  const record = createHandoff(root, {
    pageUrl: "https://example.com/checkout",
    pageTitle: "Checkout",
    instructions: "Review and pay",
  });
  assert.equal(record.status, "pending");
  assert.equal(getPendingHandoff(root)?.id, record.id);

  const lock = isBrowserHandoffLocked(root);
  assert.equal(lock.locked, true);
  assert.equal(lock.handoffId, record.id);

  const stub = browserHandoffLockStub(root);
  assert.equal(stub?.error, "browser_handoff_locked");

  assert.throws(
    () =>
      createHandoff(root, {
        pageUrl: "https://example.com/other",
        pageTitle: "Other",
        instructions: "second",
      }),
    /browser_handoff_already_pending/,
  );

  const url = handoffUrlForRecord(record);
  assert.match(url, /\/handoff\//);
  assert.match(url, /[?&]t=/);
  assert.match(url, /[?&]exp=/);

  assert.ok(record.lastOwnerActivityAt);
  assert.equal(pendingHandoffBlocksCloudBrowser(root), true);

  const extended = extendHandoffExpiry(root, record.id);
  assert.ok(extended);
  assert.ok(Date.parse(extended.expiresAt) >= Date.parse(record.expiresAt));
  assert.ok(extended.lastOwnerActivityAt);

  const completed = completeHandoff(root, record.id);
  assert.equal(completed?.status, "completed");
  assert.equal(isBrowserHandoffLocked(root).locked, false);
  assert.equal(browserHandoffLockStub(root), null);

  const scanRoot = tempProjectRoot();
  try {
    const pending = createHandoff(scanRoot, {
      pageUrl: "https://example.com/login",
      pageTitle: "Login",
      instructions: "sign in",
    });
    const scanned = setHandoffLastScan(scanRoot, pending.id, {
      fieldIds: ["f0-e0", "f0-e1"],
      primaryButtonId: "f0-b0",
      scannedAt: new Date().toISOString(),
    });
    assert.deepEqual(scanned?.lastScan?.fieldIds, ["f0-e0", "f0-e1"]);
    assert.equal(scanned?.lastScan?.primaryButtonId, "f0-b0");
    assert.equal("value" in (scanned?.lastScan ?? {}), false);
  } finally {
    rmRoot(scanRoot);
  }

  const root2 = tempProjectRoot();
  try {
    const pending = createHandoff(root2, {
      pageUrl: "https://example.com/a",
      pageTitle: "A",
      instructions: "pay",
    });
    cancelHandoff(root2, pending.id);
    assert.equal(getHandoffRecord(root2, pending.id)?.status, "cancelled");
  } finally {
    rmRoot(root2);
  }
} finally {
  rmRoot(root);
}

// --- owner activity + cloud-browser idle gate ---
const rootIdle = tempProjectRoot();
try {
  const pending = createHandoff(rootIdle, {
    pageUrl: "https://example.com/checkout",
    pageTitle: "Checkout",
    instructions: "pay",
    ttlMs: 60_000,
  });
  const maxExp = Date.parse(pending.createdAt) + handoffMaxTtlMs();
  for (let i = 0; i < 20; i += 1) {
    extendHandoffExpiry(rootIdle, pending.id);
  }
  const capped = getHandoffRecord(rootIdle, pending.id);
  assert.ok(capped);
  assert.ok(Date.parse(capped.expiresAt) <= maxExp + 1000);

  const staleMs = handoffOwnerActivityMs() + 5_000;
  const staleAt = new Date(Date.now() - staleMs).toISOString();
  fs.writeFileSync(
    path.join(rootIdle, ".joshu", "browser-handoff", `${pending.id}.json`),
    `${JSON.stringify({ ...capped, lastOwnerActivityAt: staleAt }, null, 2)}\n`,
    { mode: 0o600 },
  );
  assert.equal(getPendingHandoff(rootIdle)?.id, pending.id, "agent lock still sees pending");
  assert.equal(pendingHandoffBlocksCloudBrowser(rootIdle), false, "stale owner activity releases cloud idle");

  touchHandoffOwnerActivity(rootIdle, pending.id);
  assert.equal(pendingHandoffBlocksCloudBrowser(rootIdle), true);
} finally {
  rmRoot(rootIdle);
}

// --- unopened handoff holds the cloud browser until the link expires ---
const rootUnopened = tempProjectRoot();
try {
  const unopened = createHandoff(rootUnopened, {
    pageUrl: "https://www.aa.com/booking/passengers",
    pageTitle: "Passengers",
    instructions: "pay",
  });
  assert.equal(unopened.ownerOpenedAt, undefined);
  assert.match(handoffStatusMessage(unopened), /has not opened the browser handoff link yet/);
  // 20 minutes later, the owner still has not opened the link (old rule: released after 10).
  const recordFile = path.join(rootUnopened, ".joshu", "browser-handoff", `${unopened.id}.json`);
  const twentyMinAgo = new Date(Date.now() - 20 * 60_000).toISOString();
  const aged = {
    ...unopened,
    createdAt: twentyMinAgo,
    lastOwnerActivityAt: twentyMinAgo,
    expiresAt: new Date(Date.now() + 25 * 60_000).toISOString(),
  };
  fs.writeFileSync(recordFile, `${JSON.stringify(aged, null, 2)}\n`, { mode: 0o600 });
  assert.equal(pendingHandoffBlocksCloudBrowser(rootUnopened), true, "unopened handoff holds the browser");

  // The owner opens the page: the 10 minute owner-activity rule applies from now on.
  const opened = touchHandoffOwnerActivity(rootUnopened, unopened.id);
  assert.ok(opened?.ownerOpenedAt);
  assert.equal(touchHandoffOwnerActivity(rootUnopened, unopened.id)?.ownerOpenedAt, opened.ownerOpenedAt, "first open is kept");
  assert.match(handoffStatusMessage(opened), /opened the browser handoff page and has not finished/);
  fs.writeFileSync(
    recordFile,
    `${JSON.stringify({ ...opened, lastOwnerActivityAt: twentyMinAgo }, null, 2)}\n`,
    { mode: 0o600 },
  );
  assert.equal(pendingHandoffBlocksCloudBrowser(rootUnopened), false, "opened, then idle: released");

  // Idle stop while pending: the stamp and the message tell the companion why the page is gone.
  const [stamped] = markHandoffsBrowserStopped(rootUnopened, "idle");
  assert.equal(stamped?.id, unopened.id);
  assert.equal(stamped.browserStopReason, "idle");
  assert.equal(markHandoffsBrowserStopped(rootUnopened, "idle").length, 0, "stamped once");
  const pendingMsg = handoffStatusMessage(stamped);
  assert.match(pendingMsg, /Joshu stopped the shared browser at .* because nothing used it/);
  assert.match(pendingMsg, /The website did not cause this/);
  assert.match(pendingMsg, /Cancel this browser handoff/);
} finally {
  rmRoot(rootUnopened);
}

// --- expired handoff: never opened, then the idle stop ---
const rootExpired = tempProjectRoot();
try {
  const handoff = createHandoff(rootExpired, {
    pageUrl: "https://www.aa.com/booking/payment",
    pageTitle: "Payment",
    instructions: "pay",
  });
  const recordFile = path.join(rootExpired, ".joshu", "browser-handoff", `${handoff.id}.json`);
  const expiredAt = new Date(Date.now() - 5 * 60_000).toISOString();
  fs.writeFileSync(
    recordFile,
    `${JSON.stringify({ ...handoff, expiresAt: expiredAt }, null, 2)}\n`,
    { mode: 0o600 },
  );
  assert.equal(pendingHandoffBlocksCloudBrowser(rootExpired), false, "expired link releases the browser");
  const expired = getHandoffRecord(rootExpired, handoff.id);
  assert.equal(expired?.status, "expired");
  assert.match(handoffStatusMessage(expired), /may be gone/);

  const [stamped] = markHandoffsBrowserStopped(rootExpired, "idle");
  assert.equal(stamped?.status, "expired");
  const msg = handoffStatusMessage(stamped);
  assert.match(msg, /link expired at .* before the owner finished/);
  assert.match(msg, /staged page \(for example a cart or a half-filled form\) is gone/);
  assert.match(msg, /The website did not cause this/);
  assert.match(msg, /offer to stage the page again/);

  // A handoff that ended more than an hour before the stop is not stamped.
  const old = createHandoff(rootExpired, { pageUrl: "https://x.test/", pageTitle: "", instructions: "x" });
  fs.writeFileSync(
    path.join(rootExpired, ".joshu", "browser-handoff", `${old.id}.json`),
    `${JSON.stringify({ ...old, status: "cancelled", cancelledAt: new Date(Date.now() - 2 * 3600_000).toISOString() }, null, 2)}\n`,
    { mode: 0o600 },
  );
  assert.equal(markHandoffsBrowserStopped(rootExpired, "shutdown").length, 0);
  assert.match(
    handoffStatusMessage({ ...stamped, browserStopReason: "shutdown" }),
    /because the Joshu service restarted/,
  );
  // The owner restarted the shared browser in jWeb.
  assert.match(
    handoffStatusMessage({ ...stamped, browserStopReason: "owner" }),
    /because the owner restarted it in jWeb/,
  );
  assert.doesNotMatch(handoffStatusMessage({ ...stamped, browserStopReason: "owner" }), /left it idle/);
} finally {
  rmRoot(rootExpired);
}

// --- owner confirm (SMS / chat "done") ---
assert.equal(looksLikeOwnerHandoffComplete("Yeah I'm done with rapidapi"), true);
assert.equal(looksLikeOwnerHandoffComplete("done with the login"), true);
assert.equal(looksLikeOwnerHandoffComplete("Can you check Amazon?"), false);
assert.equal(smsSessionKeysCompatible("sms:+13106004336:1", "sms:+13106004336:2"), true);
assert.equal(smsSessionKeysCompatible("sms:+13106004336:1", "jchat:foo"), false);

const rootConfirm = tempProjectRoot();
try {
  const pending = createHandoff(rootConfirm, {
    pageUrl: "https://rapidapi.com/",
    pageTitle: "API Hub",
    instructions: "sign in",
    hermesSessionKey: "sms:+13106004336:1000",
  });
  assert.equal(isBrowserHandoffLocked(rootConfirm).locked, true);
  assert.equal(
    tryCompletePendingHandoffForOwnerSession(rootConfirm, "sms:+13106004336:2000")?.id,
    pending.id,
  );
  assert.equal(getHandoffRecord(rootConfirm, pending.id)?.status, "completed");
  assert.equal(isBrowserHandoffLocked(rootConfirm).locked, false);
} finally {
  rmRoot(rootConfirm);
}

const rootAmazon = tempProjectRoot();
try {
  const pending = createHandoff(rootAmazon, {
    pageUrl: "https://www.amazon.com/ap/signin",
    pageTitle: "Sign in",
    instructions: "log in",
    hermesSessionKey: "sms:+13106004336:1000",
  });
  assert.equal(
    tryCompletePendingHandoffForOwnerSession(rootAmazon, "sms:+13106004336:2000")?.id,
    pending.id,
  );
  assert.equal(
    tryCompletePendingHandoffFromOwnerConfirm(rootAmazon, {
      body: "Can you check Amazon?",
      hermesSessionKey: "sms:+13106004336:3000",
    }),
    null,
  );
} finally {
  rmRoot(rootAmazon);
}

// --- Browser guards of plugin joshu-runtime-guard (change hermes-v0234-upgrade) ---
const browserGuard = fs.readFileSync(
  path.join(process.cwd(), ".hermes/plugins/joshu-runtime-guard/browser_guard.py"),
  "utf8",
);
assert.match(browserGuard, /browser_restarted/);
assert.match(browserGuard, /\/api\/browser\/ensure/);
assert.match(browserGuard, /\/api\/browser-handoff\/lock/);
assert.match(browserGuard, /"browser_exec"/);
assert.doesNotMatch(browserGuard, /camofox/i);

const routesSrc = fs.readFileSync(path.join(process.cwd(), "src/browserHandoff/routes.ts"), "utf8");
assert.match(routesSrc, /\/page-key/);
assert.match(routesSrc, /readFormSignature/);

const scanSrc = fs.readFileSync(path.join(process.cwd(), "src/browserHandoff/formScan.ts"), "utf8");
assert.doesNotMatch(scanSrc, /fillForm|fill-form|camofoxSession/);
assert.match(scanSrc, /catalogForScanPrompt/);

const secretCatalog = {
  fields: [
    {
      id: "f0-e0",
      tag: "INPUT",
      type: "email",
      name: "email",
      elementId: "ap_email",
      autocomplete: "email",
      placeholder: "Email",
      label: "Email",
      value: "owner@example.com",
    },
    {
      id: "f0-e1",
      tag: "INPUT",
      type: "password",
      name: "password",
      elementId: "ap_password",
      autocomplete: "current-password",
      placeholder: "Password",
      label: "Password",
      value: "secret123",
    },
  ],
  buttons: [
    { id: "f0-b0", text: "Continue", type: "submit", ariaLabel: "" },
    { id: "f0-b1", text: "Cancel", type: "button", ariaLabel: "" },
  ],
};
const sanitized = sanitizeCatalog(secretCatalog);
assert.equal(sanitized.fields[0].value, undefined);
assert.equal(sanitized.fields[1].value, undefined);
const promptJson = catalogForScanPrompt(secretCatalog);
assert.equal("value" in promptJson.fields[0], false);
assert.equal("value" in promptJson.fields[1], false);
const prompt = buildHandoffScanPrompt(secretCatalog);
assert.doesNotMatch(prompt.user, /secret123/);
assert.doesNotMatch(prompt.user, /owner@example.com/);
assert.match(prompt.user, /f0-e0/);
assert.match(prompt.system, /Never ask for or echo field values/);

const overlay = heuristicOverlayScan(secretCatalog);
assert.equal(overlay.fields[0].inputType, "email");
assert.equal(overlay.fields[1].inputType, "password");
assert.equal(overlay.primaryButtonId, "f0-b0");
assert.equal(overlay.fields[0].prefill, "owner@example.com");
assert.equal(overlay.fields[1].prefill, undefined);

// --- box login return path (open-redirect lock) ---
const handoffPath =
  "/joshu/handoff/b68eb2db-cae8-4d13-aa57-9d47bc31a79f?t=abc&exp=1";
assert.equal(sanitizeHandoffReturnPath(handoffPath), handoffPath);
assert.equal(sanitizeHandoffReturnPath("https://evil.example/joshu/handoff/x"), "");
assert.equal(sanitizeHandoffReturnPath("//evil.example"), "");
assert.equal(sanitizeHandoffReturnPath("/login.html"), "");
assert.equal(sanitizeHandoffReturnPath("/joshu/api/status"), "");
assert.match(boxLoginRedirectLocation(handoffPath), /^\/login\.html\?redirect=/);
assert.match(boxLoginRedirectLocation(handoffPath), /handoff/);

const loginHtml = fs.readFileSync(
  path.join(process.cwd(), "arozos/web-overlays-vanilla/login.html"),
  "utf8",
);
assert.match(loginHtml, /safeHandoffReturnPath/);
assert.match(loginHtml, /handoffReturn/);

const shellJs = fs.readFileSync(path.join(process.cwd(), "public/handoff.js"), "utf8");
assert.match(shellJs, /More Options/);
assert.match(shellJs, /overlayHasOwnerEdits/);
assert.match(shellJs, /joshu-mark\.svg/);
assert.doesNotMatch(shellJs, /Finish in browser/);

const routesSrcNow = fs.readFileSync(path.join(process.cwd(), "src/browserHandoff/routes.ts"), "utf8");
assert.match(routesSrcNow, /\/api\/browser-handoff\/:id\/login/);
assert.match(routesSrcNow, /sendHandoffLoginPage/);
assert.match(routesSrcNow, /verifyArozosPassword/);

const loginJs = fs.readFileSync(path.join(process.cwd(), "public/handoff-login.js"), "utf8");
assert.match(loginJs, /invalid_credentials/);

assert.equal(isOauthPopupUrl("https://accounts.google.com/gsi/transform"), true);
assert.equal(isOauthPopupUrl("https://rapidapi.com/auth/login"), false);

// --- SMS continuation: the handoff brief and the request go in a system message (issue #71) ---
{
  const root = tempProjectRoot();
  const goalsDir = path.join(root, "goals");
  fs.mkdirSync(goalsDir, { recursive: true });
  fs.writeFileSync(
    path.join(goalsDir, "state.json"),
    JSON.stringify({
      version: 1,
      goals: [{ id: "6f993e82", objective: "check X for new direct messages", kanbanTaskId: "t_5273f623" }],
    }),
  );
  const previousDir = process.env.JOSHU_REALTIME_GOALS_STATE_DIR;
  process.env.JOSHU_REALTIME_GOALS_STATE_DIR = goalsDir;
  try {
    const brief = "X is asking for your 4-digit DM passcode. Type your 4-digit passcode in the boxes, then tap I'm done.";
    const record = {
      id: "f24cd860-0000-4000-8000-000000000001",
      status: "completed",
      pageUrl: "https://x.com/i/chat/pin/recovery",
      pageTitle: "X passcode",
      instructions: brief,
      kanbanTaskId: "t_5273f623",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const calls = [];
    const bridge = async (payload) => {
      calls.push(payload);
      return { success: true, task: { title: "Check X for new direct messages", body: "Owner texted: check X for new DMs." } };
    };
    const context = await loadHandoffTaskContext(root, record, bridge);
    assert.equal(context.objective, "check X for new direct messages");
    assert.equal(context.taskTitle, "Check X for new direct messages");
    assert.deepEqual(calls[0], { action: "show", board: "realtime-goals", task_id: "t_5273f623" });

    const messages = buildSmsHandoffContinuationMessages(record, context);
    const system = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n");
    const user = messages.filter((m) => m.role === "user").map((m) => m.content).join("\n");
    assert.match(system, /check X for new direct messages/);
    assert.match(system, /Kanban task t_5273f623: Check X for new direct messages/);
    assert.ok(system.includes(brief), "handoff brief is in the system message");
    assert.match(system, /you wrote it for the owner/);
    assert.ok(!user.includes(brief), "handoff brief is not in a user message");
    assert.doesNotMatch(user, /passcode/);

    // A bridge error leaves the Kanban task out; the objective stays.
    const failing = await loadHandoffTaskContext(root, record, async () => {
      throw new Error("bridge down");
    });
    assert.deepEqual(failing, { objective: "check X for new direct messages" });

    // No Kanban task id: no lookups, and the brief still goes in the system message.
    const bare = { ...record, kanbanTaskId: undefined };
    assert.deepEqual(await loadHandoffTaskContext(root, bare, bridge), {});
    assert.equal(calls.length, 1, "no bridge call without a Kanban task id");
    const bareMessages = buildSmsHandoffContinuationMessages(bare, {});
    assert.ok(bareMessages[0].content.includes(brief));
    assert.doesNotMatch(bareMessages[0].content, /request:|Kanban task/);
  } finally {
    if (previousDir === undefined) delete process.env.JOSHU_REALTIME_GOALS_STATE_DIR;
    else process.env.JOSHU_REALTIME_GOALS_STATE_DIR = previousDir;
    rmRoot(root);
  }
}

// --- A browser handoff shows and locks one browser (change worker-browsers) ---
{
  const { HandoffBrowserSessions } = await import("../src/browserHandoff/handoffBrowserSession.ts");
  const { getPendingHandoffForBrowser, listPendingHandoffs, handoffBrowser } = await import("../src/browserHandoff/store.ts");
  const { browserOfHandoffViewer } = await import("../src/browserHandoff/routes.ts");
  const root = tempProjectRoot();
  try {
    /** A fake browser session object: it records the fields that a form fill puts into its browser. */
    const fakeSession = (cdpUrl) => ({
      cdpUrl,
      filled: [],
      open: true,
      useCdpUrl(next) {
        this.cdpUrl = next;
      },
      disconnect() {
        this.open = false;
      },
      fillForm(fields) {
        this.filled.push(fields);
      },
    });
    const shared = fakeSession("shared");
    const running = new Map([["k-t_7", "wss://k-t_7.cdp.test"], ["k-t_8", "wss://k-t_8.cdp.test"]]);
    const opened = [];
    const sessions = new HandoffBrowserSessions({
      shared,
      workerCdpUrl: (browser) => running.get(browser) ?? "",
      open: (cdpUrl, browser) => {
        const session = fakeSession(cdpUrl);
        opened.push(browser);
        return session;
      },
    });

    // A worker whose browser does not run cannot ask for a handoff of another browser.
    assert.equal(sessions.openFor("k-none"), null);
    assert.equal(sessions.openFor(""), shared, "a conversation with the owner hands off the shared browser");

    // Scenario "Owner opens the handoff link": the handoff records the browser of the worker,
    // and the handoff page asks the live view of that browser.
    const workerSession = sessions.openFor("k-t_7");
    const first = createHandoff(root, { pageUrl: "https://air.example/login", pageTitle: "Sign in", instructions: "Sign in.", browser: "k-t_7" });
    sessions.bind(first, workerSession);
    assert.equal(handoffBrowser(first), "k-t_7");
    assert.equal(browserOfHandoffViewer({ query: { handoffId: first.id } }, root), "k-t_7");
    assert.equal(browserOfHandoffViewer({ query: { handoffId: "none" } }, root), "");
    assert.equal(browserOfHandoffViewer({ query: {} }, root), "", "jWeb with no handoff id shows the shared browser");

    // Scenario "Owner fills the form of a worker": the values go into the page of the worker
    // browser, and the page of the shared browser does not change.
    sessions.sessionFor(first).fillForm({ email: "a@example.com" });
    assert.deepEqual(workerSession.filled, [{ email: "a@example.com" }]);
    assert.deepEqual(shared.filled, []);
    assert.equal(sessions.sessionFor(first), workerSession, "one session object for the whole handoff");

    // Scenario "Two browser handoffs wait": each handoff has its own browser.
    const secondSession = sessions.openFor("k-t_8");
    const second = createHandoff(root, { pageUrl: "https://shop.example/cart", pageTitle: "Cart", instructions: "Pay.", browser: "k-t_8" });
    sessions.bind(second, secondSession);
    const ofOwner = createHandoff(root, { pageUrl: "https://bank.example/", pageTitle: "Bank", instructions: "Sign in." });
    assert.equal(sessions.sessionFor(ofOwner), shared);
    assert.equal(sessions.sessionFor(second).cdpUrl, "wss://k-t_8.cdp.test");
    assert.equal(sessions.sessionFor(first).cdpUrl, "wss://k-t_7.cdp.test");
    assert.equal(listPendingHandoffs(root).length, 3);
    assert.equal(sessions.size, 2);

    // Scenario "One worker waits for a sign-in, another worker keeps working": the lock is for
    // the browser of the caller.
    assert.equal(isBrowserHandoffLocked(root, "k-t_7").locked, true);
    assert.equal(isBrowserHandoffLocked(root, "k-t_9").locked, false);
    assert.equal(getPendingHandoffForBrowser(root, "k-t_9"), null);

    // The server restarted during a handoff: the session object opens again on the same browser.
    const afterRestart = new HandoffBrowserSessions({
      shared,
      workerCdpUrl: (browser) => running.get(browser) ?? "",
      open: (cdpUrl) => fakeSession(cdpUrl),
    });
    assert.equal(afterRestart.sessionFor(first).cdpUrl, "wss://k-t_7.cdp.test");
    // A new browser is behind the name: the session object moves to it.
    running.set("k-t_8", "wss://k-t_8-2.cdp.test");
    assert.equal(sessions.sessionFor(second), secondSession);
    assert.equal(secondSession.cdpUrl, "wss://k-t_8-2.cdp.test");

    // The handoff ends: its session object closes. The shared session object stays open.
    completeHandoff(root, first.id);
    sessions.prune((id) => listPendingHandoffs(root).some((record) => record.id === id));
    assert.equal(workerSession.open, false);
    assert.equal(secondSession.open, true);
    sessions.release(ofOwner.id);
    assert.equal(shared.open, true);
    // The worker browser stopped while its handoff waits: the handoff page gets no session object.
    running.delete("k-t_8");
    assert.equal(sessions.sessionFor(second), null);
    assert.equal(secondSession.open, false);
    // A session object that no handoff uses is closed, and the shared one is not.
    const unused = fakeSession("x");
    sessions.discard(unused);
    sessions.discard(shared);
    assert.equal(unused.open, false);
    assert.equal(shared.open, true);

    // The stop of a worker browser is on the status of its handoff, in the words of the worker.
    const [stoppedWorker] = markHandoffsBrowserStopped(root, "idle", Date.now(), "k-t_8");
    assert.equal(stoppedWorker.id, second.id);
    assert.match(handoffStatusMessage(stoppedWorker), /the browser of this task/);
    assert.equal(markHandoffsBrowserStopped(root, "idle", Date.now(), "k-t_8").length, 0, "one stamp for each handoff");
  } finally {
    rmRoot(root);
  }
  // The routes use the session object of the handoff, and the request route finds the browser
  // from values that the model cannot set.
  const routes = fs.readFileSync(new URL("../src/browserHandoff/routes.ts", import.meta.url), "utf8");
  assert.match(routes, /kanbanTaskId: readString\(body\.callerKanbanTaskId\)/);
  assert.match(routes, /hermesTaskId: readString\(body\.hermesTaskId\)/);
  assert.match(routes, /isBrowserHandoffLocked\(projectRoot, readString\(req\.query\.browser\)\)/);
  assert.doesNotMatch(routes, /camofoxSession\.(?!js")/, "no route acts on the shared session object directly");
}

// Plugin joshu-browser-handoff sends the task ids of the caller, so Joshu finds its browser.
{
  const src = fs.readFileSync(path.join(process.cwd(), ".hermes/plugins/joshu-browser-handoff/tools.py"), "utf8");
  assert.match(src, /body\["callerKanbanTaskId"\] = caller_kanban_task/);
  assert.match(src, /hermes_task_id = str\(kwargs\.get\("task_id"\) or ""\)\.strip\(\)/);
}

// Plugin joshu-browser-handoff sends the worker's Kanban task id when the model gives none.
const handoffPluginSrc = fs.readFileSync(
  path.join(process.cwd(), ".hermes/plugins/joshu-browser-handoff/tools.py"),
  "utf8",
);
assert.match(handoffPluginSrc, /args\.get\("kanban_task_id"\) or os\.environ\.get\("HERMES_KANBAN_TASK"\)/);

// Skill joshu-browser-handoff forbids asking the owner to send a secret (issue #72).
const handoffSkill = fs.readFileSync(
  path.join(process.cwd(), "integrations/hermes/skills/browser/joshu-browser-handoff/SKILL.md"),
  "utf8",
);
assert.match(handoffSkill, /### Never ask the owner to send a secret/);
assert.match(handoffSkill, /password, passcode, PIN, recovery code, or one-time code/);
// Skill joshu-browser-handoff tells the companion to use a saved login before a handoff (change
// saved-logins, design decision 5): list, fill, send the form, tell the owner, and when to hand off.
{
  const savedLogins = handoffSkill.slice(handoffSkill.indexOf("## Saved logins"), handoffSkill.indexOf("## When to use"));
  assert.ok(savedLogins.length > 0, "the skill has section Saved logins before When to use");
  assert.match(savedLogins, /search for `browser_vault` when the tool is not in your tool list/);
  assert.match(savedLogins, /`action: "list"`/);
  assert.match(savedLogins, /`action: "fill"`/);
  assert.match(savedLogins, /tell the owner that you signed in with the saved login/);
  assert.match(savedLogins, /The list has no login for the address of the sign-in page/);
  assert.match(savedLogins, /The website refuses the saved login/);
  assert.match(savedLogins, /two-factor code, a passkey, a check that the visitor is a person, a payment, or a final confirmation/);
  assert.match(savedLogins, /Only the owner saves, replaces, or removes a login/);
  assert.match(savedLogins, /if the owner saves the login on that page, you can sign in yourself next time/);
}

// Pinch to zoom on a phone (change handoff-pinch-zoom): the viewport sets no largest scale, and
// the live view area lets two fingers zoom the page while one finger goes to the remote page.
assert.ok(!/maximum-scale|user-scalable\s*=\s*(no|0)/.test(HANDOFF_VIEWPORT), "the handoff viewport does not block zoom");
{
  const routes = fs.readFileSync(new URL("../src/browserHandoff/routes.ts", import.meta.url), "utf8");
  assert.equal((routes.match(/<meta name="viewport"/g) ?? []).length, 2);
  assert.equal((routes.match(/<meta name="viewport" content="\$\{HANDOFF_VIEWPORT\}" \/>/g) ?? []).length, 2, "both handoff pages use the shared viewport");
  const css = fs.readFileSync(new URL("../public/handoff-shell.css", import.meta.url), "utf8");
  const screen = css.slice(css.indexOf("#vnc-screen {"), css.indexOf("}", css.indexOf("#vnc-screen {")));
  assert.match(screen, /touch-action:\s*pinch-zoom/);
  assert.doesNotMatch(css, /touch-action:\s*none/);
}

// ---------------------------------------------------------------------------------------------
// The save offer of the browser handoff page (change saved-logins, spec saved-logins, requirement
// "The browser handoff page offers to save a login").
// ---------------------------------------------------------------------------------------------
const { createSaveOfferStore, SAVE_OFFER_TTL_MS } = await import("../src/browserHandoff/saveOffer.ts");
const { registerBrowserHandoffRoutes } = await import("../src/browserHandoff/routes.ts");
const { createSaveOffer } = await import("../public/handoff-save-offer.js");
const { default: express } = await import("express");

const SITE_PASSWORD = "Site-pw-4h8z!one";
const SITE_PASSWORD_2 = "Site-pw-6c1v!two";
const field = (id, type, autocomplete = "", extra = {}) => ({
  id,
  tag: "input",
  type,
  name: "",
  elementId: "",
  autocomplete,
  placeholder: "",
  label: "",
  ...extra,
});
const signInForm = [field("f0-e0", "email", "username", { label: "Email" }), field("f0-e1", "password", "current-password", { label: "Password" })];
const cardForm = [
  field("f0-e0", "text", "cc-name", { label: "Name on card" }),
  field("f0-e1", "text", "cc-number", { label: "Card number" }),
  field("f0-e2", "text", "cc-exp", { label: "Expiry" }),
  field("f0-e3", "password", "cc-csc", { label: "CVV" }),
];
const SIGN_IN_URL = "https://www.harborsupply.example/account/sign-in?next=%2Forders";

{
  let clock = 10_000;
  const timers = [];
  const offers = createSaveOfferStore({ now: () => clock, setTimer: (fn, ms) => timers.push({ fn, at: clock + ms }) });
  assert.equal(SAVE_OFFER_TTL_MS, 10 * 60 * 1000);

  // A username and a sign-in password in one fill: the server keeps the login for the question.
  offers.rememberScan("h1", signInForm);
  assert.deepEqual(
    offers.offerFromFill("h1", [{ id: "f0-e0", value: "sam@example.com" }, { id: "f0-e1", value: SITE_PASSWORD }], SIGN_IN_URL),
    { origin: "https://www.harborsupply.example", username: "sam@example.com" },
  );
  assert.equal(offers.has("h1"), true);
  assert.deepEqual(offers.take("h1"), { origin: "https://www.harborsupply.example", username: "sam@example.com", password: SITE_PASSWORD });
  assert.equal(offers.take("h1"), null, "the kept login is given one time");

  // The values are gone after 10 minutes, with a question that nobody answered.
  offers.offerFromFill("h1", [{ id: "f0-e0", value: "sam@example.com" }, { id: "f0-e1", value: SITE_PASSWORD }], SIGN_IN_URL);
  clock += SAVE_OFFER_TTL_MS;
  assert.equal(offers.has("h1"), false);
  assert.equal(offers.take("h1"), null);
  offers.offerFromFill("h1", [{ id: "f0-e0", value: "sam@example.com" }, { id: "f0-e1", value: SITE_PASSWORD }], SIGN_IN_URL);
  clock += SAVE_OFFER_TTL_MS - 1;
  assert.equal(offers.has("h1"), true);
  for (const timer of timers) if (timer.at <= clock + 1) timer.fn();
  assert.equal(offers.has("h1"), false, "the timer drops the values when nothing asks");

  // The values are gone after **Not now**, and the page does not ask again in this handoff.
  offers.offerFromFill("h1", [{ id: "f0-e0", value: "sam@example.com" }, { id: "f0-e1", value: SITE_PASSWORD }], SIGN_IN_URL);
  offers.decline("h1");
  assert.equal(offers.has("h1"), false);
  assert.equal(offers.offerFromFill("h1", [{ id: "f0-e0", value: "sam@example.com" }, { id: "f0-e1", value: SITE_PASSWORD }], SIGN_IN_URL), null);

  // The values are gone after the end of the browser handoff.
  offers.rememberScan("h2", signInForm);
  offers.offerFromFill("h2", [{ id: "f0-e0", value: "sam@example.com" }, { id: "f0-e1", value: SITE_PASSWORD }], SIGN_IN_URL);
  offers.prune((handoffId) => handoffId !== "h2");
  assert.equal(offers.has("h2"), false);
  offers.rememberScan("h2", signInForm);
  offers.offerFromFill("h2", [{ id: "f0-e0", value: "sam@example.com" }, { id: "f0-e1", value: SITE_PASSWORD }], SIGN_IN_URL);
  offers.drop("h2");
  assert.equal(offers.has("h2"), false);

  // No offer for a payment card, a one-time code, or a form that sets a new password.
  offers.rememberScan("h3", cardForm);
  assert.equal(
    offers.offerFromFill("h3", cardForm.map((row, index) => ({ id: row.id, value: `card-value-${index}` })), "https://pay.example.com/checkout"),
    null,
  );
  offers.rememberScan("h3", [...signInForm, field("f0-e2", "text", "one-time-code")]);
  assert.equal(
    offers.offerFromFill("h3", [{ id: "f0-e0", value: "sam" }, { id: "f0-e1", value: SITE_PASSWORD }, { id: "f0-e2", value: "123456" }], SIGN_IN_URL),
    null,
  );
  offers.rememberScan("h3", [field("f0-e0", "email", "email"), field("f0-e1", "password", "new-password"), field("f0-e2", "password", "new-password")]);
  assert.equal(
    offers.offerFromFill("h3", [{ id: "f0-e0", value: "sam@example.com" }, { id: "f0-e1", value: SITE_PASSWORD }, { id: "f0-e2", value: SITE_PASSWORD }], SIGN_IN_URL),
    null,
  );
  offers.rememberScan("h3", [field("f0-e0", "password", ""), field("f0-e1", "password", "")]);
  assert.equal(offers.offerFromFill("h3", [{ id: "f0-e0", value: "old" }, { id: "f0-e1", value: "new" }], SIGN_IN_URL), null, "two password fields are not a sign-in");
  assert.equal(offers.has("h3"), false);

  // The page already holds the username, and the owner types the password only.
  offers.rememberScan("h4", [field("f0-e0", "text", "", { value: "sam-prefilled" }), field("f0-e1", "password", "")]);
  assert.deepEqual(offers.offerFromFill("h4", [{ id: "f0-e1", value: SITE_PASSWORD }], SIGN_IN_URL), {
    origin: "https://www.harborsupply.example",
    username: "sam-prefilled",
  });
  // A password with no username is not a login.
  offers.rememberScan("h5", [field("f0-e0", "password", "current-password")]);
  assert.equal(offers.offerFromFill("h5", [{ id: "f0-e0", value: SITE_PASSWORD }], SIGN_IN_URL), null);

  // A website that asks for the username on one page and for the password on the next page.
  offers.rememberScan("h6", [field("f0-e0", "email", "username")]);
  assert.equal(offers.offerFromFill("h6", [{ id: "f0-e0", value: "sam@example.com" }], "https://accounts.example.com/step1"), null);
  offers.rememberScan("h6", [field("f0-e0", "password", "current-password")]);
  assert.deepEqual(offers.offerFromFill("h6", [{ id: "f0-e0", value: SITE_PASSWORD }], "https://accounts.example.com/step2"), {
    origin: "https://accounts.example.com",
    username: "sam@example.com",
  });
  offers.rememberScan("h7", [field("f0-e0", "email", "username")]);
  offers.offerFromFill("h7", [{ id: "f0-e0", value: "sam@example.com" }], "https://accounts.example.com/step1");
  offers.rememberScan("h7", [field("f0-e0", "password", "current-password")]);
  assert.equal(offers.offerFromFill("h7", [{ id: "f0-e0", value: SITE_PASSWORD }], "https://other.example.net/step2"), null, "the username of another website is not used");
  // A page that is not a website, and a handoff with no scan.
  offers.rememberScan("h8", signInForm);
  assert.equal(offers.offerFromFill("h8", [{ id: "f0-e0", value: "sam" }, { id: "f0-e1", value: SITE_PASSWORD }], "about:blank"), null);
  assert.equal(offers.offerFromFill("no-scan", [{ id: "f0-e0", value: "sam" }, { id: "f0-e1", value: SITE_PASSWORD }], SIGN_IN_URL), null);
}

/** One browser handoff with its routes, a browser session that fills nothing, and a vault in memory. */
async function withHandoffServer(opts, run) {
  const root = tempProjectRoot();
  const vault = [];
  const session = {
    url: opts.pageUrl ?? SIGN_IN_URL,
    listTabs: async () => [],
    currentTab: async () => ({ id: "tab-1" }),
    listFormFields: async () => ({ fields: opts.fields ?? signInForm, buttons: [{ id: "f0-b0", text: "Sign in", type: "submit", ariaLabel: "" }] }),
    readFormSignature: async () => ({ url: session.url, title: "Sign in", key: "k1" }),
    fillForm: async ({ fields, buttonId }) => {
      // The button of the fill opens the next page.
      session.url = "https://www.harborsupply.example/orders";
      return { ok: true, filled: fields.length, missing: [], clicked: buttonId ?? null };
    },
  };
  const handoffSessions = { prune() {}, sessionFor: () => session, release() {}, openFor: () => session, bind() {}, discard() {} };
  const offers = opts.offers ?? createSaveOfferStore();
  const savedLogins = {
    offers,
    list: opts.list ?? (async () => vault.map(({ id, website, username }) => ({ id, website, username }))),
    save: async (logins) =>
      logins.map((login) => {
        const at = vault.findIndex((item) => item.website === login.origin && item.username === login.username);
        if (at >= 0) vault.splice(at, 1);
        const item = { id: `vault_${vault.length + 1}`, website: login.origin, username: login.username, password: login.password };
        vault.push(item);
        return { ok: true, login: { id: item.id, website: item.website, username: item.username }, replaced: at >= 0 };
      }),
    ...(opts.defaultOwnerCheck ? {} : { fromBox: () => false }),
  };
  const app = express();
  const router = express.Router();
  router.use(express.json());
  registerBrowserHandoffRoutes(router, { projectRoot: root, handoffSessions, runner: {}, savedLogins });
  app.use(router);
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const record = createHandoff(root, { pageUrl: session.url, pageTitle: "Sign in", instructions: "Sign in to Harbor Supply." });
  const exp = String(Date.parse(record.expiresAt));
  const linkToken = mintHandoffToken(record.id, Number(exp));
  const answers = [];
  const call = async (method, route, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/browser-handoff/${record.id}${route}${route.includes("?") ? "&" : "?"}t=${encodeURIComponent(linkToken)}&exp=${exp}`, {
      method,
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    answers.push(text);
    return { status: response.status, json: JSON.parse(text || "{}") };
  };
  const signIn = async (password, username = "sam@example.com") => {
    await call("GET", "/form-fields?fast=1");
    const ids = (opts.fields ?? signInForm).map((row) => row.id);
    return call("POST", "/fill-form", {
      fields: opts.fields ? ids.map((id, index) => ({ id, value: `card-value-${index}` })) : [{ id: ids[0], value: username }, { id: ids[1], value: password }],
      clickPrimary: true,
    });
  };
  try {
    await run({ call, signIn, vault, offers, id: record.id, root, answers });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmRoot(root);
  }
}

// Scenario "Owner saves a login on the browser handoff page".
await withHandoffServer({}, async ({ call, signIn, vault, offers, id, answers }) => {
  const fill = await signIn(SITE_PASSWORD);
  assert.equal(fill.status, 200);
  assert.equal(fill.json.filled, 2);
  assert.deepEqual(fill.json.saveOffer, { website: "www.harborsupply.example", username: "sam@example.com", replaces: false });
  assert.equal(vault.length, 0, "the fill alone saves nothing");
  const saved = await call("POST", "/save-login", {});
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.json, { ok: true, website: "www.harborsupply.example", username: "sam@example.com", replaced: false });
  // The login is for the address of the page that held the password field, not for the next page.
  assert.deepEqual(vault, [{ id: "vault_1", website: "https://www.harborsupply.example", username: "sam@example.com", password: SITE_PASSWORD }]);
  assert.equal(offers.has(id), false);
  assert.equal((await call("POST", "/save-login", {})).status, 410, "one tap saves one time");
  assert.ok(!answers.join("\n").includes(SITE_PASSWORD), "an answer of the handoff routes holds the password");
});

// Scenario "Owner does not save": **Not now**.
await withHandoffServer({}, async ({ call, signIn, vault, offers, id }) => {
  assert.ok((await signIn(SITE_PASSWORD)).json.saveOffer);
  assert.equal((await call("POST", "/save-login/decline", {})).status, 200);
  assert.equal(offers.has(id), false);
  assert.equal((await call("POST", "/save-login", {})).status, 410);
  assert.equal((await signIn(SITE_PASSWORD)).json.saveOffer, undefined, "the page does not ask again after Not now");
  assert.equal(vault.length, 0);
});

// Scenario "Owner does not save": **I'm done** without an answer.
await withHandoffServer({}, async ({ call, signIn, vault, offers, id }) => {
  assert.ok((await signIn(SITE_PASSWORD)).json.saveOffer);
  assert.equal(offers.has(id), true);
  assert.equal((await call("POST", "/complete", {})).status, 200);
  assert.equal(offers.has(id), false, "the end of the browser handoff drops the values");
  assert.equal((await call("POST", "/save-login", {})).status, 409);
  assert.equal(vault.length, 0);
});

// Scenario "Owner signs in after a password change".
await withHandoffServer({}, async ({ call, signIn, vault }) => {
  vault.push({ id: "vault_0", website: "https://www.harborsupply.example", username: "sam@example.com", password: SITE_PASSWORD });
  const fill = await signIn(SITE_PASSWORD_2);
  assert.deepEqual(fill.json.saveOffer, { website: "www.harborsupply.example", username: "sam@example.com", replaces: true });
  const saved = await call("POST", "/save-login", {});
  assert.equal(saved.json.replaced, true);
  assert.equal(vault.length, 1);
  assert.equal(vault[0].password, SITE_PASSWORD_2, "the next sign-in of the companion uses the new password");
});

// Scenario "Owner fills a payment card".
await withHandoffServer({ fields: cardForm, pageUrl: "https://pay.example.com/checkout" }, async ({ signIn, vault, offers, id }) => {
  const fill = await signIn("");
  assert.equal(fill.json.filled, 4);
  assert.equal(fill.json.saveOffer, undefined);
  assert.equal(offers.has(id), false);
  assert.equal(vault.length, 0);
});

// The values are gone after 10 minutes.
{
  let clock = 50_000;
  const offers = createSaveOfferStore({ now: () => clock, setTimer: () => undefined });
  await withHandoffServer({ offers }, async ({ call, signIn, vault }) => {
    assert.ok((await signIn(SITE_PASSWORD)).json.saveOffer);
    clock += SAVE_OFFER_TTL_MS;
    assert.equal((await call("POST", "/save-login", {})).status, 410);
    assert.equal(vault.length, 0);
  });
}

// A vault that cannot be read: the page does not offer a save that would fail, and the server keeps nothing.
await withHandoffServer(
  {
    list: async () => {
      throw new Error("vault_unavailable");
    },
  },
  async ({ signIn, offers, id }) => {
    const fill = await signIn(SITE_PASSWORD);
    assert.equal(fill.status, 200);
    assert.equal(fill.json.saveOffer, undefined);
    assert.equal(offers.has(id), false);
  },
);

// Only the owner saves a login (design decision 10): with the check of the routes themselves, a
// call from the box, on localhost, is refused, and the kept login stays for the owner.
await withHandoffServer({ defaultOwnerCheck: true }, async ({ call, signIn, vault, offers, id }) => {
  assert.ok((await signIn(SITE_PASSWORD)).json.saveOffer);
  const refused = await call("POST", "/save-login", {});
  assert.equal(refused.status, 403);
  assert.equal(refused.json.error, "owner_session_required");
  assert.equal(vault.length, 0);
  assert.equal(offers.has(id), true);
});

// The strip on the page: the question, **Save**, and **Not now**.
{
  class FakeElement extends EventTarget {
    constructor() {
      super();
      this.hidden = false;
      this.disabled = false;
      this.textContent = "";
    }
    click() {
      this.dispatchEvent(new Event("click"));
    }
  }
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const build = (save, decline) => {
    const parts = { boxEl: new FakeElement(), textEl: new FakeElement(), actionsEl: new FakeElement(), saveBtn: new FakeElement(), notNowBtn: new FakeElement() };
    return { ...parts, offer: createSaveOffer({ ...parts, save, decline }) };
  };

  let calls = [];
  let page = build(async () => (calls.push("save"), { replaced: false }), async () => calls.push("decline"));
  assert.equal(page.boxEl.hidden, true, "no question before a fill");
  page.offer.show(undefined);
  assert.equal(page.boxEl.hidden, true, "a fill with no login shows no question");
  page.offer.show({ website: "www.harborsupply.example", username: "sam@example.com", replaces: false });
  assert.equal(page.boxEl.hidden, false);
  assert.equal(page.actionsEl.hidden, false);
  assert.match(page.textEl.textContent, /^Save the login of sam@example\.com for www\.harborsupply\.example\?/);
  page.saveBtn.click();
  await settle();
  assert.deepEqual(calls, ["save"]);
  assert.match(page.textEl.textContent, /^Saved\. Your companion can now sign in to www\.harborsupply\.example by itself\.$/);
  assert.equal(page.actionsEl.hidden, true, "the buttons go after the answer");
  assert.equal(page.boxEl.hidden, false, "the result stays on the page");
  page.saveBtn.click();
  await settle();
  assert.deepEqual(calls, ["save"], "a second tap saves nothing");

  calls = [];
  page = build(async () => calls.push("save"), async () => calls.push("decline"));
  page.offer.show({ website: "www.harborsupply.example", username: "sam@example.com", replaces: true });
  assert.match(page.textEl.textContent, /is already saved\. Save replaces it/);
  page.notNowBtn.click();
  await settle();
  assert.deepEqual(calls, ["decline"]);
  assert.equal(page.boxEl.hidden, true, "Not now takes the question away");

  page = build(async () => {
    throw new Error("not_saved");
  }, async () => undefined);
  page.offer.show({ website: "www.harborsupply.example", username: "sam", replaces: false });
  page.saveBtn.click();
  await settle();
  assert.match(page.textEl.textContent, /^The login was not saved\./);

  // The strip is between the picture and the fields, so it does not cover **I'm done**.
  const pageSrc = fs.readFileSync(new URL("../public/handoff.js", import.meta.url), "utf8");
  const strip = pageSrc.indexOf('id="handoff-save"');
  assert.ok(strip > pageSrc.indexOf('id="vnc-frame"') && strip < pageSrc.indexOf('id="handoff-overlay"'));
  assert.match(pageSrc, /id="handoff-save-yes">Save<\/button>/);
  assert.match(pageSrc, /id="handoff-save-no">Not now<\/button>/);
  assert.match(pageSrc, /saveOffer\.show\(result\.saveOffer\)/);
}

console.log("browser-handoff save offer: ok");
// --- Only the owner ends a browser handoff (change handoff-owner-sign, issue #389) ---
{
  const { checkOwnerSign, OWNER_NOT_CONFIRMED_MESSAGE } = await import("../src/browserHandoff/ownerHandoffConfirm.ts");
  const record = { createdAt: "2026-12-05T20:32:20.027Z" };
  assert.deepEqual(checkOwnerSign(record, undefined), { ok: false, error: "owner_not_confirmed", message: OWNER_NOT_CONFIRMED_MESSAGE });
  assert.equal(checkOwnerSign(record, "").ok, false, "a turn that no owner message started");
  assert.equal(checkOwnerSign(record, "2026-12-05T20:32:04.000Z").ok, false, "the turn that made the handoff (issue #389)");
  assert.equal(checkOwnerSign(record, "2026-12-05T20:32:20.027Z").ok, false, "the same instant is not after");
  assert.equal(checkOwnerSign(record, "not a time").ok, false);
  assert.equal(checkOwnerSign(record, "2026-12-05T20:34:10.000Z").ok, true, "the owner wrote after the handoff");
  assert.match(OWNER_NOT_CONFIRMED_MESSAGE, /browser_handoff_cancel/);
}

// The routes: the companion cannot complete its own handoff; the owner's paths still work.
{
  const express = (await import("express")).default;
  const { registerBrowserHandoffRoutes } = await import("../src/browserHandoff/routes.ts");
  const { HandoffBrowserSessions } = await import("../src/browserHandoff/handoffBrowserSession.ts");
  const root = tempProjectRoot();
  const pins = [];
  const shared = {
    useCdpUrl() {},
    disconnect() {},
    async listTabs() { return []; },
    async currentTab() { return { tabId: "p1", url: "https://www.google.com/search?q=old", title: "Old search" }; },
    async stagedTab() { return { tabId: "p2", url: "https://www.ebay.com/signin", title: "Sign in | eBay" }; },
    async observe(tab) { return { url: tab.url, title: tab.title }; },
    async pinTab(tabId, active) { pins.push({ tabId, active }); },
  };
  const handoffSessions = new HandoffBrowserSessions({ shared, workerCdpUrl: () => "", open: () => shared });
  const app = express();
  app.use(express.json());
  const router = express.Router();
  registerBrowserHandoffRoutes(router, { projectRoot: root, handoffSessions, runner: {} });
  app.use(router);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (url, body = {}) => {
    const res = await fetch(`${base}${url}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  try {
    // The handoff pins the page that the companion staged, not the first tab.
    const made = await post("/api/browser-handoff/request", { instructions: "Sign in to eBay.", hermesSessionKey: "s1" });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    assert.equal(made.body.pageUrl, "https://www.ebay.com/signin");
    assert.equal(pins.length, 1);
    assert.equal(pins[0].tabId, "p2");
    assert.equal(pins[0].active(), true, "the pin holds while the handoff is pending");
    const id = made.body.handoffId;
    const createdMs = Date.parse(getHandoffRecord(root, id).createdAt);

    // Scenario "The companion marks its own handoff done": refused, and the handoff stays pending.
    const self = await post(`/api/browser-handoff/${id}/complete-confirmed`, {});
    assert.equal(self.status, 409);
    assert.equal(self.body.error, "owner_not_confirmed");
    const sameTurn = await post(`/api/browser-handoff/${id}/complete-confirmed`, {
      ownerTurnAt: new Date(createdMs - 16_000).toISOString(),
    });
    assert.equal(sameTurn.body.error, "owner_not_confirmed", "the turn that made the handoff");
    const noId = await post("/api/browser-handoff/complete-pending-confirmed", { hermesSessionKey: "s1" });
    assert.equal(noId.body.error, "owner_not_confirmed", "the call without a handoff id needs the sign too");
    const phrase = await post("/api/browser-handoff/complete-pending-confirmed", { hermesSessionKey: "s1", owner_message: "I'm done" });
    assert.equal(phrase.body.error, "owner_not_confirmed", "a quoted owner text is no sign");
    assert.equal(getHandoffRecord(root, id).status, "pending");

    // Scenario "The owner writes that they are done": the completion goes through.
    const owner = await post(`/api/browser-handoff/${id}/complete-confirmed`, {
      ownerTurnAt: new Date(createdMs + 60_000).toISOString(),
    });
    assert.equal(owner.status, 200, JSON.stringify(owner.body));
    assert.equal(getHandoffRecord(root, id).status, "completed");
    assert.equal(pins[0].active(), false, "the pin ends with the handoff");

    // The same through the call without a handoff id.
    const second = await post("/api/browser-handoff/request", { instructions: "Pay.", hermesSessionKey: "s1" });
    const secondCreated = Date.parse(getHandoffRecord(root, second.body.handoffId).createdAt);
    const secondDone = await post("/api/browser-handoff/complete-pending-confirmed", {
      hermesSessionKey: "s1",
      ownerTurnAt: new Date(secondCreated + 1_000).toISOString(),
    });
    assert.equal(secondDone.status, 200, JSON.stringify(secondDone.body));
    assert.equal(getHandoffRecord(root, second.body.handoffId).status, "completed");

    // Scenario "The handoff shows the wrong page": the companion cancels it.
    const third = await post("/api/browser-handoff/request", { instructions: "Sign in.", hermesSessionKey: "s1" });
    const cancelled = await post(`/api/browser-handoff/${third.body.handoffId}/cancel`);
    assert.equal(cancelled.status, 200);
    assert.equal(getHandoffRecord(root, third.body.handoffId).status, "cancelled");

    // Scenario "The owner taps I'm done": the handoff page completes the handoff with no owner sign.
    const page = await post("/api/browser-handoff/request", { instructions: "Sign in.", hermesSessionKey: "s1" });
    const link = new URL(page.body.url);
    const tapped = await post(
      `/api/browser-handoff/${page.body.handoffId}/complete?t=${encodeURIComponent(link.searchParams.get("t"))}&exp=${link.searchParams.get("exp")}`,
    );
    assert.equal(tapped.status, 200, JSON.stringify(tapped.body));
    assert.equal(getHandoffRecord(root, page.body.handoffId).status, "completed");

    // The owner SMS preflight completes the handoff of its session with no other sign.
    const fourth = await post("/api/browser-handoff/request", { instructions: "Sign in.", hermesSessionKey: "sms:+15550001111:1" });
    assert.equal(tryCompletePendingHandoffForOwnerSession(root, "sms:+15550001111:2")?.id, fourth.body.handoffId);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmRoot(root);
  }
}

// Plugin joshu-browser-handoff: the start of the owner turn comes from the pre_llm_call hook.
{
  const src = fs.readFileSync(path.join(process.cwd(), ".hermes/plugins/joshu-browser-handoff/tools.py"), "utf8");
  assert.match(src, /ctx\.register_hook\("pre_llm_call", pre_llm_call\)/);
  assert.match(src, /body\["ownerTurnAt"\] = owner_turn_at/);
  assert.match(src, /name="browser_handoff_cancel"/);
}

// The handoff pins the visible page: the newest visible page, else the newest page (issue #389).
{
  const { pickStagedPageIndex, ChromiumCdpSession } = await import("../src/chromiumSession.ts");
  const google = "https://www.google.com/search?q=old";
  const ebay = "https://www.ebay.com/signin";
  assert.equal(pickStagedPageIndex([{ url: google, visibility: "hidden" }, { url: ebay, visibility: "visible" }]), 1);
  assert.equal(pickStagedPageIndex([{ url: ebay, visibility: "visible" }, { url: google, visibility: "hidden" }]), 0, "an older tab in front wins over a newer tab behind it");
  assert.equal(pickStagedPageIndex([{ url: google, visibility: "hidden" }, { url: ebay, visibility: "" }]), 1, "no visible page: the newest");
  assert.equal(pickStagedPageIndex([{ url: ebay, visibility: "visible" }, { url: "about:blank", visibility: "visible" }]), 0, "a blank page does not count");
  assert.equal(
    pickStagedPageIndex([{ url: ebay, visibility: "hidden" }, { url: "https://accounts.google.com/o/oauth2/v2/auth?x=1", visibility: "visible" }]),
    0,
    "a sign-in popup does not count",
  );
  assert.equal(pickStagedPageIndex([]), -1);

  // The pin: primaryPage() returns the pinned page while the handoff is pending.
  const fakePage = (url, visibility, targetId) => {
    const page = {
      closed: false,
      url: () => url,
      isClosed() { return this.closed; },
      title: async () => url,
      evaluate: async () => visibility,
      context: () => ({ newCDPSession: async () => ({ send: async () => ({ targetInfo: { targetId } }), detach: async () => {} }) }),
    };
    return page;
  };
  const pages = [fakePage(google, "hidden", "T-google"), fakePage(ebay, "visible", "T-ebay")];
  const session = new ChromiumCdpSession({ cdpUrl: "ws://unused", controlUrl: "", sessionKey: "k", singleTab: false });
  session.context = async () => ({ pages: () => pages });
  assert.equal((await session.currentTab()).url, google, "without a pin the first tab is primary");
  const staged = await session.stagedTab();
  assert.equal(staged.url, ebay);
  let pending = true;
  await session.pinTab(staged.tabId, () => pending);
  assert.equal((await session.currentTab()).url, ebay, "the pinned page is primary");
  pages.unshift(fakePage("https://example.com/new", "hidden", "T-new"));
  assert.equal((await session.currentTab()).url, ebay, "a new tab does not move the pin");
  pending = false;
  assert.equal((await session.currentTab()).url, "https://example.com/new", "the pin ends with the handoff");
}

console.log("browser-handoff fixtures: ok");
