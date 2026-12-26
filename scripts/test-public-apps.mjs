#!/usr/bin/env npx tsx
/**
 * Tests: the public apps part of the Joshu API (change public-apps, tasks 3.1 to 3.5 and 4.6).
 *
 * - Registry: each state change, the fixed user numbers, the limit of 5 online public apps, and
 *   that the file holds no app passcode and no token of a preview link.
 * - Address source: the control plane request, its refusal, its timeout, the apps domain, and a box
 *   with neither.
 * - Routes of the companion tools: create, restart, preview link, publish, status, offline, delete.
 * - Owner prompt of kind public_app_publish: the card in jChat, the text, the denial, the expiry,
 *   and the action guard that is off.
 * - Routes of the desktop app Apps: a loopback request without a desktop session cannot set a public app online.
 * - The desktop shortcut of a public app (change public-app-desktop-shortcut), with names, files, and links that are not what they should be.
 * - The entry public_apps of health component capabilities.
 *
 * Usage: npx tsx scripts/test-public-apps.mjs
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";

const tmp = mkdtempSync(path.join(os.tmpdir(), "public-apps-"));
process.env.JOSHU_STATE_DIR = path.join(tmp, "state");
// The action guard is off for every test here: the owner prompt of a public app must open anyway.
process.env.JOSHU_ACTION_GUARD_ENABLED = "false";

const { PublicAppRegistry } = await import("../src/publicApps/registry.ts");
const { addressSource } = await import("../src/publicApps/addresses.ts");
const { registerPublicAppRoutes } = await import("../src/publicApps/routes.ts");
const { publicAppsCapability } = await import("../src/publicApps/health.ts");
const { OwnerPromptStore } = await import("../src/ownerPrompts/store.ts");
const { handleOwnerReply } = await import("../src/ownerPrompts/reply.ts");
const { JChatSessionIndex } = await import("../src/jchat/sessionIndex.ts");
const { jchatOwnerPrompt } = await import("../src/jchat/relay.ts");
const { applyOwnerPrompt, ownerPromptView } = await import("../packages/jchat/src/ownerPrompts.ts");
const { isActionGuardEnabled } = await import("../src/actionGuard/policy.ts");
const { MAX_ONLINE_APPS, hashToken, normalizeRegistry, passcodeMatches } = await import("@joshu/public-app-service");

let n = 0;
const newRegistry = (now = Date.now) => new PublicAppRegistry(path.join(tmp, `registry-${++n}`, "apps.json"), now);
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

// ---- registry ----

test("registry: a new public app is in preview with the next user number", async () => {
  const registry = newRegistry();
  const a = await registry.create("pallets", "Maya-Pallets.box.example.com");
  assert.equal(a.ok, true);
  assert.deepEqual(
    { name: a.app.name, uid: a.app.uid, hostname: a.app.hostname, state: a.app.state, access: a.app.access },
    { name: "pallets", uid: 20000, hostname: "maya-pallets.box.example.com", state: "preview", access: undefined },
  );
  const b = await registry.create("quotes", "maya-quotes.box.example.com");
  assert.equal(b.app.uid, 20001);
  assert.equal((await registry.create("pallets", "x.example.com")).reason, "name_in_use");
  assert.equal((await registry.create("Bad Name", "x.example.com")).reason, "bad_name");
  assert.equal((await registry.nameProblem("pallets")).reason, "name_in_use");
  assert.match((await registry.nameProblem("pallets")).message, /"pallets"/);
  assert.equal((await registry.nameProblem("ab")).reason, "bad_name");
  assert.equal(await registry.nameProblem("orders"), null);

  // A user number is never used for a second public app, also after a delete.
  await registry.remove("quotes", false);
  assert.equal((await registry.create("orders", "maya-orders.box.example.com")).app.uid, 20002);
});

test("registry: a preview link lasts one day, and the file holds only its hash", async () => {
  let now = Date.parse("2026-12-20T12:00:00Z");
  const registry = newRegistry(() => now);
  await registry.create("pallets", "h.example.com");
  const link = await registry.addPreviewLink("pallets");
  assert.equal(link.ok, true);
  assert.equal(link.expiresAt, "2026-12-21T12:00:00.000Z");
  const text = readFileSync(registry.file, "utf8");
  assert.ok(!text.includes(link.token));
  assert.ok(text.includes(hashToken(link.token)));
  // Links that ended leave the file with the next link, and at most 5 are live.
  now += 25 * 3_600_000;
  for (let i = 0; i < 7; i += 1) await registry.addPreviewLink("pallets");
  const app = await registry.get("pallets");
  assert.equal(app.previewLinks.length, 5);
  assert.ok(!app.previewLinks.some((l) => l.tokenHash === hashToken(link.token)));
  assert.equal((await registry.addPreviewLink("nothing")).reason, "not_found");
});

test("registry: online needs a setting of who gets in, makes the app passcode one time, and keeps only its hash", async () => {
  const registry = newRegistry();
  await registry.create("pallets", "h.example.com");
  await registry.addPreviewLink("pallets");
  assert.equal((await registry.setOnline("pallets")).reason, "no_access_setting");
  const online = await registry.setOnline("pallets", "passcode");
  assert.equal(online.ok, true);
  assert.match(online.passcode, /^[a-z]+-[a-z]+-\d{3}$/);
  assert.equal(online.app.state, "online");
  assert.equal(online.app.access, "passcode");
  assert.deepEqual(online.app.previewLinks, []);
  const text = readFileSync(registry.file, "utf8");
  assert.ok(!text.includes(online.passcode), "the registry holds no app passcode");
  assert.equal(passcodeMatches(online.passcode, online.app.passcode), true);

  assert.equal((await registry.addPreviewLink("pallets")).reason, "already_online");

  const offline = await registry.setOffline("pallets");
  assert.equal(offline.app.state, "offline");
  // Online again: the same setting, the same app passcode, and no passcode in the result.
  const again = await registry.setOnline("pallets");
  assert.equal(again.ok, true);
  assert.equal(again.passcode, undefined);
  assert.equal(again.app.access, "passcode");
  assert.equal(passcodeMatches(online.passcode, again.app.passcode), true);
  assert.equal(again.app.hostname, "h.example.com");

  const fresh = await registry.newPasscode("pallets");
  assert.equal(fresh.app.passcode.version, 2);
  assert.notEqual(fresh.passcode, online.passcode);
  assert.equal(passcodeMatches(online.passcode, fresh.app.passcode), false, "the old app passcode ends");
  assert.ok(!readFileSync(registry.file, "utf8").includes(fresh.passcode));

  // A passcode that the owner typed (change own-app-passcode).
  for (const bad of ["", "12345", "a - b - c", "-----------", "x".repeat(61)]) {
    assert.equal((await registry.newPasscode("pallets", bad)).reason, "bad_passcode", `"${bad}" is refused`);
  }
  assert.equal(passcodeMatches(fresh.passcode, (await registry.get("pallets")).passcode), true, "a refused passcode changes nothing");
  const own = await registry.newPasscode("pallets", " Blue Pallets 9 ");
  assert.deepEqual([own.passcode, own.app.passcode.version], ["Blue Pallets 9", 3]);
  assert.deepEqual(["blue pallets 9", "BLUE-PALLETS-9", "blue pallets 8"].map((t) => passcodeMatches(t, own.app.passcode)), [true, true, false]);
  assert.equal(passcodeMatches(fresh.passcode, own.app.passcode), false, "the old app passcode ends");
  assert.ok(!/blue.pallets/i.test(readFileSync(registry.file, "utf8")), "the registry holds only the hash");

  await registry.create("open-app", "o.example.com");
  await registry.setOnline("open-app", "anyone");
  assert.equal((await registry.newPasscode("open-app")).reason, "no_passcode");

  // An offline public app goes back to preview with a preview link.
  await registry.setOffline("open-app");
  assert.equal((await registry.addPreviewLink("open-app")).app.state, "preview");
});

test("registry: at most 5 public apps are online", async () => {
  const registry = newRegistry();
  for (let i = 0; i < MAX_ONLINE_APPS + 1; i += 1) await registry.create(`app-${i}`, `app-${i}.example.com`);
  for (let i = 0; i < MAX_ONLINE_APPS; i += 1) assert.equal((await registry.setOnline(`app-${i}`, "anyone")).ok, true);
  assert.equal(await registry.overOnlineLimit("app-5"), true);
  assert.equal(await registry.overOnlineLimit("app-0"), false, "a public app that is online is not a sixth one");
  const sixth = await registry.setOnline("app-5", "anyone");
  assert.equal(sixth.reason, "online_limit");
  assert.match(sixth.message, /Take one public app offline first/);
  assert.equal((await registry.get("app-5")).state, "preview");
  // A change of who gets in for an online public app is not a sixth one.
  assert.equal((await registry.setOnline("app-0", "passcode")).ok, true);
  await registry.setOffline("app-1");
  assert.equal((await registry.setOnline("app-5", "anyone")).ok, true);
});

test("registry: a restart request counts up, a delete keeps the name until the control plane confirms", async () => {
  const registry = newRegistry();
  await registry.create("pallets", "h.example.com");
  assert.equal((await registry.requestRestart("pallets")).app.restartNonce, 1);
  assert.equal((await registry.requestRestart("pallets")).app.restartNonce, 2);
  assert.equal((await registry.requestRestart("nothing")).reason, "not_found");
  assert.equal((await registry.remove("pallets", true)).ok, true);
  assert.deepEqual((await registry.read()).openDeletes, ["pallets"]);
  assert.equal(await registry.get("pallets"), null);
  await registry.confirmDelete("pallets");
  assert.deepEqual((await registry.read()).openDeletes, []);
  assert.equal((await registry.remove("pallets", true)).reason, "not_found");
});

test("registry: a broken file is not replaced by an empty registry", async () => {
  const registry = newRegistry();
  await registry.create("pallets", "h.example.com");
  writeFileSync(registry.file, "{broken");
  await assert.rejects(() => registry.create("quotes", "q.example.com"), /registry read failed/);
  assert.equal(readFileSync(registry.file, "utf8"), "{broken");
});

test("registry: two changes at the same time both land", async () => {
  const registry = newRegistry();
  await Promise.all(["one-app", "two-app", "three-app"].map((name) => registry.create(name, `${name}.example.com`)));
  const state = await registry.read();
  assert.deepEqual(state.apps.map((a) => a.uid).sort(), [20000, 20001, 20002]);
});

// ---- address source ----

const cpEnv = (extra = {}) => (name) => ({ CONTROL_PLANE_URL: "https://cp.example.com/", JOSHU_INSTANCE_ID: "inst-1", INSTANCE_AGENT_TOKEN: "agent-token", ...extra })[name];

test("addresses: the control plane gives the hostname, with the token of the instance agent", async () => {
  const calls = [];
  const source = addressSource({
    env: cpEnv(),
    fetch: async (url, init) => {
      calls.push({ url, method: init.method, auth: init.headers.authorization, body: init.body });
      return new Response(JSON.stringify(init.method === "POST" ? { hostname: "Maya-Pallets.box.example.com" } : { ok: true }), { status: 200 });
    },
  });
  assert.equal(source.kind, "control_plane");
  assert.deepEqual(await source.claim("pallets"), { ok: true, hostname: "maya-pallets.box.example.com" });
  assert.deepEqual(await source.release("pallets"), { ok: true });
  assert.deepEqual(calls, [
    { url: "https://cp.example.com/api/instances/public-apps", method: "POST", auth: "Bearer inst-1.agent-token", body: '{"name":"pallets"}' },
    { url: "https://cp.example.com/api/instances/public-apps?name=pallets", method: "DELETE", auth: "Bearer inst-1.agent-token", body: undefined },
  ]);
});

test("addresses: a refusal, a timeout, and a broken answer make no hostname", async () => {
  const refused = addressSource({ env: cpEnv(), fetch: async () => new Response(JSON.stringify({ error: "the name is a box slug" }), { status: 409 }) });
  const r = await refused.claim("maya");
  assert.equal(r.ok, false);
  assert.equal(r.reason, "name_refused");
  assert.match(r.message, /Choose another name/);

  // A refusal that another name does not solve: the reason and the words of the control plane come back.
  for (const reason of ["no_box_tunnel", "address_limit"]) {
    const no = addressSource({
      env: cpEnv(),
      fetch: async () => new Response(JSON.stringify({ ok: false, reason, error: "This box cannot have a public app address." }), { status: 409 }),
    });
    const answer = await no.claim("calc");
    assert.equal(answer.reason, "not_available", reason);
    assert.equal(answer.message, "This box cannot have a public app address.");
    assert.doesNotMatch(answer.message, /another name/);
  }
  const taken = addressSource({
    env: cpEnv(),
    fetch: async () => new Response(JSON.stringify({ ok: false, reason: "name_taken", error: "another box has this address" }), { status: 409 }),
  });
  assert.equal((await taken.claim("calc")).reason, "name_refused");

  const slow = addressSource({
    env: cpEnv(),
    timeoutMs: 40,
    fetch: (_url, init) =>
      new Promise((_resolve, reject) => {
        // A real request keeps the process alive while it waits. The timer of AbortSignal.timeout does not.
        const alive = setTimeout(() => undefined, 5000);
        init.signal.addEventListener("abort", () => {
          clearTimeout(alive);
          reject(new Error("aborted"));
        });
      }),
  });
  const started = Date.now();
  const t = await slow.claim("pallets");
  assert.equal(t.reason, "unreachable");
  assert.match(t.message, /Try again/);
  assert.ok(Date.now() - started < 2000);
  assert.equal((await slow.release("pallets")).ok, false);

  const down = addressSource({ env: cpEnv(), fetch: async () => new Response("oops", { status: 502 }) });
  assert.equal((await down.claim("pallets")).reason, "unreachable");
  const odd = addressSource({ env: cpEnv(), fetch: async () => new Response(JSON.stringify({ hostname: "not a host" }), { status: 200 }) });
  assert.equal((await odd.claim("pallets")).ok, false, "an answer without a hostname makes nothing");
  const gone = addressSource({ env: cpEnv(), fetch: async () => new Response("{}", { status: 404 }) });
  assert.equal((await gone.release("pallets")).ok, true, "a hostname that the control plane does not have is removed");
});

test("addresses: a box without a control plane uses the apps domain, or makes nothing", async () => {
  const domain = addressSource({ env: (name) => ({ JOSHU_PUBLIC_APPS_DOMAIN: ".Apps.Example.com." })[name] });
  assert.equal(domain.kind, "apps_domain");
  assert.deepEqual(await domain.claim("shipping-calculator"), { ok: true, hostname: "shipping-calculator.apps.example.com" });
  // The desktop hostname is never a public app address.
  const beside = addressSource({ env: (name) => ({ JOSHU_PUBLIC_APPS_DOMAIN: "example.com", CUSTOMER_DOMAIN: "Desk.Example.com" })[name] });
  const desk = await beside.claim("desk");
  assert.equal(desk.ok, false);
  assert.equal(desk.reason, "name_refused");
  assert.deepEqual(await beside.claim("calc"), { ok: true, hostname: "calc.example.com" });

  const none = addressSource({ env: () => undefined });
  assert.equal(none.kind, "none");
  const refused = await none.claim("pallets");
  assert.equal(refused.reason, "no_address_source");
  assert.match(refused.message, /JOSHU_PUBLIC_APPS_DOMAIN/);
  assert.match(refused.message, /self-host guide/);
});

// ---- routes ----

async function withRoutes(run, options = {}) {
  const dir = mkdtempSync(path.join(tmp, "routes-"));
  const registry = new PublicAppRegistry(path.join(dir, "apps.json"));
  const store = new OwnerPromptStore(path.join(dir, "prompts.json"));
  const appsRoot = path.join(dir, "apps");
  const ctx = {
    registry,
    store,
    appsRoot,
    desktop: path.join(dir, "Desktop"),
    sms: [],
    smsResult: { ok: true },
    claims: [],
    releases: [],
    claimResult: null,
    releaseResult: { ok: true },
    status: { version: 1, updatedAt: new Date().toISOString(), pid: 1, host: { ok: true, checkedAt: "" }, apps: {} },
  };
  const app = express();
  const router = express.Router();
  const handle = registerPublicAppRoutes(router, {
    apiKey: "gateway-key",
    registry,
    store,
    appsRoot,
    desktopRoot: () => ctx.desktop,
    isJChatSession: (id) => id === "jchat-1",
    chats: (ctx.chats = new JChatSessionIndex(path.join(dir, "state"))),
    sendSms: async (text) => {
      ctx.sms.push(text);
      return ctx.smsResult;
    },
    addresses: {
      kind: options.addressKind ?? "control_plane",
      claim: async (name) => {
        ctx.claims.push(name);
        return ctx.claimResult ?? { ok: true, hostname: `maya-${name}.box.example.com` };
      },
      release: async (name) => {
        ctx.releases.push(name);
        return ctx.releaseResult;
      },
    },
    serviceStatus: () => ctx.status,
    waitStepMs: 250,
    restartWaitMs: 300,
    promptMs: options.promptMs ?? 60_000,
    ...(options.fakeOwner ? { verifyDesktopSession: async () => true, verifyOwner: async (req) => req.headers["x-test-owner"] === "yes" } : {}),
  });
  handle.publish.start();
  await store.start();
  app.use(router);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  ctx.handle = handle;
  ctx.call = (method, route, body, headers = {}) =>
    fetch(`${base}${route}`, {
      method,
      redirect: "manual",
      headers: { authorization: "Bearer gateway-key", "content-type": "application/json", ...headers },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }).then(async (r) => ({ status: r.status, location: r.headers.get("location"), body: r.status === 302 ? null : await r.json() }));
  ctx.makeApp = async (name = "pallets") => {
    const made = await ctx.call("POST", "/api/public-apps", { name });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    return made.body.app;
  };
  try {
    await run(ctx);
  } finally {
    handle.stop();
    store.stop();
    server.close();
    server.closeAllConnections?.();
  }
}

const jchatOrigin = { session_key: "agent:main:local:dm:jchat-1", session_id: "jchat-1" };
const smsOrigin = { session_key: "agent:main:joshu_sms:dm:+15550100" };

test("routes: each route of the companion tools needs the internal service key", async () => {
  await withRoutes(async ({ call }) => {
    for (const [method, route] of [
      ["POST", "/api/public-apps"],
      ["GET", "/api/public-apps"],
      ["GET", "/api/public-apps/pallets"],
      ["POST", "/api/public-apps/pallets/restart"],
      ["POST", "/api/public-apps/pallets/preview-link"],
      ["POST", "/api/public-apps/pallets/publish"],
      ["GET", "/api/public-apps/pallets/publish/1/wait"],
      ["POST", "/api/public-apps/pallets/offline"],
      ["DELETE", "/api/public-apps/pallets"],
    ]) {
      assert.equal((await call(method, route, undefined, { authorization: "Bearer wrong" })).status, 403, `${method} ${route}`);
    }
  });
});

test("routes: create makes the folder and the entry in preview, and returns the start rules", async () => {
  await withRoutes(async (ctx) => {
    const made = await ctx.call("POST", "/api/public-apps", { name: "Shipping-Calculator" });
    assert.equal(made.status, 200);
    const app = made.body.app;
    assert.equal(app.name, "shipping-calculator");
    assert.equal(app.address, "https://maya-shipping-calculator.box.example.com");
    assert.equal(app.state, "preview");
    assert.equal(app.code_folder, path.join(ctx.appsRoot, "shipping-calculator", "app"));
    for (const part of ["app", "data", "run"]) assert.ok(existsSync(path.join(ctx.appsRoot, "shipping-calculator", part)), part);
    assert.ok(made.body.rules.some((rule) => rule.includes("joshu-app.json")));
    assert.ok(made.body.rules.some((rule) => rule.includes("PORT")));
    assert.equal(JSON.stringify(made.body).includes("uid"), false, "the user number stays in the box code");

    const again = await ctx.call("POST", "/api/public-apps", { name: "shipping-calculator" });
    assert.equal(again.status, 409);
    assert.match(again.body.error, /"shipping-calculator"/);
    assert.deepEqual(ctx.claims, ["shipping-calculator"], "a name in use asks the control plane for nothing");
    assert.equal((await ctx.call("POST", "/api/public-apps", { name: "x" })).status, 400);

    const list = await ctx.call("GET", "/api/public-apps");
    assert.deepEqual(list.body.apps.map((a) => a.name), ["shipping-calculator"]);
    assert.equal((await ctx.call("GET", "/api/public-apps/shipping-calculator")).body.app.who_gets_in, null);
    assert.equal((await ctx.call("GET", "/api/public-apps/nothing")).status, 404);
  });
});

test("routes: no half-made public app when the control plane refuses or does not answer", async () => {
  await withRoutes(async (ctx) => {
    ctx.claimResult = { ok: false, reason: "name_refused", message: 'The name "maya" cannot be used for a public app address. Choose another name.' };
    const refused = await ctx.call("POST", "/api/public-apps", { name: "maya" });
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /Choose another name/);
    ctx.claimResult = { ok: false, reason: "unreachable", message: "The address service did not answer, so the box made nothing. Try again in a few minutes." };
    const down = await ctx.call("POST", "/api/public-apps", { name: "pallets" });
    assert.equal(down.status, 503);
    assert.match(down.body.error, /Try again/);
    assert.deepEqual((await ctx.registry.read()).apps, []);
    assert.equal(existsSync(ctx.appsRoot), false, "no folder");
  });
});

test("routes: a host that cannot build an app sandbox makes no public app", async () => {
  await withRoutes(async (ctx) => {
    ctx.status = { ...ctx.status, host: { ok: false, reason: "The host cannot build an app sandbox: unshare failed: Operation not permitted", checkedAt: "" } };
    const refused = await ctx.call("POST", "/api/public-apps", { name: "pallets" });
    assert.equal(refused.status, 503);
    assert.match(refused.body.error, /cannot run a public app in an app sandbox/);
    assert.match(refused.body.error, /unshare failed/);
    assert.deepEqual(ctx.claims, []);
    ctx.status = null;
    const noService = await ctx.call("POST", "/api/public-apps", { name: "pallets" });
    assert.equal(noService.status, 503);
    assert.match(noService.body.error, /public app service of this box does not run/);
    assert.deepEqual((await ctx.registry.read()).apps, []);
  });
});

test("routes: the restart tool says whether the public app answers, with the output when it does not", async () => {
  await withRoutes(async (ctx) => {
    await ctx.makeApp();
    const idle = await ctx.call("POST", "/api/public-apps/pallets/restart");
    assert.equal(idle.body.answers, false);
    assert.match(idle.body.note, /no preview link is live/);

    // The public app service follows the registry: here the test plays its part.
    const service = setInterval(async () => {
      const app = await ctx.registry.get("pallets");
      ctx.status.apps.pallets = { running: true, answering: true, failing: false, starts: 1, restartNonce: app.restartNonce, visitorsToday: 3 };
    }, 30);
    try {
      const link = await ctx.call("POST", "/api/public-apps/pallets/preview-link");
      assert.equal(link.status, 200);
      assert.match(link.body.preview_link, /^https:\/\/maya-pallets\.box\.example\.com\/\?__joshu_preview=[\w-]{20,}$/);
      assert.equal(link.body.answers, true);
      assert.ok(!readFileSync(ctx.registry.file, "utf8").includes(link.body.preview_link.split("=")[1]), "the registry holds no token");
      const ok = await ctx.call("POST", "/api/public-apps/pallets/restart");
      assert.equal(ok.body.answers, true);
      assert.equal(ok.body.app.visitors_today, 3);
    } finally {
      clearInterval(service);
    }

    // A start command that exits: the status never reaches the new restart request with an answer.
    mkdirSync(path.join(process.env.JOSHU_STATE_DIR, "public-apps", "output"), { recursive: true });
    writeFileSync(path.join(process.env.JOSHU_STATE_DIR, "public-apps", "output", "pallets.log"), "Error: Cannot find module 'express'\n[box] The app did not start.\n");
    const failing = setInterval(async () => {
      const app = await ctx.registry.get("pallets");
      ctx.status.apps.pallets = { running: false, answering: false, failing: true, starts: 5, restartNonce: app.restartNonce, visitorsToday: 3 };
    }, 30);
    try {
      const bad = await ctx.call("POST", "/api/public-apps/pallets/restart");
      assert.equal(bad.body.answers, false);
      assert.deepEqual(bad.body.output, ["Error: Cannot find module 'express'", "[box] The app did not start."]);
    } finally {
      clearInterval(failing);
    }
    assert.equal((await ctx.call("POST", "/api/public-apps/nothing/restart")).status, 404);
  });
});

test("publish: without the setting of who gets in, the tool opens no owner prompt", async () => {
  await withRoutes(async (ctx) => {
    await ctx.makeApp();
    const asked = await ctx.call("POST", "/api/public-apps/pallets/publish", { ...jchatOrigin });
    assert.equal(asked.status, 400);
    assert.equal(asked.body.reason, "access_needed");
    assert.match(asked.body.error, /Ask the owner/);
    assert.deepEqual(await ctx.store.list(), []);
    assert.equal((await ctx.call("POST", "/api/public-apps/nothing/publish", { access: "anyone" })).status, 404);
  });
});

test("publish: a request from jChat is a card with Put online and Not now, and the click puts the app online", async () => {
  await withRoutes(async (ctx) => {
    assert.equal(isActionGuardEnabled(), false, "the action guard is off in this test");
    await ctx.makeApp();
    const pending = await ctx.call("POST", "/api/public-apps/pallets/publish", { access: "passcode", ...jchatOrigin });
    assert.equal(pending.status, 200);
    assert.equal(pending.body.online, false);
    assert.equal(pending.body.waiting_for_owner, true);
    assert.equal((await ctx.registry.get("pallets")).state, "preview", "the public app stays in preview until the owner agrees");
    assert.deepEqual(ctx.sms, [], "a request from jChat sends no text");

    const [prompt] = await ctx.store.list();
    assert.equal(prompt.kind, "public_app_publish");
    assert.equal(prompt.route, "card");
    assert.equal(prompt.origin.sessionId, "jchat-1");
    assert.equal(prompt.step, 'Put "Pallets" online? People with the passcode can use it.');
    assert.equal(prompt.detail, "Address: https://maya-pallets.box.example.com");
    assert.equal(prompt.tokenHash, undefined, "no route of the companion can answer the owner prompt");
    const [card] = applyOwnerPrompt([], jchatOwnerPrompt(prompt));
    assert.deepEqual(ownerPromptView(card).buttons.map((b) => b.label), ["Put online", "Not now"]);

    // A second request while the card is open gives the same owner prompt, not a second card.
    const second = await ctx.call("POST", "/api/public-apps/pallets/publish", { access: "passcode", ...jchatOrigin });
    assert.equal(second.body.prompt_id, pending.body.prompt_id);
    assert.equal((await ctx.store.list()).length, 1);

    const waiting = ctx.call("GET", `/api/public-apps/pallets/publish/${prompt.id}/wait?max_ms=5000`);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal((await ctx.store.resolve(prompt.id, "once", "card")).ok, true);
    const done = await waiting;
    assert.equal(done.body.online, true);
    assert.equal(done.body.address, "https://maya-pallets.box.example.com");
    assert.equal(done.body.who_gets_in, "only people with the passcode");
    assert.match(done.body.passcode, /^[a-z]+-[a-z]+-\d{3}$/);
    const app = await ctx.registry.get("pallets");
    assert.equal(app.state, "online");
    assert.equal(passcodeMatches(done.body.passcode, app.passcode), true);

    // The app passcode is in one tool result only.
    const later = await ctx.call("GET", `/api/public-apps/pallets/publish/${prompt.id}/wait`);
    assert.equal(later.body.online, true);
    assert.equal(later.body.passcode, undefined);
    const already = await ctx.call("POST", "/api/public-apps/pallets/publish", { access: "passcode", ...jchatOrigin });
    assert.equal(already.body.online, true);
    assert.equal(already.body.passcode, undefined);
    assert.equal((await ctx.store.list()).length, 1, "an online public app with the same setting needs no new owner prompt");

    // A change after the app went online needs no new answer of the owner.
    const restart = await ctx.call("POST", "/api/public-apps/pallets/restart");
    assert.equal(restart.status, 200);
    assert.equal((await ctx.store.list()).length, 1);
    assert.equal((await ctx.registry.get("pallets")).state, "online");
  });
});

test("publish: the app passcode reaches a later tool call when the first one stopped waiting", async () => {
  await withRoutes(async (ctx) => {
    await ctx.makeApp();
    const pending = await ctx.call("POST", "/api/public-apps/pallets/publish", { access: "passcode", ...jchatOrigin });
    await ctx.store.resolve(pending.body.prompt_id, "once", "card");
    await new Promise((resolve) => setTimeout(resolve, 50));
    const again = await ctx.call("POST", "/api/public-apps/pallets/publish", { access: "passcode", ...jchatOrigin });
    assert.equal(again.body.online, true);
    assert.match(again.body.passcode, /^[a-z]+-[a-z]+-\d{3}$/);
    assert.equal((await ctx.call("POST", "/api/public-apps/pallets/publish", { access: "passcode", ...jchatOrigin })).body.passcode, undefined);
  });
});

test("publish: a request by text message is a text, and YES with the number puts the app online", async () => {
  await withRoutes(async (ctx) => {
    await ctx.makeApp();
    const pending = await ctx.call("POST", "/api/public-apps/pallets/publish", { access: "anyone", ...smsOrigin });
    assert.equal(pending.body.waiting_for_owner, true);
    const id = pending.body.prompt_id;
    assert.equal(ctx.sms.length, 1);
    assert.match(ctx.sms[0], /Put "Pallets" online\? Anyone with the address can use it\./);
    assert.match(ctx.sms[0], /Address: https:\/\/maya-pallets\.box\.example\.com/);
    assert.match(ctx.sms[0], new RegExp(`Reply YES ${id} to put it online or NO ${id} to leave it as it is`));
    assert.equal((await ctx.store.get(id)).route, "sms");

    // The SMS ingress handles the reply for every owner prompt of route sms.
    const reply = await handleOwnerReply(ctx.store, `YES ${id}`, (p) => p.route === "sms");
    assert.equal(reply.handled, true);
    const done = await ctx.call("GET", `/api/public-apps/pallets/publish/${id}/wait`);
    assert.equal(done.body.online, true);
    assert.equal(done.body.who_gets_in, "anyone with the address");
    assert.equal(done.body.passcode, undefined);
    assert.equal((await ctx.registry.get("pallets")).state, "online");
  });
});

test("publish: a request from a task or an email also goes by text, and a text that does not go out leaves the app as it is", async () => {
  await withRoutes(async (ctx) => {
    await ctx.makeApp();
    const fromTask = await ctx.call("POST", "/api/public-apps/pallets/publish", { access: "anyone", session_key: "agent:main:joshu_email:dm:thread-1" });
    assert.equal((await ctx.store.get(fromTask.body.prompt_id)).route, "sms");
    await ctx.store.resolve(fromTask.body.prompt_id, "deny", "reply");

    ctx.smsResult = { ok: false, error: "owner mobile is not set" };
    const failed = await ctx.call("POST", "/api/public-apps/pallets/publish", { access: "anyone" });
    assert.equal(failed.status, 503);
    assert.match(failed.body.error, /did not reach the owner/);
    assert.equal((await ctx.store.list((p) => p.state === "open")).length, 0);
    assert.equal((await ctx.registry.get("pallets")).state, "preview");
  });
});

test("publish: Not now and no answer in time leave the public app in its state", async () => {
  await withRoutes(
    async (ctx) => {
      await ctx.makeApp();
      const first = await ctx.call("POST", "/api/public-apps/pallets/publish", { access: "anyone", ...jchatOrigin });
      const waiting = ctx.call("GET", `/api/public-apps/pallets/publish/${first.body.prompt_id}/wait?max_ms=5000`);
      await ctx.store.resolve(first.body.prompt_id, "deny", "card");
      const denied = await waiting;
      assert.equal(denied.body.online, false);
      assert.equal(denied.body.waiting_for_owner, false);
      assert.equal(denied.body.reason, "denied");
      assert.match(denied.body.note, /Not now/);
      assert.equal((await ctx.registry.get("pallets")).state, "preview");

      const second = await ctx.call("POST", "/api/public-apps/pallets/publish", { access: "anyone", ...jchatOrigin });
      assert.notEqual(second.body.prompt_id, first.body.prompt_id);
      await new Promise((resolve) => setTimeout(resolve, 450));
      const expired = await ctx.call("GET", `/api/public-apps/pallets/publish/${second.body.prompt_id}/wait`);
      assert.equal(expired.body.reason, "expired");
      assert.match(expired.body.note, /did not answer in time/);
      assert.equal((await ctx.registry.get("pallets")).state, "preview");
      // A late answer changes nothing.
      assert.equal((await ctx.store.resolve(second.body.prompt_id, "once", "card")).ok, false);
      assert.equal((await ctx.registry.get("pallets")).state, "preview");

      assert.equal((await ctx.call("GET", "/api/public-apps/pallets/publish/999/wait")).status, 404);
      await ctx.makeApp("quotes");
      assert.equal((await ctx.call("GET", `/api/public-apps/quotes/publish/${first.body.prompt_id}/wait`)).status, 404, "an owner prompt of another public app");
    },
    { promptMs: 400 },
  );
});

test("publish: with 5 public apps online, a sixth one is refused and the owner gets no owner prompt", async () => {
  await withRoutes(async (ctx) => {
    for (let i = 0; i < MAX_ONLINE_APPS; i += 1) {
      await ctx.makeApp(`app-${i}`);
      await ctx.registry.setOnline(`app-${i}`, "anyone");
    }
    await ctx.makeApp("sixth");
    const refused = await ctx.call("POST", "/api/public-apps/sixth/publish", { access: "anyone", ...jchatOrigin });
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /Take one public app offline first/);
    assert.deepEqual(await ctx.store.list(), []);
    assert.deepEqual(ctx.sms, []);
  });
});

test("publish: an approval of the owner prompt is the only way to online for the routes of the companion", async () => {
  await withRoutes(async (ctx) => {
    await ctx.makeApp();
    // A companion that sends "online" fields to the other routes changes nothing.
    await ctx.call("POST", "/api/public-apps/pallets/restart", { state: "online", access: "anyone" });
    await ctx.call("POST", "/api/public-apps/pallets/preview-link", { state: "online" });
    await ctx.call("POST", "/api/public-apps/pallets/offline", { state: "online" });
    assert.equal((await ctx.registry.get("pallets")).state, "offline");
    // The routes of the desktop app Apps refuse a loopback request that has no desktop session of the owner,
    // also with the internal service key (the real checks of src/httpLocalhost.ts run here).
    for (const route of ["/api/public-apps-owner/pallets/online", "/api/public-apps-owner/pallets/new-passcode", "/api/public-apps-owner/pallets/offline", "/api/public-apps-owner/pallets/desktop"]) {
      const res = await ctx.call("POST", route);
      assert.equal(res.status, 403, route);
    }
    const forged = await ctx.call("POST", "/api/public-apps-owner/pallets/online", undefined, { cookie: "arozos-session=forged-value" });
    assert.ok(forged.status === 403 || forged.status === 401, `a forged cookie: ${forged.status}`);
    assert.equal((await ctx.registry.get("pallets")).state, "offline");
    // An owner prompt of another kind does not put a public app online.
    const { prompt } = await ctx.store.open({ kind: "action_guard", origin: { channel: "other" }, step: "x", requestLabel: "", choices: ["once", "deny"], route: "sms", expiresInMs: 60_000, publicApp: { name: "pallets", access: "anyone" } });
    await ctx.store.resolve(prompt.id, "once", "reply");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal((await ctx.registry.get("pallets")).state, "offline");
  });
});

test("owner routes: list, take offline, put online with the same setting, and a new passcode one time", async () => {
  await withRoutes(
    async (ctx) => {
      await ctx.makeApp();
      const owner = { "x-test-owner": "yes" };
      assert.equal((await ctx.call("POST", "/api/public-apps-owner/pallets/online", undefined, {})).status, 403, "a desktop session that is not the signed-in owner");
      assert.equal((await ctx.call("POST", "/api/public-apps-owner/pallets/online", undefined, owner)).status, 409, "never online before: no setting of who gets in");
      const first = await ctx.registry.setOnline("pallets", "passcode");
      ctx.status.apps.pallets = { running: true, answering: true, failing: false, starts: 1, restartNonce: 0, visitorsToday: 4 };

      const list = await ctx.call("GET", "/api/public-apps-owner");
      assert.equal(list.status, 200);
      assert.deepEqual(
        list.body.apps.map((a) => [a.name, a.address, a.state, a.who_gets_in, a.visitors_today, a.has_passcode]),
        [["pallets", "https://maya-pallets.box.example.com", "online", "only people with the passcode", 4, true]],
      );
      assert.ok(!JSON.stringify(list.body).includes(first.app.passcode.hash), "no hash of the app passcode leaves the box");

      const off = await ctx.call("POST", "/api/public-apps-owner/pallets/offline", undefined, owner);
      assert.equal(off.body.app.state, "offline");
      const on = await ctx.call("POST", "/api/public-apps-owner/pallets/online", undefined, owner);
      assert.equal(on.body.app.state, "online");
      assert.equal(on.body.app.address, "https://maya-pallets.box.example.com");
      assert.equal(on.body.app.who_gets_in, "only people with the passcode");
      assert.equal(on.body.passcode, undefined, "the same app passcode as before");
      assert.equal(passcodeMatches(first.passcode, (await ctx.registry.get("pallets")).passcode), true);

      const fresh = await ctx.call("POST", "/api/public-apps-owner/pallets/new-passcode", undefined, owner);
      assert.match(fresh.body.passcode, /^[a-z]+-[a-z]+-\d{3}$/);
      const app = await ctx.registry.get("pallets");
      assert.equal(app.passcode.version, 2);
      assert.equal(passcodeMatches(first.passcode, app.passcode), false);
      // The icon of the owner. Only an icon of the box, and only from the owner.
      const setIcon = (icon, headers = owner) => ctx.call("POST", "/api/public-apps-owner/pallets/icon", { icon }, headers);
      assert.equal((await setIcon("accessories-calculator")).body.app.icon, "accessories-calculator");
      for (const bad of ["../../secret", "toString", "", null]) {
        const refused = await setIcon(bad);
        assert.deepEqual([refused.status, refused.body.reason], [400, "bad_icon"]);
      }
      assert.equal((await setIcon("folder", {})).status, 403);
      assert.equal((await ctx.registry.get("pallets")).icon, "accessories-calculator", "a refused icon changes nothing");
      assert.equal(normalizeRegistry({ apps: [{ ...(await ctx.registry.get("pallets")), icon: "gone" }] }).apps[0].icon, undefined, "an icon that the box no longer has");

      // The passcode of the owner. A bad one is refused, and the box does not make one in its place.
      const setOwn = (passcode, headers = owner) => ctx.call("POST", "/api/public-apps-owner/pallets/new-passcode", { passcode }, headers);
      for (const bad of ["1234", "", null, 12345678]) {
        const refused = await setOwn(bad);
        assert.deepEqual([refused.status, refused.body.reason], [400, "bad_passcode"]);
      }
      assert.equal((await setOwn("blue pallets", {})).status, 403, "only the owner sets the passcode");
      assert.equal(passcodeMatches(fresh.body.passcode, (await ctx.registry.get("pallets")).passcode), true);
      const own = await setOwn("Blue Pallets");
      assert.deepEqual([own.status, own.body.passcode], [200, "Blue Pallets"]);
      assert.equal(passcodeMatches("blue-pallets", (await ctx.registry.get("pallets")).passcode), true);
      assert.equal((await ctx.call("POST", "/api/public-apps-owner/nothing/offline", undefined, owner)).status, 404);
      assert.deepEqual(await ctx.store.list(), [], "the desktop app Apps opens no owner prompt");
    },
    { fakeOwner: true },
  );
});

test("owner routes: the first Put online needs who gets in, and a change of who gets in gives a passcode to send", async () => {
  await withRoutes(
    async (ctx) => {
      await ctx.makeApp();
      const owner = { "x-test-owner": "yes" };
      const at = (tail, body, headers = owner) => ctx.call("POST", `/api/public-apps-owner/pallets/${tail}`, body, headers);
      assert.equal((await at("online", { access: "everybody" })).status, 409, "a value that is no setting puts nothing online");
      const on = await at("online", { access: "passcode" });
      assert.deepEqual([on.body.app.state, on.body.app.access], ["online", "passcode"]);
      assert.match(on.body.passcode, /^[a-z]+-[a-z]+-\d{3}$/);

      assert.equal((await at("access", {})).status, 400);
      const open = await at("access", { access: "anyone" });
      assert.deepEqual([open.body.app.state, open.body.app.access, open.body.passcode], ["online", "anyone", undefined]);
      const closed = await at("access", { access: "passcode" });
      assert.equal(closed.body.app.state, "online");
      assert.notEqual(closed.body.passcode, on.body.passcode, "the owner always has a passcode to send");
      const saved = (await ctx.registry.get("pallets")).passcode;
      assert.equal(passcodeMatches(closed.body.passcode, saved), true);
      assert.equal(passcodeMatches(on.body.passcode, saved), false);
      assert.equal((await at("access", { access: "passcode" })).body.passcode, undefined, "no change, no new passcode");

      await at("offline");
      assert.equal((await at("access", { access: "anyone" })).body.app.state, "offline", "who gets in changes, and the app stays offline");
    },
    { fakeOwner: true },
  );
});

test("owner routes: a new name keeps the address, and the chat of the app gets the new name", async () => {
  await withRoutes(
    async (ctx) => {
      const owner = { "x-test-owner": "yes" };
      ctx.chats.add("jchat-1", { id: "public-apps", scope: "new app", label: "New app" });
      ctx.chats.add("jchat-2", { id: "public-apps", scope: "new app", label: "New app" });
      const made = await ctx.call("POST", "/api/public-apps", { name: "pallets", session_id: "jchat-1" });
      assert.equal(made.body.app.title, "Pallets", "without a title, the box makes one from the name");
      assert.equal(made.body.app.has_code, false);
      assert.equal(ctx.chats.lastOfFile("public-apps", "pallets"), "jchat-1", "the chat that made the app is its chat");
      assert.equal(ctx.chats.lastOfFile("public-apps", "new app"), "jchat-2");
      // A chat of one app that makes a second app stays the chat of the first one.
      await ctx.call("POST", "/api/public-apps", { name: "quotes", title: "  Quote\n page ", session_id: "jchat-1" });
      assert.equal((await ctx.registry.get("quotes")).title, "Quote page", "one line");
      assert.equal(ctx.chats.lastOfFile("public-apps", "pallets"), "jchat-1");

      const renamed = await ctx.call("POST", "/api/public-apps-owner/pallets/title", { title: "Pallet calculator" }, owner);
      assert.deepEqual([renamed.body.app.name, renamed.body.app.title, renamed.body.app.address], ["pallets", "Pallet calculator", "https://maya-pallets.box.example.com"]);
      assert.equal(ctx.chats.appFile("jchat-1").label, "Pallet calculator");
      for (const title of ["", "   ", "x".repeat(61), 7]) {
        assert.equal((await ctx.call("POST", "/api/public-apps-owner/pallets/title", { title }, owner)).status, 400, `title ${title}`);
      }
      assert.equal((await ctx.call("POST", "/api/public-apps/pallets/title", { title: "Pallets" })).body.app.title, "Pallets", "the companion can rename it too");

      writeFileSync(path.join(ctx.appsRoot, "pallets", "app", "joshu-app.json"), "{}");
      assert.equal((await ctx.call("GET", "/api/public-apps/pallets")).body.app.has_code, true);
      assert.equal((await ctx.call("DELETE", "/api/public-apps-owner/pallets", undefined, owner)).body.deleted, "pallets");
      assert.equal(ctx.chats.lastOfFile("public-apps", "pallets"), null, "a later app with this name starts with a new chat");
    },
    { fakeOwner: true },
  );
});

test("owner routes: Open preview goes to a new preview link, and to the address of an online app", async () => {
  await withRoutes(
    async (ctx) => {
      await ctx.makeApp();
      const owner = { "x-test-owner": "yes", "sec-fetch-site": "same-origin" };
      const open = await ctx.call("GET", "/api/public-apps-owner/pallets/preview", undefined, owner);
      assert.equal(open.status, 302);
      const token = open.location.match(/^https:\/\/maya-pallets\.box\.example\.com\/\?__joshu_preview=(\S+)$/)[1];
      assert.equal((await ctx.registry.get("pallets")).previewLinks[0].tokenHash, hashToken(token));
      await ctx.registry.setOnline("pallets", "anyone");
      assert.equal((await ctx.call("GET", "/api/public-apps-owner/pallets/preview", undefined, owner)).location, "https://maya-pallets.box.example.com/");
      assert.equal((await ctx.registry.get("pallets")).state, "online");
    },
    { fakeOwner: true },
  );
});

test("owner routes: a page of a public app cannot use the desktop session of the owner", async () => {
  await withRoutes(
    async (ctx) => {
      await ctx.makeApp();
      for (const site of ["same-site", "cross-site", "none"]) {
        const headers = { "x-test-owner": "yes", "sec-fetch-site": site };
        assert.equal((await ctx.call("POST", "/api/public-apps-owner/pallets/online", { access: "anyone" }, headers)).status, 403, site);
        assert.equal((await ctx.call("GET", "/api/public-apps-owner/pallets/preview", undefined, headers)).status, 403, site);
        assert.equal((await ctx.call("DELETE", "/api/public-apps-owner/pallets", undefined, headers)).status, 403, site);
      }
      const app = await ctx.registry.get("pallets");
      assert.deepEqual([app.state, app.previewLinks.length], ["preview", 0]);
    },
    { fakeOwner: true },
  );
});

test("routes: offline and delete need no owner prompt, and the delete keeps the folder for 7 days", async () => {
  await withRoutes(async (ctx) => {
    await ctx.makeApp();
    writeFileSync(path.join(ctx.appsRoot, "pallets", "data", "quotes.json"), "[]");
    await ctx.registry.setOnline("pallets", "anyone");
    const off = await ctx.call("POST", "/api/public-apps/pallets/offline");
    assert.equal(off.body.app.state, "offline");

    await ctx.call("POST", "/api/public-apps/pallets/preview-link");
    const open = await ctx.call("POST", "/api/public-apps/pallets/publish", { access: "anyone", ...jchatOrigin });
    ctx.releaseResult = { ok: false, message: "the control plane did not answer" };
    const deleted = await ctx.call("DELETE", "/api/public-apps/pallets");
    assert.equal(deleted.status, 200);
    assert.equal(await ctx.registry.get("pallets"), null, "the registry first: the gate answers with the not available page at once");
    assert.equal(existsSync(path.join(ctx.appsRoot, "pallets")), false);
    const keptRoot = `${ctx.appsRoot}-deleted`;
    const [kept] = readdirSync(keptRoot);
    assert.match(kept, /^pallets-\d{4}-\d{2}-\d{2}T/);
    assert.equal(readFileSync(path.join(keptRoot, kept, "data", "quotes.json"), "utf8"), "[]");
    assert.equal(deleted.body.folder_kept_for_7_days, path.join(keptRoot, kept));
    assert.equal((await ctx.store.get(open.body.prompt_id)).state, "cancelled", "the open owner prompt of a deleted public app ends");
    assert.deepEqual(await ctx.store.list((p) => p.state === "open"), []);

    // The control plane did not confirm: the box asks again at its next start.
    assert.deepEqual((await ctx.registry.read()).openDeletes, ["pallets"]);
    await ctx.handle.repeatOpenDeletes();
    assert.deepEqual((await ctx.registry.read()).openDeletes, ["pallets"]);
    ctx.releaseResult = { ok: true };
    await ctx.handle.repeatOpenDeletes();
    assert.deepEqual((await ctx.registry.read()).openDeletes, []);
    assert.deepEqual(ctx.releases, ["pallets", "pallets", "pallets"]);

    // The sweep removes a kept folder after 7 days, and not before.
    const old = path.join(keptRoot, "quotes-2026-01-01T00-00-00-000Z");
    mkdirSync(old, { recursive: true });
    assert.deepEqual(await ctx.handle.sweepDeleted(), ["quotes-2026-01-01T00-00-00-000Z"]);
    assert.deepEqual(readdirSync(keptRoot), [kept]);
    assert.equal((await ctx.call("DELETE", "/api/public-apps/pallets")).status, 404);
  });
});

test("routes: a box that the owner runs keeps no open delete", async () => {
  await withRoutes(
    async (ctx) => {
      await ctx.makeApp();
      await ctx.call("DELETE", "/api/public-apps/pallets");
      assert.deepEqual((await ctx.registry.read()).openDeletes, []);
    },
    { addressKind: "apps_domain" },
  );
});

// ---- desktop shortcut (change public-app-desktop-shortcut) ----

const PALLETS_SHORTCUT = "url\nPallets\nhttps://maya-pallets.box.example.com\nimg/desktop/app_icon/preferences-system-windows.png\n";

/** A box with public app `pallets` online, and an Owner Desktop with a shortcut of Joshu and a file of the owner. */
async function withDesktop(run) {
  await withRoutes(
    async (ctx) => {
      mkdirSync(ctx.desktop);
      writeFileSync(path.join(ctx.desktop, "Office.shortcut"), "module\nOffice\nOffice\nimg/joshu/office.png\n");
      writeFileSync(path.join(ctx.desktop, "notes.md"), "notes");
      await ctx.makeApp();
      await ctx.registry.setOnline("pallets", "anyone");
      ctx.files = () => readdirSync(ctx.desktop).filter((f) => f !== "Office.shortcut" && f !== "notes.md").sort();
      ctx.text = (file = "public-app-pallets.shortcut") => readFileSync(path.join(ctx.desktop, file), "utf8");
      ctx.owner = (method, tail, body, headers = { "x-test-owner": "yes" }) => ctx.call(method, `/api/public-apps-owner/pallets${tail}`, body, headers);
      await run(ctx);
      assert.equal(readFileSync(path.join(ctx.desktop, "Office.shortcut"), "utf8"), "module\nOffice\nOffice\nimg/joshu/office.png\n");
      assert.equal(readFileSync(path.join(ctx.desktop, "notes.md"), "utf8"), "notes");
    },
    { fakeOwner: true },
  );
}

