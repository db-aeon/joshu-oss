#!/usr/bin/env npx tsx
/**
 * Local server for the Office app with a real office editor in a container (change
 * office-companion-edits). It stands in for Caddy of a box: /onlyoffice/ goes to the container,
 * /joshu/ to the office routes, /office-app/ to the built Office app and its office bridge, and
 * /hermes-chat/ to the built jChat, which needs OFFICE_DEV_API.
 *
 *   docker run -d --name joshu-office-dev -p 127.0.0.1:8094:80 \
 *     -e JWT_ENABLED=true -e JWT_SECRET=<secret> -e ALLOW_PRIVATE_IP_ADDRESS=true \
 *     -e PLUGINS_ENABLED=false onlyoffice/documentserver:10.0.0.1
 *   npm run build:office-app
 *   JOSHU_OFFICE_JWT_SECRET=<secret> npx tsx scripts/office-dev-server.mjs
 *
 * Then open http://localhost:3042/office-app/index.html. The files are in the folder that the
 * server prints. Environment:
 *   OFFICE_DEV_PORT    port of this server (3042)
 *   OFFICE_DEV_DESKTOP owner Desktop to use (a temporary folder with the sample files)
 *   OFFICE_DEV_API     Joshu API to use in place of the office routes in this process, for example
 *                      http://127.0.0.1:8788, so that the companion answers. Start this API with
 *                      JOSHU_OFFICE_TRUST_LOCALHOST=1, JOSHU_OFFICE_EDITOR_URL, JOSHU_OFFICE_JWT_SECRET,
 *                      and JOSHU_OFFICE_API_BASE=http://host.docker.internal:3042/joshu.
 */
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const SAMPLES = path.join(repo, "test", "fixtures", "office");
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".json": "application/json", ".css": "text/css" };

export async function startOfficeDev({
  port = Number(process.env.OFFICE_DEV_PORT ?? 3042),
  editor = process.env.JOSHU_OFFICE_EDITOR_URL ?? "http://127.0.0.1:8094",
  api = process.env.OFFICE_DEV_API,
  desktop = process.env.OFFICE_DEV_DESKTOP,
} = {}) {
  if (!process.env.JOSHU_OFFICE_JWT_SECRET) throw new Error("set JOSHU_OFFICE_JWT_SECRET to the secret of the container");
  const home = fs.mkdtempSync(path.join(tmpdir(), "office-dev-"));
  const desk = desktop ?? path.join(home, "aroz", "files", "users", "owner", "Desktop");
  let app = null;
  if (!api) {
    fs.mkdirSync(desk, { recursive: true });
    if (!desktop) {
      fs.copyFileSync(path.join(SAMPLES, "sample.docx"), path.join(desk, "brief.docx"));
      fs.copyFileSync(path.join(SAMPLES, "sample.xlsx"), path.join(desk, "budget.xlsx"));
      fs.copyFileSync(path.join(SAMPLES, "sample.pptx"), path.join(desk, "plan.pptx"));
    }
    process.env.AROZ_DATA = path.join(home, "aroz");
    process.env.JOSHU_AROZ_USER = "owner";
    process.env.JOSHU_STATE_DIR = path.join(home, "state");
    process.env.JOSHU_OFFICE_EDITOR_URL = editor;
    const express = (await import("express")).default;
    const { registerOfficeRoutes } = await import("../src/office/routes.js");
    app = express();
    const router = express.Router();
    router.use(express.json({ limit: "20mb" }));
    registerOfficeRoutes(router, { projectRoot: home, localApiBase: `http://host.docker.internal:${port}/joshu`, trustLocalhost: true });
    app.use("/joshu", router);
  }

  const upstream = (base) => ({ host: new URL(base).hostname, port: Number(new URL(base).port || 80) });
  const editorHeaders = (req) => ({ ...req.headers, "x-forwarded-prefix": "/onlyoffice", "x-forwarded-proto": "http", "x-forwarded-host": req.headers.host });
  const proxy = (req, res, base, url, headers) => {
    const up = http.request({ ...upstream(base), method: req.method, path: url, headers }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    });
    up.on("error", (err) => (res.headersSent ? res.end() : res.writeHead(502).end(err.message)));
    res.on("close", () => up.destroy());
    req.pipe(up);
  };
  const sendFile = (res, base, rel) => {
    const abs = path.resolve(base, rel);
    if (!abs.startsWith(base + path.sep) || !fs.existsSync(abs)) return false;
    res.writeHead(200, { "content-type": TYPES[path.extname(abs)] ?? "application/octet-stream", "cache-control": "no-store" });
    fs.createReadStream(abs).pipe(res);
    return true;
  };

  const server = http.createServer((req, res) => {
    if (req.url.startsWith("/onlyoffice/")) return proxy(req, res, editor, req.url.slice("/onlyoffice".length), editorHeaders(req));
    if (req.url.startsWith("/joshu/")) {
      // The container calls with Host host.docker.internal. On a box, the office editor calls on localhost.
      req.headers.host = `localhost:${port}`;
      return app ? app(req, res) : proxy(req, res, api, req.url, req.headers);
    }
    const { pathname } = new URL(req.url, "http://x");
    if (pathname.startsWith("/hermes-chat/") && sendFile(res, path.join(repo, "dist", "hermes-chat"), pathname.slice("/hermes-chat/".length))) return;
    const rel = decodeURIComponent(pathname).replace(/^\/office-app\//, "");
    if (sendFile(res, path.join(repo, "apps", "office", "public"), rel) || sendFile(res, path.join(repo, "dist", "office-app"), rel)) return;
    res.writeHead(404).end();
  });
  server.on("upgrade", (req, sock, head) => {
    const toEditor = req.url.startsWith("/onlyoffice/");
    // The jChat relay of the Office panel. Without OFFICE_DEV_API there is no companion.
    if (!toEditor && !(api && req.url.startsWith("/joshu/api/jchat/"))) return sock.destroy();
    const { host, port: upPort } = upstream(toEditor ? editor : api);
    const up = net.connect(upPort, host, () => {
      const lines = Object.entries(toEditor ? editorHeaders(req) : req.headers).map(([k, v]) => `${k}: ${v}`);
      up.write(`GET ${toEditor ? req.url.slice("/onlyoffice".length) : req.url} HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n`);
      up.write(head);
      up.pipe(sock).pipe(up);
    });
    up.on("error", () => sock.destroy());
    sock.on("error", () => up.destroy());
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return { origin: `http://localhost:${port}`, desktop: desk, home, stop: () => { server.closeAllConnections(); server.close(); } };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dev = await startOfficeDev();
  console.log(`${dev.origin}/office-app/index.html\nfiles: ${dev.desktop}`);
}
