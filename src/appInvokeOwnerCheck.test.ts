import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import express from "express";

import { registerAppInvokeRoutes } from "./appInvokeApi.js";
import { registerAppAction } from "./appRegistry.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

interface Reply {
  readonly status: number;
  readonly body: Record<string, any>;
}

async function withBox(
  run: (box: {
    calls: string[];
    invoke(appId: string, action: string, headers?: Record<string, string>): Promise<Reply>;
    list(headers?: Record<string, string>): Promise<Reply>;
  }) => Promise<void>,
): Promise<void> {
  const app = express();
  const router = express.Router();
  router.use(express.json());
  app.use(router);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const port = (server.address() as AddressInfo).port;

  // The real owner check runs: a call on localhost passes, and a call through the public name
  // needs a desktop session that ArozOS confirms.
  registerAppInvokeRoutes(router, projectRoot, `http://127.0.0.1:${port}/api`);
  // An action of the test that records each run, in place of an action that changes the box.
  const calls: string[] = [];
  registerAppAction("jmail", "testAction", async () => {
    calls.push("jmail.testAction");
    return { ran: true };
  });

  const send = (method: string, url: string, headers: Record<string, string>, json?: unknown): Promise<Reply> =>
    new Promise((resolve, reject) => {
      const payload = json === undefined ? undefined : Buffer.from(JSON.stringify(json));
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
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
          res.on("end", () =>
            resolve({
              status: res.statusCode ?? 0,
              body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, any>,
            }),
          );
        },
      );
      req.on("error", reject);
      if (payload) req.write(payload);
      req.end();
    });

  try {
    await run({
      calls,
      invoke: (appId, action, headers = {}) =>
        send("POST", `/api/apps/${appId}/invoke`, headers, { action, args: {} }),
      list: (headers = {}) => send("GET", "/api/apps", headers),
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("a caller from outside cannot run an app action or list the apps", async () => {
  const before = { domain: process.env.CUSTOMER_DOMAIN, port: process.env.PUBLIC_AROZ_PORT };
  process.env.CUSTOMER_DOMAIN = "box.example.test";
  // No ArozOS listens on this port, so no cookie can be confirmed.
  process.env.PUBLIC_AROZ_PORT = "9";
  try {
    await withBox(async ({ calls, invoke, list }) => {
      // The public name with no cookie, as a stranger sends it through Caddy.
      const stranger = { host: "box.example.test" };
      const refused = await invoke("jmail", "testAction", stranger);
      assert.equal(refused.status, 401);
      assert.equal(refused.body.error, "desktop_session_required");
      assert.equal((await list(stranger)).status, 401);

      // The public name with a forged cookie and forged browser headers.
      const forged = {
        host: "box.example.test",
        "sec-fetch-site": "same-origin",
        cookie: "session=aaaaaaaaaaaaaaaaaaaaaaaa",
      };
      assert.equal((await invoke("jmail", "testAction", forged)).status, 401);
      assert.equal((await list(forged)).status, 401);

      // No refused request ran the action.
      assert.deepEqual(calls, []);
    });
  } finally {
    if (before.domain === undefined) delete process.env.CUSTOMER_DOMAIN;
    else process.env.CUSTOMER_DOMAIN = before.domain;
    if (before.port === undefined) delete process.env.PUBLIC_AROZ_PORT;
    else process.env.PUBLIC_AROZ_PORT = before.port;
  }
});

test("the box itself still runs an app action on localhost", async () => {
  await withBox(async ({ calls, invoke, list }) => {
    const ran = await invoke("jmail", "testAction");
    assert.equal(ran.status, 200);
    assert.deepEqual(ran.body.result, { ran: true });
    assert.deepEqual(calls, ["jmail.testAction"]);

    const apps = await list();
    assert.equal(apps.status, 200);
    assert.ok(Array.isArray(apps.body.apps));
    assert.ok(apps.body.apps.some((entry: { id: string }) => entry.id === "jmail"));

    assert.equal((await invoke("jmail", "noSuchAction")).status, 404);
  });
});

test("a desktop app of the owner runs an app action with a desktop session", async () => {
  // A stand-in for ArozOS that accepts one cookie, as its route checkLogin does.
  const arozos = http.createServer((req, res) => {
    const accepted = req.url === "/system/auth/checkLogin" && req.headers.cookie === "session=owner-session-cookie";
    res.setHeader("content-type", "application/json");
    res.end(accepted ? "true" : "false");
  });
  await new Promise<void>((resolve) => arozos.listen(0, "127.0.0.1", resolve));
  const before = { domain: process.env.CUSTOMER_DOMAIN, port: process.env.PUBLIC_AROZ_PORT };
  process.env.CUSTOMER_DOMAIN = "box.example.test";
  process.env.PUBLIC_AROZ_PORT = String((arozos.address() as AddressInfo).port);
  try {
    await withBox(async ({ calls, invoke }) => {
      const browser = { host: "box.example.test", "sec-fetch-site": "same-origin" };
      const owner = await invoke("jmail", "testAction", { ...browser, cookie: "session=owner-session-cookie" });
      assert.equal(owner.status, 200);
      assert.deepEqual(calls, ["jmail.testAction"]);

      // The same browser headers with a cookie that ArozOS does not accept.
      const other = await invoke("jmail", "testAction", { ...browser, cookie: "session=another-cookie-value" });
      assert.equal(other.status, 401);
      assert.deepEqual(calls, ["jmail.testAction"]);
    });
  } finally {
    await new Promise((resolve) => arozos.close(resolve));
    if (before.domain === undefined) delete process.env.CUSTOMER_DOMAIN;
    else process.env.CUSTOMER_DOMAIN = before.domain;
    if (before.port === undefined) delete process.env.PUBLIC_AROZ_PORT;
    else process.env.PUBLIC_AROZ_PORT = before.port;
  }
});