test("shortcut: the owner adds it and removes it, and nobody else can", async () => {
  await withDesktop(async (ctx) => {
    for (const method of ["POST", "DELETE"]) {
      assert.equal((await ctx.owner(method, "/desktop", undefined, {})).status, 403, "a shell command of the companion");
      assert.equal((await ctx.owner(method, "/desktop", undefined, { "x-test-owner": "yes", "sec-fetch-site": "same-site" })).status, 403, "a page of a public app");
    }
    assert.deepEqual(ctx.files(), []);
    const added = await ctx.owner("POST", "/desktop");
    assert.deepEqual([added.status, added.body.app.on_desktop], [200, true]);
    assert.deepEqual(ctx.files(), ["public-app-pallets.shortcut"]);
    assert.equal(ctx.text(), PALLETS_SHORTCUT);
    await ctx.owner("POST", "/desktop");
    assert.deepEqual(ctx.files(), ["public-app-pallets.shortcut"], "a second click makes no second shortcut");
    assert.equal((await ctx.call("GET", "/api/public-apps-owner")).body.apps[0].on_desktop, true);
    assert.equal((await ctx.owner("DELETE", "/desktop")).body.app.on_desktop, false);
    assert.deepEqual(ctx.files(), []);
    assert.equal((await ctx.call("POST", "/api/public-apps-owner/nothing/desktop", undefined, { "x-test-owner": "yes" })).status, 404);
  });
});

