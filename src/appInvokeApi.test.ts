import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import express from "express";

import { registerAppInvokeRoutes } from "./appInvokeApi.js";
import { resolveCwmBoardPaths } from "./excalidraw/paths.js";
import { CwmBoardService } from "./excalidraw/service.js";
import { CwmBoardStore } from "./excalidraw/store.js";
import { registerWhiteboardMediaRoutes } from "./excalidrawMediaApi.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

interface Reply {
  readonly status: number;
  readonly body: Record<string, any>;
}

async function withBox(
  run: (box: {
    root: string;
    invoke(action: string, args?: Record<string, unknown>, headers?: Record<string, string>): Promise<Reply>;
    get(url: string, headers?: Record<string, string>): Promise<Reply>;
  }) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "app-invoke-"));
  const boards = new CwmBoardService(new CwmBoardStore(root));
  const app = express();
  const router = express.Router();
  router.use(express.json());
  app.use(router);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const port = (server.address() as AddressInfo).port;

  // The real owner checks run: a call on localhost passes, and a call through the public name
  // needs a desktop session that ArozOS confirms.
  registerWhiteboardMediaRoutes(router, {
    boards: () => boards,
    media: { probe: async () => ({ kind: "picture" }), makeThumbnail: async () => false },
    describeUpload: async () => undefined,
  });
  registerAppInvokeRoutes(router, projectRoot, `http://127.0.0.1:${port}/api`);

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
      root,
      invoke: (action, args = {}, headers = {}) =>
        send("POST", "/api/apps/excalidraw/invoke", headers, { action, args }),
      get: (url, headers = {}) => send("GET", url, headers),
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
}

test("the companion runs the six whiteboard actions on localhost", async () => {
  await withBox(async ({ root, invoke }) => {
    const created = await invoke("createBoard", { name: "Water bottle: pictures?" });
    assert.equal(created.status, 200);
    const boardPath = created.body.result.path as string;
    assert.equal(boardPath, "Planning/Water bottle pictures.excalidraw");

    const paths = resolveCwmBoardPaths(root, boardPath);
    await mkdir(paths.mediaFolderPath, { recursive: true });
    await writeFile(path.join(paths.mediaFolderPath, "bottle.png"), "picture bytes");

    const storyboard = await invoke("setStoryboard", {
      path: boardPath,
      scenes: [
        { sees: "Hiker walks", hears: "Wind", seconds: 5 },
        { sees: "Hiker drinks", hears: "Water", seconds: 5 },
      ],
    });
    assert.equal(storyboard.body.result.storyboard.scenes.length, 2);
    // Each answer about one whiteboard has the whiteboard link, so the companion can send the
    // link with a storyboard, before the whiteboard has a media card.
    const link = /\/whiteboard\?path=Planning%2FWater\+bottle\+pictures\.excalidraw$/;
    assert.match(created.body.result.whiteboardLink, link);
    assert.match(storyboard.body.result.whiteboardLink, link);

    const added = await invoke("addMedia", {
      path: boardPath,
      file: "bottle.png",
      description: "Photo of the blue bottle",
      role: "reference",
    });
    assert.equal(added.status, 200);
    assert.equal(added.body.result.id, "obj-0001");
    assert.equal(added.body.result.card.media.role, "reference");

    const described = await invoke("describeMedia", {
      path: boardPath,
      id: "obj-0001",
      description: "The blue bottle of the owner on a table",
    });
    assert.equal(described.body.result.card.body, "The blue bottle of the owner on a table");

    const listed = await invoke("listMedia", { path: boardPath });
    assert.match(listed.body.result.whiteboardLink, link);
    assert.deepEqual(
      listed.body.result.cards.map((card: { id: string; description: string; role: string }) => [
        card.id,
        card.description,
        card.role,
      ]),
      [["obj-0001", "The blue bottle of the owner on a table", "reference"]],
    );
    assert.equal(listed.body.result.storyboard.status, "draft");

    const boards = await invoke("listBoards");
    assert.deepEqual(
      boards.body.result.boards.map((board: { path: string; mediaCards: number }) => [board.path, board.mediaCards]),
      [[boardPath, 1]],
    );

    // A refusal of the box reaches the companion as an error with the reason.
    const refused = await invoke("addMedia", { path: boardPath, file: "../x.png", description: "x" });
    assert.equal(refused.status, 500);
    assert.match(refused.body.error, /media folder/);
    const unknown = await invoke("deleteMedia", { path: boardPath, id: "obj-0001" });
    assert.equal(unknown.status, 404);
  });
});

test("a caller from outside cannot run an app action without a desktop session", async () => {
  const before = { domain: process.env.CUSTOMER_DOMAIN, port: process.env.PUBLIC_AROZ_PORT };
  process.env.CUSTOMER_DOMAIN = "box.example.test";
  // No ArozOS listens on this port, so no cookie can be confirmed.
  process.env.PUBLIC_AROZ_PORT = "9";
  try {
    await withBox(async ({ invoke, get }) => {
      // The public name with no cookie, as a stranger sends it.
      const stranger = { host: "box.example.test" };
      assert.equal((await invoke("listBoards", {}, stranger)).status, 401);
      assert.equal((await invoke("createBoard", { name: "Mine" }, stranger)).status, 401);
      assert.equal((await get("/api/apps", stranger)).status, 401);

      // The public name with a forged cookie and forged browser headers.
      const forged = {
        host: "box.example.test",
        "sec-fetch-site": "same-origin",
        cookie: "session=aaaaaaaaaaaaaaaaaaaaaaaa",
      };
      assert.equal((await invoke("listBoards", {}, forged)).status, 401);
      assert.equal((await get("/api/apps", forged)).status, 401);

      // The box itself still can.
      assert.equal((await invoke("listBoards")).status, 200);
      assert.equal((await get("/api/apps")).status, 200);
    });
  } finally {
    if (before.domain === undefined) delete process.env.CUSTOMER_DOMAIN;
    else process.env.CUSTOMER_DOMAIN = before.domain;
    if (before.port === undefined) delete process.env.PUBLIC_AROZ_PORT;
    else process.env.PUBLIC_AROZ_PORT = before.port;
  }
});
