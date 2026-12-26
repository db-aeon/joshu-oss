#!/usr/bin/env npx tsx
/**
 * Tests: the desktop-session gate of the jChat relay socket (change jchat-full-chat, spec owner-web-chat,
 * "Only the signed-in owner reaches the jChat relay"). ArozOS checkLogin is faked with a local server.
 *
 * Usage: npm run test:jchat-socket-gate
 */
import assert from "node:assert/strict";
import http from "node:http";
import { hasSignedInDesktopCookie, verifyArozosDesktopSocket } from "../src/httpLocalhost.ts";

const aroz = http.createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  res.end(String(req.headers.cookie ?? "").includes("session=good") ? "true" : "false");
});
await new Promise((r) => aroz.listen(0, "127.0.0.1", r));
process.env.PUBLIC_AROZ_PORT = String(aroz.address().port);
process.env.CUSTOMER_DOMAIN = "box.example.com";

const upgrade = (headers, remote = "127.0.0.1") => ({
  headers: { "x-forwarded-for": "203.0.113.9", ...headers },
  socket: { remoteAddress: remote },
});
const browser = { host: "box.example.com", origin: "https://box.example.com", cookie: "session=good; x=1" };

assert.equal(await verifyArozosDesktopSocket(upgrade(browser)), true, "signed-in owner, same origin");
assert.equal(await verifyArozosDesktopSocket(upgrade({ ...browser, cookie: "session=bad; x=1" })), false, "cookie that ArozOS refuses");
assert.equal(await verifyArozosDesktopSocket(upgrade({ ...browser, origin: "https://evil.example" })), false, "cross-site WebSocket");
assert.equal(await verifyArozosDesktopSocket(upgrade({ ...browser, origin: undefined })), false, "no Origin");
assert.equal(await verifyArozosDesktopSocket(upgrade({ ...browser, host: "other.example.com", origin: "https://other.example.com" })), false, "other host");
assert.equal(await verifyArozosDesktopSocket(upgrade({ ...browser, cookie: undefined })), false, "no cookie");
assert.equal(
  await verifyArozosDesktopSocket({ headers: { host: "127.0.0.1:8788" }, socket: { remoteAddress: "127.0.0.1" } }),
  true,
  "direct localhost client (tests, local tools)",
);
assert.equal(await hasSignedInDesktopCookie({ headers: { host: "127.0.0.1:8788" } }), false, "a shell command on the box is not the owner");
assert.equal(await hasSignedInDesktopCookie(upgrade(browser)), true);
assert.equal(await hasSignedInDesktopCookie(upgrade({ cookie: "session=bad; x=1" })), false);
aroz.close();
console.log("test-jchat-socket-gate: ok");