test("shortcut: a new name and a new icon change it in place, and never bring back one that the owner deleted", async () => {
  await withDesktop(async (ctx) => {
    await ctx.owner("POST", "/desktop");
    await ctx.owner("POST", "/title", { title: "Maya's pallets & more" });
    await ctx.owner("POST", "/icon", { icon: "accessories-calculator" });
    assert.deepEqual(ctx.files(), ["public-app-pallets.shortcut"], "the same file, so the icon keeps its place");
    assert.equal(ctx.text(), "url\nMaya's pallets & more\nhttps://maya-pallets.box.example.com\nimg/desktop/app_icon/accessories-calculator.png\n");
    await ctx.call("POST", "/api/public-apps/pallets/title", { title: "Pallets" });
    assert.match(ctx.text(), /^url\nPallets\n/, "the companion can rename the app, and the shortcut follows");

    rmSync(path.join(ctx.desktop, "public-app-pallets.shortcut"));
    assert.equal((await ctx.owner("POST", "/title", { title: "Boxes" })).body.app.on_desktop, false);
    await ctx.owner("POST", "/icon", { icon: "folder" });
    await ctx.owner("POST", "/offline");
    await ctx.owner("POST", "/online");
    assert.deepEqual(ctx.files(), []);
  });
});

test("shortcut: Take offline removes it, and Put online brings it back with the newest name", async () => {
  await withDesktop(async (ctx) => {
    await ctx.owner("POST", "/desktop");
    assert.equal((await ctx.owner("POST", "/offline")).body.app.on_desktop, false);
    assert.deepEqual(ctx.files(), []);
    const refused = await ctx.owner("POST", "/desktop");
    assert.deepEqual([refused.status, refused.body.reason], [409, "not_online"]);
    await ctx.owner("POST", "/offline"); // a second time changes nothing
    await ctx.owner("POST", "/title", { title: "Boxes" });
    assert.deepEqual(ctx.files(), []);
    assert.equal((await ctx.owner("POST", "/online")).body.app.on_desktop, true);
    assert.match(ctx.text(), /^url\nBoxes\n/);
    assert.equal((await ctx.registry.get("pallets")).shortcutWhenOnline, undefined);

    // The companion takes it offline, makes a preview, and asks the owner to put it online again.
    await ctx.call("POST", "/api/public-apps/pallets/offline");
    assert.deepEqual(ctx.files(), []);
    await ctx.call("POST", "/api/public-apps/pallets/preview-link");
    const open = await ctx.call("POST", "/api/public-apps/pallets/publish", { access: "anyone", session_key: "sms:1" });
    assert.deepEqual(ctx.files(), [], "not before the owner agrees");
    await handleOwnerReply(ctx.store, `YES ${open.body.prompt_id}`, (p) => p.route === "sms");
    assert.equal((await ctx.call("GET", `/api/public-apps/pallets/publish/${open.body.prompt_id}/wait`)).body.online, true);
    assert.deepEqual(ctx.files(), ["public-app-pallets.shortcut"]);

    // Remove from desktop from a page that did not see yet that the app went offline.
    await ctx.owner("POST", "/offline");
    await ctx.owner("DELETE", "/desktop");
    await ctx.owner("POST", "/online");
    assert.deepEqual(ctx.files(), []);

    await ctx.owner("POST", "/desktop");
    await ctx.owner("DELETE", "");
    assert.deepEqual(ctx.files(), [], "Delete removes it too");
  });
});

