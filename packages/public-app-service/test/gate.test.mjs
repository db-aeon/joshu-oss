import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { CookieSigner, loadGateKey, parseCookies, withoutGateCookies } from "../dist/cookies.js";
import { Gate, REQUEST_LIMIT, WRONG_PASSCODES, createGateServer, safeNext, visitorKey } from "../dist/gate.js";
import { hashPasscode, hashToken } from "../dist/shared/index.js";
import { VisitorCounter } from "../dist/visitors.js";

const HOST = "maya-pallets.pub.example.com";
const PASSCODE = "cedar-harbor-417";
const TOKEN = "preview-token-1";

let dir;
let appsRoot;
let appServer;
let gateServer;
let gatePort;
let now = Date.parse("2026-12-20T12:00:00Z");
let app;
let failing = false;
const seen = [];
const counted = [];
const sockets = [];

function baseApp(extra) {
  return { name: "pallets", uid: 20000, hostname: HOST, previewLinks: [], restartNonce: 0, createdAt: "2026-12-20T00:00:00Z", ...extra };
}

before(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), "pa-gt-"));
  appsRoot = path.join(dir, "a");
  mkdirSync(path.join(appsRoot, "pallets", "run"), { recursive: true });
  appServer = http.createServer((req, res) => {
    seen.push({ url: req.url, method: req.method, headers: req.headers });
    res.setHeader("set-cookie", "session=app1; Path=/");
    res.end(`app saw ${req.method} ${req.url}`);
  });
  appServer.on("upgrade", (req, socket) => {
    seen.push({ url: req.url, upgrade: true, headers: req.headers });
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
    socket.on("data", (d) => socket.write(`echo:${d}`));
    sockets.push(socket);
  });
  await new Promise((resolve) => appServer.listen(path.join(appsRoot, "pallets", "run", "in.sock"), resolve));
  const gate = new Gate({
    registry: () => ({ version: 1, nextUid: 20001, apps: app ? [app] : [], openDeletes: [] }),
    appsRoot,
    signer: new CookieSigner(loadGateKey(path.join(dir, "state", "gate-key"))),
    isFailing: () => failing,
    countVisitor: (name, visitor) => counted.push(`${name} ${visitor}`),
    now: () => now,
    checkSocketOwner: false,
  });
  gateServer = createGateServer(gate);
  await new Promise((resolve) => gateServer.listen(0, "127.0.0.1", resolve));
  gatePort = gateServer.address().port;
});

after(() => {
  for (const s of sockets) s.destroy();
  gateServer.close();
  gateServer.closeAllConnections();
  appServer.close();
  appServer.closeAllConnections();
  rmSync(dir, { recursive: true, force: true });
});

