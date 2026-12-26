/**
 * The outbound proxy of a public app (change public-apps, design.md, D3; spec public-app-isolation,
 * "A public app reaches the internet only through the outbound proxy").
 *
 * An app sandbox has no route to a network. The bridge in the app sandbox passes each connection to
 * `127.0.0.1:3128` on to the Unix socket `out.sock`, and this proxy listens there. It handles HTTP
 * requests and `CONNECT`, so a public app reaches other services over HTTP and HTTPS only.
 *
 * The proxy resolves each hostname on the box and connects to the address that it checked. It refuses
 * loopback, private, and link-local addresses and the hostnames of the box, so a public app cannot
 * reach a service of the box or of the network of the host through the proxy.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";

const refusedAddresses = new net.BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  refusedAddresses.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["64:ff9b::", 96],
  ["2001:db8::", 32],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  refusedAddresses.addSubnet(network, prefix, "ipv6");
}

/** Mail ports. A public app sends no mail from the address of the box. */
const REFUSED_PORTS = new Set([25, 465, 587, 2525]);

/**
 * True for an address that a public app must not reach: loopback, private, link-local, multicast,
 * reserved, or not an address at all. An IPv4 address inside an IPv6 address is checked as IPv4.
 */
export function isRefusedAddress(address: string): boolean {
  const ip = address.trim().toLowerCase();
  const family = net.isIP(ip);
  if (family === 0) return true;
  if (family === 4) return refusedAddresses.check(ip, "ipv4");
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (mapped) return isRefusedAddress(mapped[1] as string);
  return refusedAddresses.check(ip, "ipv6");
}

export type BoxHostnames = {
  desktopHostname: string;
  appsDomain: string;
  /** The hostname of each public app of the box. */
  appHostnames: string[];
};

/** True when `hostname` is the desktop hostname, a public app hostname, or a name under the apps domain. */
export function isBoxHostname(hostname: string, box: BoxHostnames): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return false;
  if (box.desktopHostname && host === box.desktopHostname) return true;
  if (box.appHostnames.includes(host)) return true;
  return Boolean(box.appsDomain) && (host === box.appsDomain || host.endsWith(`.${box.appsDomain}`));
}

export type ProxyDeps = {
  boxHostnames: () => BoxHostnames;
  /** The addresses of a hostname. Tests replace it. */
  lookup?: (hostname: string) => Promise<string[]>;
  /** The address check. Only a test replaces it, to stand a local test server in for a public address. */
  isRefused?: (address: string) => boolean;
  log?: (line: string) => void;
  connectTimeoutMs?: number;
};

export type Target = { ok: true; address: string; port: number } | { ok: false; status: number; reason: string };

async function systemLookup(hostname: string): Promise<string[]> {
  return (await dnsLookup(hostname, { all: true })).map((entry) => entry.address);
}

/**
 * The address to connect to for `hostname:port`, or the refusal. A name with one refused address is
 * refused as a whole, so a name with a public and a private address gives no way in.
 */
export async function resolveTarget(hostname: string, port: number, deps: ProxyDeps): Promise<Target> {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, status: 400, reason: "The request names no host and port." };
  if (REFUSED_PORTS.has(port)) return { ok: false, status: 403, reason: "A public app cannot connect to a mail port." };
  if (isBoxHostname(host, deps.boxHostnames())) return { ok: false, status: 403, reason: "A public app cannot call the box." };
  let addresses: string[];
  if (net.isIP(host)) {
    addresses = [host];
  } else {
    try {
      addresses = await (deps.lookup ?? systemLookup)(host);
    } catch {
      return { ok: false, status: 502, reason: "The hostname has no address." };
    }
  }
  const first = addresses[0];
  if (!first) return { ok: false, status: 502, reason: "The hostname has no address." };
  if (addresses.some(deps.isRefused ?? isRefusedAddress)) return { ok: false, status: 403, reason: "A public app cannot call a local or private address." };
  return { ok: true, address: first, port };
}

function splitHostPort(authority: string): { host: string; port: number } {
  const match = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(authority.trim());
  return match ? { host: match[1] as string, port: Number(match[2]) } : { host: "", port: 0 };
}

const HOP_HEADERS = new Set(["proxy-connection", "proxy-authorization", "proxy-authenticate", "connection", "keep-alive", "te", "trailer", "upgrade"]);

/** One outbound proxy. The caller makes one for each public app and lets it listen on `out.sock`. */
export function createOutboundProxy(deps: ProxyDeps): http.Server {
  const log = deps.log ?? (() => undefined);
  const connectTimeoutMs = deps.connectTimeoutMs ?? 10_000;
  const server = http.createServer();

  server.on("request", (req, res) => {
    void (async () => {
      let url: URL;
      try {
        url = new URL(req.url ?? "");
      } catch {
        res.writeHead(400, { "content-type": "text/plain" }).end("The proxy takes an absolute http URL or CONNECT.\n");
        return;
      }
      if (url.protocol !== "http:") {
        res.writeHead(400, { "content-type": "text/plain" }).end("The proxy takes http URLs and CONNECT for https.\n");
        return;
      }
      const target = await resolveTarget(url.hostname, Number(url.port || 80), deps);
      if (!target.ok) {
        log(`refused ${req.method} http://${url.host} (${target.reason})`);
        res.writeHead(target.status, { "content-type": "text/plain" }).end(`${target.reason}\n`);
        return;
      }
      const headers: http.OutgoingHttpHeaders = {};
      for (const [name, value] of Object.entries(req.headers)) if (!HOP_HEADERS.has(name) && value !== undefined) headers[name] = value;
      headers.host = url.host;
      const upstream = http.request(
        { host: target.address, port: target.port, method: req.method, path: `${url.pathname}${url.search}`, headers, timeout: connectTimeoutMs },
        (answer) => {
          res.writeHead(answer.statusCode ?? 502, answer.headers);
          answer.pipe(res);
        },
      );
      upstream.on("timeout", () => upstream.destroy(new Error("timeout")));
      upstream.on("error", () => {
        if (res.headersSent) res.destroy();
        else res.writeHead(502, { "content-type": "text/plain" }).end("The service did not answer.\n");
      });
      req.pipe(upstream);
    })();
  });

  server.on("connect", (req, client: Duplex, head: Buffer) => {
    void (async () => {
      client.on("error", () => undefined);
      const { host, port } = splitHostPort(req.url ?? "");
      const target = await resolveTarget(host, port, deps);
      if (!target.ok) {
        log(`refused CONNECT ${host}:${port} (${target.reason})`);
        client.end(`HTTP/1.1 ${target.status} Refused\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${target.reason}\n`);
        return;
      }
      const upstream = net.connect({ host: target.address, port: target.port });
      let connected = false;
      upstream.setTimeout(connectTimeoutMs, () => upstream.destroy(new Error("timeout")));
      upstream.once("connect", () => {
        connected = true;
        upstream.setTimeout(0);
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      upstream.on("error", () => {
        if (connected) client.destroy();
        else client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
      });
      client.on("close", () => upstream.destroy());
    })();
  });

  server.on("clientError", (_error, socket) => socket.destroy());
  return server;
}