test("shortcut: a rename and Take offline at the same time leave no shortcut", async () => {
  await withDesktop(async (ctx) => {
    for (let n = 0; n < 15; n++) {
      await ctx.owner("POST", "/online");
      await ctx.owner("POST", "/desktop");
      await Promise.all([ctx.owner("POST", "/title", { title: `Pallets ${n}` }), ctx.owner("POST", "/offline"), ctx.owner("POST", "/icon", { icon: n % 2 ? "folder" : "printer" })]);
      assert.deepEqual(ctx.files(), []);
    }
  });
});

test("shortcut: one that somebody made by hand is the shortcut of the app, and each other one stays as it is", async () => {
  await withDesktop(async (ctx) => {
    const put = (file, text) => writeFileSync(path.join(ctx.desktop, file), text);
    const others = {
      "Subpage.shortcut": "url\nSubpage\nhttps://maya-pallets.box.example.com/orders\nimg/x.png\n",
      "Other.shortcut": "url\nOther\nhttps://maya-pallets.box.example.com.evil.example\nimg/x.png\n",
      "Module.shortcut": "module\nPallets\nhttps://maya-pallets.box.example.com\nimg/x.png\n",
      "Broken.shortcut": "url\nhttps://maya-pallets.box.example.com",
      "Big.shortcut": `url\nBig\nhttps://maya-pallets.box.example.com\n${"x".repeat(5000)}`,
    };
    for (const [file, text] of Object.entries(others)) put(file, text);
    put("Pallet Calculator.shortcut", "url\r\nPallet Calculator\r\nhttps://Maya-Pallets.box.example.com/\r\nimg/joshu-apps/pallet-calculator.png");
    assert.equal((await ctx.call("GET", "/api/public-apps-owner")).body.apps[0].on_desktop, true);
    await ctx.owner("POST", "/desktop");
    assert.equal(ctx.files().length, 6, "no second one");
    await ctx.owner("POST", "/title", { title: "Boxes" });
    assert.equal(ctx.text("Pallet Calculator.shortcut"), "url\nBoxes\nhttps://Maya-Pallets.box.example.com/\nimg/joshu-apps/pallet-calculator.png", "a new name keeps the picture");
    assert.equal((await ctx.owner("DELETE", "/desktop")).body.app.on_desktop, false);
    assert.deepEqual(ctx.files(), Object.keys(others).sort());
    for (const [file, text] of Object.entries(others)) assert.equal(ctx.text(file), text);
  });
});

