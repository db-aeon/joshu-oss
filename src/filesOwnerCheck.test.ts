import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import express from "express";

import { registerExcalidrawCwmRoutes } from "./excalidrawApi.js";
import { registerFilesRoutes } from "./filesApi.js";

// Issue #360: the files routes passed a request with a cookie, a same-site Sec-Fetch-Site
// header, and the host name of the box, without asking ArozOS whether the cookie is a session.

const BOX = "box.example.test";
const GOOD_COOKIE = "session-id=a-real-desktop-session";
const FORGED_COOKIE = "session-id=made-up-by-a-stranger";

interface Reply {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly text: string;
}

function listen(app: express.Express | http.Server): Promise<{ port: number; close(): Promise<void> }> {
  const server = app instanceof http.Server ? app : http.createServer(app);
  server.listen(0, "127.0.0.1");
  return new Promise((resolve) =>
    server.once("listening", () =>
      resolve({
        port: (server.address() as AddressInfo).port,
        close: () => new Promise<void>((done) => server.close(() => done())),
      }),
    ),
  );
}

async function withBox(run: (box: { filesRoot: string; send: typeof send }) => Promise<void>): Promise<void> {
  // A stand-in for ArozOS: /system/auth/checkLogin says true only for the real session cookie.
  const aroz = await listen(
    http.createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(req.url === "/system/auth/checkLogin" && req.headers.cookie === GOOD_COOKIE ? "true" : "false");
    }),
  );

  const arozData = fs.mkdtempSync(path.join(os.tmpdir(), "joshu-files-owner-"));
  const filesRoot = path.join(arozData, "files", "users", "owner", "Desktop", "joshu's files");
  fs.mkdirSync(path.join(filesRoot, "Planning"), { recursive: true });
  fs.writeFileSync(path.join(filesRoot, "Planning", "plan.md"), "secret plan\n");

  const before = {
    AROZ_DATA: process.env.AROZ_DATA,
    CUSTOMER_DOMAIN: process.env.CUSTOMER_DOMAIN,
    PUBLIC_AROZ_PORT: process.env.PUBLIC_AROZ_PORT,
  };
  process.env.AROZ_DATA = arozData;
  process.env.CUSTOMER_DOMAIN = BOX;
  process.env.PUBLIC_AROZ_PORT = String(aroz.port);

  const app = express();
  const router = express.Router();
  router.use(express.json());
  registerFilesRoutes(router);
  registerExcalidrawCwmRoutes(router);
  app.use(router);
  const api = await listen(app);

  function send(method: string, url: string, headers: Record<string, string>, json?: unknown): Promise<Reply> {
    return new Promise((resolve, reject) => {
      const payload = json === undefined ? undefined : Buffer.from(JSON.stringify(json));
      const req = http.request(
        {
          host: "127.0.0.1",
          port: api.port,
          method,
          path: url,
          headers: {
            ...(payload ? { "content-type": "application/json", "content-length": String(payload.length) } : {}),
            ...headers,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
        },
      );
      req.on("error", reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  try {
    await run({ filesRoot, send });
  } finally {
    await api.close();
    await aroz.close();
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(arozData, { recursive: true, force: true });
  }
}

/** Headers of a request that comes through Caddy from the internet. */
function fromInternet(cookie: string): Record<string, string> {
  return {
    host: BOX,
    "x-forwarded-for": "203.0.113.7",
    "x-forwarded-host": BOX,
    "sec-fetch-site": "same-origin",
    cookie,
  };
}

const READ = `/api/files/read?path=${encodeURIComponent("Planning/plan.md")}`;

test("a forged cookie cannot read or write a file of the owner", async () => {
  await withBox(async ({ filesRoot, send }) => {
    const read = await send("GET", READ, fromInternet(FORGED_COOKIE));
    assert.equal(read.status, 403);
    assert.doesNotMatch(read.text, /secret plan/);

    const write = await send("POST", "/api/files/write", fromInternet(FORGED_COOKIE), {
      path: "Planning/plan.md",
      content: "overwritten",
    });
    assert.equal(write.status, 403);
    assert.equal(fs.readFileSync(path.join(filesRoot, "Planning", "plan.md"), "utf8"), "secret plan\n");

    const locate = await send("POST", "/api/files/locate", fromInternet(FORGED_COOKIE), { names: ["Planning/plan.md"] });
    assert.equal(locate.status, 403);
    const context = await send("GET", "/api/files/context", fromInternet(FORGED_COOKIE));
    assert.equal(context.status, 403);
    assert.doesNotMatch(context.text, /filesRoot/);
  });
});

test("a forged cookie cannot reach the data routes of the older whiteboard", async () => {
  await withBox(async ({ send }) => {
    const boards = await send("GET", "/api/excalidraw/cwm/boards", fromInternet(FORGED_COOKIE));
    assert.equal(boards.status, 403);
    assert.match(boards.text, /LOCALHOST_ONLY/);
  });
});

test("a desktop session that ArozOS confirms reads the file", async () => {
  await withBox(async ({ send }) => {
    const read = await send("GET", READ, fromInternet(GOOD_COOKIE));
    assert.equal(read.status, 200);
    assert.equal(read.text, "secret plan\n");
  });
});

test("a direct call on localhost reads the file with no cookie", async () => {
  await withBox(async ({ send }) => {
    const read = await send("GET", READ, { host: "127.0.0.1" });
    assert.equal(read.status, 200);
    assert.equal(read.text, "secret plan\n");
  });
});

// Issue #482: a page of the owner must not run with the desktop session.
test("an HTML file from files/read gets a sandbox", async () => {
  await withBox(async ({ filesRoot, send }) => {
    fs.writeFileSync(path.join(filesRoot, "page.html"), "<!DOCTYPE html><p>hi</p>");
    const reply = await send("GET", "/api/files/read?path=page.html", fromInternet(GOOD_COOKIE));
    assert.equal(reply.status, 200);
    assert.match(String(reply.headers["content-type"]), /^text\/html/);
    assert.equal(reply.headers["content-security-policy"], "sandbox allow-scripts");
  });
});