let visitorN = 0;
/** One request to the gate. Each call is a new visitor unless `ip` is given. */
function ask(pathname, { method = "GET", host = HOST, cookie, body, ip, headers = {} } = {}) {
  visitorN += 1;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: gatePort,
        path: pathname,
        method,
        headers: {
          host,
          "cf-connecting-ip": ip ?? `198.51.100.${visitorN % 250}`,
          ...(cookie ? { cookie } : {}),
          ...(body ? { "content-type": "application/x-www-form-urlencoded", "content-length": Buffer.byteLength(body) } : {}),
          ...headers,
        },
      },
      (res) => {
        let text = "";
        res.on("data", (d) => (text += d));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

const cookieOf = (res) => String(res.headers["set-cookie"]?.[0] ?? "").split(";")[0];

test("an unknown hostname and an offline public app give the same page, and the app gets no request", async () => {
  app = baseApp({ state: "offline", access: "anyone" });
  seen.length = 0;
  const offline = await ask("/");
  const unknown = await ask("/", { host: "nobody-nothing.pub.example.com" });
  assert.equal(offline.status, 404);
  assert.match(offline.text, /This app is not available/);
  assert.equal(unknown.status, 404);
  assert.equal(unknown.text, offline.text);
  assert.equal(seen.length, 0);
});

test("a public app in preview opens only with a live preview link", async () => {
  app = baseApp({ state: "preview", previewLinks: [{ tokenHash: hashToken(TOKEN), expiresAt: new Date(now + 3_600_000).toISOString() }] });
  seen.length = 0;
  assert.equal((await ask("/")).status, 404);
  assert.equal((await ask("/?__joshu_preview=wrong")).status, 404);
  const first = await ask(`/calc?size=2&__joshu_preview=${TOKEN}`);
  assert.equal(first.status, 302);
  assert.equal(first.headers.location, "/calc?size=2", "the token leaves the address");
  const cookie = cookieOf(first);
  assert.match(String(first.headers["set-cookie"][0]), /Secure; HttpOnly; SameSite=None; Partitioned/);
  assert.equal(seen.length, 0);
  const opened = await ask("/calc?size=2", { cookie });
  assert.equal(opened.status, 200);
  assert.equal(opened.text, "app saw GET /calc?size=2");
  // After the preview link ends, the cookie opens nothing.
  now += 2 * 3_600_000;
  assert.equal((await ask("/calc", { cookie })).status, 404);
  assert.equal((await ask(`/?__joshu_preview=${TOKEN}`)).status, 404);
  now -= 2 * 3_600_000;
});

test("an online public app for anyone passes each request on, without the cookies of the gate and with the address of the visitor", async () => {
  app = baseApp({ state: "online", access: "anyone" });
  seen.length = 0;
  counted.length = 0;
  const res = await ask("/api/rate?x=1", { method: "POST", body: "weight=10", cookie: "session=app1; __joshu_pc=abc.def; theme=dark", ip: "203.0.113.9", headers: { "x-forwarded-for": "10.0.0.1, 127.0.0.1", "x-real-ip": "10.0.0.1" } });
  assert.equal(res.status, 200);
  assert.equal(res.text, "app saw POST /api/rate?x=1");
  assert.equal(res.headers["set-cookie"][0], "session=app1; Path=/", "a cookie of the app passes back");
  const got = seen[0].headers;
  assert.equal(got.cookie, "session=app1; theme=dark");
  assert.equal(got["x-forwarded-for"], "203.0.113.9");
  assert.equal(got["x-real-ip"], undefined);
  assert.equal(got["x-forwarded-host"], HOST);
  assert.equal(got.host, HOST);
  assert.deepEqual(counted, ["pallets 203.0.113.9"]);
  assert.equal((await ask("/__joshu/passcode")).status, 404, "the gate keeps its path prefix");
});

test("an online public app without a setting of who gets in opens for nobody", async () => {
  app = baseApp({ state: "online" });
  assert.equal((await ask("/")).status, 404);
  app = baseApp({ state: "online", access: "passcode" });
  assert.equal((await ask("/")).status, 404, "access passcode without a passcode");
});

test("the app passcode opens the public app for 30 days, and a new app passcode ends the cookie", async () => {
  app = baseApp({ state: "online", access: "passcode", passcode: { ...hashPasscode(PASSCODE), version: 1 } });
  seen.length = 0;
  const page = await ask("/calc?size=2");
  assert.equal(page.status, 401);
  assert.match(page.text, /name="passcode"/);
  assert.match(page.text, /name="next" value="\/calc\?size=2"/);
  assert.ok(!page.text.includes("Maya") && !page.text.includes("pallets"), "the page names no owner and no app");
  assert.equal(seen.length, 0);

  const wrong = await ask("/__joshu/passcode", { method: "POST", body: "passcode=cedar-harbor-000&next=/calc" });
  assert.equal(wrong.status, 401);
  assert.match(wrong.text, /not right/);
  assert.equal(wrong.headers["set-cookie"], undefined);

  const right = await ask("/__joshu/passcode", { method: "POST", body: `passcode=${encodeURIComponent(" Cedar Harbor 417 ")}&next=${encodeURIComponent("/calc?size=2")}` });
  assert.equal(right.status, 303);
  assert.equal(right.headers.location, "/calc?size=2");
  assert.match(String(right.headers["set-cookie"][0]), /^__joshu_pc=.*Max-Age=2592000; Secure; HttpOnly; SameSite=None; Partitioned$/);
  const cookie = cookieOf(right);

  const opened = await ask("/calc?size=2", { cookie: `${cookie}; session=app1` });
  assert.equal(opened.status, 200);
  assert.equal(seen.at(-1).headers.cookie, "session=app1");

  const forged = await ask("/", { cookie: `${cookie.slice(0, -3)}abc` });
  assert.equal(forged.status, 401);

  now += 24 * 3_600_000;
  assert.equal((await ask("/", { cookie })).status, 200, "the next day the public app opens without the passcode page");
  now += 30 * 24 * 3_600_000;
  assert.equal((await ask("/", { cookie })).status, 401, "after 30 days the page asks again");
  now -= 31 * 24 * 3_600_000;

  app = baseApp({ state: "online", access: "passcode", passcode: { ...hashPasscode("lemon-otter-222"), version: 2 } });
  assert.equal((await ask("/", { cookie })).status, 401, "a new app passcode ends the old cookie");

  const elsewhere = await ask("/__joshu/passcode", { method: "POST", body: `passcode=lemon-otter-222&next=${encodeURIComponent("//evil.example.com/")}` });
  assert.equal(elsewhere.headers.location, "/", "the next place is never another website");
});

test("ten wrong app passcodes block the visitor for ten minutes, and other visitors still get in", async () => {
  app = baseApp({ state: "online", access: "passcode", passcode: { ...hashPasscode(PASSCODE), version: 1 } });
  const ip = "203.0.113.77";
  for (let i = 0; i < WRONG_PASSCODES.limit - 1; i += 1) {
    assert.equal((await ask("/__joshu/passcode", { method: "POST", body: "passcode=wrong", ip })).status, 401);
  }
  const tenth = await ask("/__joshu/passcode", { method: "POST", body: "passcode=wrong", ip });
  assert.equal(tenth.status, 429);
  assert.match(tenth.text, /Wait 10 minutes/);
  const blocked = await ask("/__joshu/passcode", { method: "POST", body: `passcode=${PASSCODE}`, ip });
  assert.equal(blocked.status, 429, "the right passcode is refused too while the block lasts");
  assert.equal((await ask("/__joshu/passcode", { method: "POST", body: `passcode=${PASSCODE}`, ip: "203.0.113.78" })).status, 303);
  now += WRONG_PASSCODES.blockMs + 1000;
  assert.equal((await ask("/__joshu/passcode", { method: "POST", body: `passcode=${PASSCODE}`, ip })).status, 303);
  now -= WRONG_PASSCODES.blockMs + 1000;
});

test("tries at the same moment do not pass the limit of ten", async () => {
  app = baseApp({ state: "online", access: "passcode", passcode: { ...hashPasscode(PASSCODE), version: 1 } });
  const tries = await Promise.all(Array.from({ length: 30 }, () => ask("/__joshu/passcode", { method: "POST", body: "passcode=wrong", ip: "203.0.113.90" })));
  assert.equal(tries.filter((t) => t.status === 429).length >= 20, true);
  assert.equal((await ask("/__joshu/passcode", { method: "POST", body: `passcode=${PASSCODE}`, ip: "203.0.113.90" })).status, 429);
});

test("the right app passcode at the tenth try opens the app", async () => {
  app = baseApp({ state: "online", access: "passcode", passcode: { ...hashPasscode(PASSCODE), version: 1 } });
  const ip = "203.0.113.91";
  for (let i = 0; i < WRONG_PASSCODES.limit - 1; i += 1) await ask("/__joshu/passcode", { method: "POST", body: "passcode=wrong", ip });
  assert.equal((await ask("/__joshu/passcode", { method: "POST", body: `passcode=${PASSCODE}`, ip })).status, 303);
  assert.equal((await ask("/__joshu/passcode", { method: "POST", body: "passcode=wrong", ip })).status, 401, "the count starts again");
});

test("one IPv6 network is one visitor for the limits, and the app still gets the full address", async () => {
  assert.equal(visitorKey("2001:db8:1:2::5"), "2001:db8:1:2::/64");
  assert.equal(visitorKey("2001:0DB8:0001:0002:aaaa:bbbb:cccc:dddd"), "2001:db8:1:2::/64");
  assert.equal(visitorKey("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(visitorKey("::1"), "0:0:0:0::/64");
  assert.equal(visitorKey("::ffff:203.0.113.9"), "203.0.113.9");
  assert.equal(visitorKey("203.0.113.9"), "203.0.113.9");
  assert.equal(visitorKey("unknown"), "unknown");

  app = baseApp({ state: "online", access: "passcode", passcode: { ...hashPasscode(PASSCODE), version: 1 } });
  const post = (body, ip) => ask("/__joshu/passcode", { method: "POST", body, ip });
  for (let i = 1; i <= WRONG_PASSCODES.limit; i += 1) await post("passcode=wrong", `2001:db8:1:2::${i}`);
  assert.equal((await post(`passcode=${PASSCODE}`, "2001:db8:1:2:9::9")).status, 429, "a new address of the same network stays blocked");
  assert.equal((await post(`passcode=${PASSCODE}`, "2001:db8:1:3::1")).status, 303, "another network gets in");

  app = baseApp({ state: "online", access: "anyone" });
  seen.length = 0;
  await ask("/", { ip: "2001:db8:1:4::7" });
  assert.equal(seen[0].headers["x-forwarded-for"], "2001:db8:1:4::7");
});

test("a visitor over the request limit gets 429, and another visitor does not", async () => {
  app = baseApp({ state: "online", access: "anyone" });
  now += 120_000; // a fresh window
  const ip = "203.0.113.50";
  for (let i = 0; i < REQUEST_LIMIT.limit; i += 1) assert.equal((await ask("/", { ip })).status, 200);
  seen.length = 0;
  const over = await ask("/", { ip });
  assert.equal(over.status, 429);
  assert.ok(Number(over.headers["retry-after"]) >= 1);
  assert.equal(seen.length, 0);
  assert.equal((await ask("/", { ip: "203.0.113.51" })).status, 200);
});

test("a WebSocket connection passes the same decision and then carries bytes both ways", async () => {
  const connect = (cookie) =>
    new Promise((resolve) => {
      const socket = net.connect({ host: "127.0.0.1", port: gatePort });
      let text = "";
      socket.on("connect", () =>
        socket.write(`GET /ws HTTP/1.1\r\nHost: ${HOST}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: abc\r\nCF-Connecting-IP: 203.0.113.60\r\n${cookie ? `Cookie: ${cookie}\r\n` : ""}\r\n`),
      );
      socket.on("data", (d) => {
        const first = text === "";
        text += d.toString();
        if (first && text.startsWith("HTTP/1.1 101")) socket.write("ping");
        if (text.includes("echo:ping")) socket.destroy();
      });
      socket.on("close", () => resolve(text));
    });
  app = baseApp({ state: "online", access: "anyone" });
  seen.length = 0;
  const open = await connect("__joshu_pc=a.b; session=app1");
  assert.match(open, /^HTTP\/1\.1 101 /);
  assert.ok(open.includes("echo:ping"));
  assert.equal(seen[0].headers.cookie, "session=app1");
  assert.equal(seen[0].headers.upgrade, "websocket");
  app = baseApp({ state: "online", access: "passcode", passcode: { ...hashPasscode(PASSCODE), version: 1 } });
  assert.match(await connect(), /^HTTP\/1\.1 401 /);
  app = baseApp({ state: "offline" });
  assert.match(await connect(), /^HTTP\/1\.1 404 /);
});

test("a public app that does not answer gives the wait page, and a failing public app gives the not available page", async () => {
  app = { ...baseApp({ state: "online", access: "anyone" }), name: "quotes", hostname: "maya-quotes.pub.example.com" };
  const waiting = await ask("/", { host: "maya-quotes.pub.example.com" });
  assert.equal(waiting.status, 503);
  assert.match(waiting.text, /starting/);
  assert.match(waiting.text, /http-equiv="refresh"/);
  failing = true;
  const failed = await ask("/", { host: "maya-quotes.pub.example.com" });
  assert.equal(failed.status, 404);
  assert.match(failed.text, /This app is not available/);
  failing = false;
});

test("cookie helpers", () => {
  assert.deepEqual(parseCookies("a=1; __joshu_pc=x.y; b=2=3"), { a: "1", __joshu_pc: "x.y", b: "2=3" });
  assert.equal(withoutGateCookies("__joshu_pc=x; __joshu_pv=y"), undefined);
  assert.equal(withoutGateCookies(undefined), undefined);
  const signer = new CookieSigner(Buffer.alloc(32, 1));
  const other = new CookieSigner(Buffer.alloc(32, 2));
  const cookie = signer.sign({ a: "pallets", v: 1 });
  assert.deepEqual(signer.verify(cookie), { a: "pallets", v: 1 });
  assert.equal(other.verify(cookie), null);
  assert.equal(signer.verify("garbage"), null);
  assert.equal(signer.verify(undefined), null);
  for (const bad of ["//evil.example.com", "https://evil.example.com", "/\\evil", "", null, "/__joshu/passcode", "/a\r\nSet-Cookie: x=1"]) assert.equal(safeNext(bad), "/", String(bad));
  assert.equal(safeNext("/calc?size=2"), "/calc?size=2");
});

test("visitor counts hold one count for each visitor and day, and the file holds no address", async () => {
  const { readFileSync } = await import("node:fs");
  const file = path.join(dir, "state", "visitors.json");
  let t = new Date(2026, 11, 20, 12).getTime();
  const counter = new VisitorCounter(file, () => t);
  counter.count("pallets", "203.0.113.9");
  counter.count("pallets", "203.0.113.9");
  counter.count("pallets", "203.0.113.10");
  counter.count("quotes", "203.0.113.9");
  assert.equal(counter.today("pallets"), 2);
  assert.equal(counter.today("quotes"), 1);
  t += 24 * 3_600_000;
  assert.equal(counter.today("pallets"), 0);
  counter.count("pallets", "203.0.113.9");
  assert.equal(counter.today("pallets"), 1);
  counter.flush();
  const text = readFileSync(file, "utf8");
  assert.ok(!text.includes("203.0.113"));
  assert.deepEqual(JSON.parse(text).days, { "2026-12-20": { pallets: 2, quotes: 1 }, "2026-12-21": { pallets: 1 } });
  assert.equal(new VisitorCounter(file, () => t).today("pallets"), 1, "the counts stay after a restart of the service");
});
