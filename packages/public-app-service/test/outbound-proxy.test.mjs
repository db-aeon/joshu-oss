import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { createOutboundProxy, isBoxHostname, isRefusedAddress, resolveTarget } from "../dist/outboundProxy.js";

const box = { desktopHostname: "maya.box.example.com", appsDomain: "apps.example.org", appHostnames: ["maya-pallets.pub.example.com"] };
const deps = (lookup) => ({ boxHostnames: () => box, lookup });

test("loopback, private, link-local, and reserved addresses are refused", () => {
  for (const ip of ["127.0.0.1", "127.9.9.9", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255", "::1", "::", "fe80::1", "fc00::1", "fd12::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "64:ff9b::7f00:1", "not-an-ip", ""]) {
    assert.equal(isRefusedAddress(ip), true, ip);
  }
  for (const ip of ["93.184.216.34", "8.8.8.8", "172.32.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) assert.equal(isRefusedAddress(ip), false, ip);
});

test("the hostnames of the box are refused by name", () => {
  for (const host of ["maya.box.example.com", "MAYA.box.example.com.", "maya-pallets.pub.example.com", "apps.example.org", "x.apps.example.org"]) assert.equal(isBoxHostname(host, box), true, host);
  for (const host of ["example.com", "other.box.example.com", "notapps.example.org"]) assert.equal(isBoxHostname(host, box), false, host);
  assert.equal(isBoxHostname("anything.example.com", { desktopHostname: "", appsDomain: "", appHostnames: [] }), false);
});

test("the proxy connects to the address that it checked", async () => {
  assert.deepEqual(await resolveTarget("api.example.com", 443, deps(async () => ["93.184.216.34", "93.184.216.35"])), { ok: true, address: "93.184.216.34", port: 443 });
  const cases = [
    ["localhost", 8788, async () => ["127.0.0.1"], 403],
    ["rebind.example.com", 443, async () => ["93.184.216.34", "10.0.0.5"], 403],
    ["169.254.169.254", 80, undefined, 403],
    ["[::1]", 8788, undefined, 403],
    ["maya.box.example.com", 443, async () => ["93.184.216.34"], 403],
    ["smtp.example.com", 25, async () => ["93.184.216.34"], 403],
    ["smtp.example.com", 587, async () => ["93.184.216.34"], 403],
    ["nowhere.example.com", 443, async () => { throw new Error("ENOTFOUND"); }, 502],
    ["empty.example.com", 443, async () => [], 502],
    ["", 443, undefined, 400],
    ["api.example.com", 70000, undefined, 400],
  ];
  for (const [host, port, lookup, status] of cases) {
    const target = await resolveTarget(host, port, deps(lookup));
    assert.equal(target.ok, false, `${host}:${port}`);
    assert.equal(target.status, status, `${host}:${port}`);
  }
});

let dir;
let proxy;
let local;
let sock;
let localPort;
const refusals = [];

before(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), "pa-px-"));
  sock = path.join(dir, "out.sock");
  local = http.createServer((_req, res) => res.end("a service of the box"));
  await new Promise((resolve) => local.listen(0, "127.0.0.1", resolve));
  localPort = local.address().port;
  proxy = createOutboundProxy({ boxHostnames: () => box, log: (line) => refusals.push(line) });
  await new Promise((resolve) => proxy.listen(sock, resolve));
});

after(() => {
  proxy.close();
  local.close();
  rmSync(dir, { recursive: true, force: true });
});

function raw(text, socketPath = sock) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ path: socketPath });
    let out = "";
    socket.on("connect", () => socket.write(text));
    socket.on("data", (d) => (out += d.toString()));
    socket.on("close", () => resolve(out));
    socket.on("error", reject);
    socket.setTimeout(5000, () => socket.destroy());
  });
}

test("a public app cannot reach a service of the box through the proxy", async () => {
  const get = await raw(`GET http://127.0.0.1:${localPort}/ HTTP/1.1\r\nHost: 127.0.0.1:${localPort}\r\nConnection: close\r\n\r\n`);
  assert.match(get, /^HTTP\/1\.1 403 /);
  assert.ok(!get.includes("a service of the box"));
  const connect = await raw(`CONNECT 127.0.0.1:${localPort} HTTP/1.1\r\nHost: 127.0.0.1:${localPort}\r\n\r\n`);
  assert.match(connect, /^HTTP\/1\.1 403 /);
  const byName = await raw(`CONNECT localhost:${localPort} HTTP/1.1\r\nHost: localhost\r\n\r\n`);
  assert.match(byName, /^HTTP\/1\.1 403 /);
  const metadata = await raw("GET http://169.254.169.254/latest/meta-data/ HTTP/1.1\r\nHost: 169.254.169.254\r\nConnection: close\r\n\r\n");
  assert.match(metadata, /^HTTP\/1\.1 403 /);
  assert.ok(refusals.length >= 4, "each refusal is in the log");
});

test("the proxy takes only absolute http URLs and CONNECT", async () => {
  assert.match(await raw("GET /etc/passwd HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n"), /^HTTP\/1\.1 400 /);
  assert.match(await raw("GET ftp://example.com/ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n"), /^HTTP\/1\.1 400 /);
});

test("the address check runs on the result of the lookup", async () => {
  const proxyWithLookup = createOutboundProxy({ boxHostnames: () => box, lookup: async () => ["127.0.0.1"] });
  const lookupSock = path.join(dir, "lookup.sock");
  await new Promise((resolve) => proxyWithLookup.listen(lookupSock, resolve));
  const out = await raw(`GET http://public.example.com:${localPort}/ HTTP/1.1\r\nHost: public.example.com\r\nConnection: close\r\n\r\n`, lookupSock);
  proxyWithLookup.close();
  assert.match(out, /^HTTP\/1\.1 403 /);
});

test("the proxy passes a request and a CONNECT on to an allowed address", async () => {
  // The local test server stands in for a public address, so the address check is replaced here.
  const passing = createOutboundProxy({ boxHostnames: () => box, lookup: async () => ["127.0.0.1"], isRefused: () => false });
  const passSock = path.join(dir, "pass.sock");
  await new Promise((resolve) => passing.listen(passSock, resolve));
  const get = await raw(`GET http://public.example.com:${localPort}/x?y=1 HTTP/1.1\r\nHost: public.example.com\r\nProxy-Authorization: Basic abc\r\nConnection: close\r\n\r\n`, passSock);
  assert.match(get, /^HTTP\/1\.1 200 /);
  assert.ok(get.includes("a service of the box"));
  const tunnel = await new Promise((resolve) => {
    const socket = net.connect({ path: passSock });
    let text = "";
    socket.on("connect", () => socket.write(`CONNECT public.example.com:${localPort} HTTP/1.1\r\nHost: public.example.com\r\n\r\n`));
    socket.on("data", (d) => {
      const first = text === "";
      text += d.toString();
      if (first) socket.write("GET / HTTP/1.0\r\n\r\n");
    });
    socket.on("close", () => resolve(text));
  });
  passing.close();
  assert.match(tunnel, /^HTTP\/1\.1 200 Connection Established/);
  assert.ok(tunnel.includes("a service of the box"));
});