test("shortcut: a file name that is in use, and symbolic links, are left alone", async () => {
  await withDesktop(async (ctx) => {
    const outside = path.join(ctx.desktop, "..", "outside");
    writeFileSync(outside, PALLETS_SHORTCUT);
    symlinkSync(outside, path.join(ctx.desktop, "public-app-pallets.shortcut"));
    symlinkSync(path.join(ctx.desktop, "..", "missing"), path.join(ctx.desktop, "public-app-pallets-2.shortcut"));
    mkdirSync(path.join(ctx.desktop, "public-app-pallets-3.shortcut"));
    assert.equal((await ctx.call("GET", "/api/public-apps-owner")).body.apps[0].on_desktop, false, "a link is not a shortcut of the box");
    assert.equal((await ctx.owner("POST", "/desktop")).body.app.on_desktop, true);
    assert.equal(ctx.text("public-app-pallets-4.shortcut"), PALLETS_SHORTCUT);
    await ctx.owner("POST", "/title", { title: "Boxes" });
    await ctx.owner("DELETE", "/desktop");
    assert.equal(readFileSync(outside, "utf8"), PALLETS_SHORTCUT);
    assert.equal(existsSync(path.join(ctx.desktop, "..", "missing")), false);
    assert.deepEqual(ctx.files(), ["public-app-pallets-2.shortcut", "public-app-pallets-3.shortcut", "public-app-pallets.shortcut"]);

    // The Desktop folder itself is a link to another folder.
    const away = `${ctx.desktop}-away`;
    renameSync(ctx.desktop, away);
    symlinkSync(away, ctx.desktop);
    const refused = await ctx.owner("POST", "/desktop");
    assert.deepEqual([refused.status, refused.body.reason], [503, "no_desktop"]);
    rmSync(ctx.desktop);
    assert.equal((await ctx.owner("POST", "/desktop")).status, 503, "no Desktop folder");
    assert.equal((await ctx.owner("POST", "/offline")).status, 200, "the other buttons work without a desktop");
    renameSync(away, ctx.desktop);
  });
});

test("shortcut: a name with odd characters stays one line and holds no HTML", async () => {
  await withDesktop(async (ctx) => {
    await ctx.owner("POST", "/desktop");
    const label = async (title) => {
      assert.equal((await ctx.owner("POST", "/title", { title })).status, 200, title);
      const lines = ctx.text().split("\n");
      assert.deepEqual([lines.length, lines[0], lines[2]], [5, "url", "https://maya-pallets.box.example.com"], title);
      return lines[1];
    };
    assert.equal(await label("A\r\nhttps://evil.example\u2028b"), "A https://evil.example b");
    assert.equal(await label("../../etc/passwd"), "../../etc/passwd");
    assert.equal(await label("<img src=x onerror=alert(1)>"), "img src=x onerror=alert(1)");
    // The desktop reads the title of a window as text and can write it as HTML again.
    assert.equal(await label("&lt;b&gt; &#60;i &amp;lt;"), "& lt;b& gt; & #60;i & amp;lt;");
    assert.equal(await label("R&D “Übersicht” 📦"), "R&D “Übersicht” 📦");
    assert.equal(await label("<>"), "pallets");
    assert.deepEqual(ctx.files(), ["public-app-pallets.shortcut"]);
  });
  // A public app with the name of a Joshu app.
  await withDesktop(async (ctx) => {
    await ctx.makeApp("office");
    await ctx.registry.setOnline("office", "anyone");
    const at = (method) => ctx.call(method, "/api/public-apps-owner/office/desktop", undefined, { "x-test-owner": "yes" });
    await at("POST");
    assert.deepEqual(ctx.files(), ["public-app-office.shortcut"]);
    await at("DELETE");
    assert.deepEqual(ctx.files(), []);
  });
});

// ---- health ----

test("health: the entry public_apps names why public apps are not available", async () => {
  const status = (host, apps = {}) => ({ version: 1, updatedAt: "", pid: 1, host: { checkedAt: "", ...host }, apps });
  assert.deepEqual(publicAppsCapability(status({ ok: true }), 2), { ok: true });
  const failed = publicAppsCapability(status({ ok: false, reason: "The host cannot build an app sandbox: unshare failed: Operation not permitted" }), 0);
  assert.equal(failed.ok, false);
  assert.match(failed.reason, /public apps are not available: The host cannot build an app sandbox/);
  assert.equal(publicAppsCapability(null, 1).ok, false);
  assert.equal(publicAppsCapability(null, 0).ok, true, "a box without a public app and without the service is not broken");
  assert.match(publicAppsCapability(status({ ok: true }, { pallets: { failing: true } }), 1).note, /pallets/);
});

let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${name}\n${error.stack ?? error}`);
  }
}
rmSync(tmp, { recursive: true, force: true });
if (failed) {
  console.error(`\n${failed} of ${tests.length} tests failed`);
  process.exit(1);
}
console.log(`\nall ${tests.length} tests passed`);
