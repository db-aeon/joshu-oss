import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import express from "express";

import { mediaKindOfExtension, type MediaProbe } from "./excalidraw/mediaTools.js";
import { resolveCwmBoardPaths } from "./excalidraw/paths.js";
import { CwmBoardService } from "./excalidraw/service.js";
import { CwmBoardStore } from "./excalidraw/store.js";
import { registerWhiteboardMediaRoutes } from "./excalidrawMediaApi.js";

const boardPath = "Planning/Spring campaign.excalidraw";
const board = encodeURIComponent(boardPath);

/** A probe for tests: the kind comes from the extension, and a file that says "not media" is none. */
const probeByContent: MediaProbe = async (file) => {
  const kind = mediaKindOfExtension(path.extname(file).slice(1));
  if (kind === null) return null;
  const start = (await readFile(file)).subarray(0, 9).toString("utf8");
  if (start === "not media") return null;
  return kind === "picture" ? { kind } : { kind, durationSeconds: 5 };
};

interface Reply {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: Buffer;
  json(): Record<string, any>;
}

interface Fixture {
  readonly mediaFolder: string;
  readonly boards: CwmBoardService;
  request(
    method: string,
    url: string,
    options?: {
      headers?: Record<string, string>;
      json?: unknown;
      raw?: Buffer;
      chunked?: boolean;
      cutAfter?: number;
      /** Send the headers and the first bytes, and wait for the answer without ending the body. */
      headersOnly?: boolean;
    },
  ): Promise<Reply>;
  described: { path: string; id: string }[];
}

async function withServer(
  run: (fixture: Fixture) => Promise<void>,
  deps: { allowRequest?: () => boolean } = { allowRequest: () => true },
): Promise<void> {
  const described: { path: string; id: string }[] = [];
  const root = await mkdtemp(path.join(tmpdir(), "cwm-media-api-"));
  const boards = new CwmBoardService(new CwmBoardStore(root));
  await boards.createBoard({ path: boardPath });
  const mediaFolder = resolveCwmBoardPaths(root, boardPath).mediaFolderPath;
  await mkdir(mediaFolder, { recursive: true });

  const app = express();
  const router = express.Router();
  router.use(express.json());
  registerWhiteboardMediaRoutes(router, {
    boards: () => boards,
    ...deps,
    media: { probe: probeByContent, makeThumbnail: async () => false },
    describeUpload: async ({ path: uploadPath, card }) => {
      described.push({ path: uploadPath, id: card.id });
    },
  });
  app.use(router);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const port = (server.address() as AddressInfo).port;

  const request: Fixture["request"] = (method, url, options = {}) =>
    new Promise((resolve, reject) => {
      const payload =
        options.raw ?? (options.json === undefined ? undefined : Buffer.from(JSON.stringify(options.json)));
      const sendsLength =
        payload !== undefined && !options.chunked && options.cutAfter === undefined && !options.headersOnly;
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          method,
          path: url,
          headers: {
            ...(options.json === undefined ? {} : { "content-type": "application/json" }),
            ...(options.raw === undefined ? {} : { "content-type": "application/octet-stream" }),
            ...(sendsLength ? { "content-length": String(payload.length) } : {}),
            ...options.headers,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            const bodyBytes = Buffer.concat(chunks);
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: bodyBytes,
              json: () => JSON.parse(bodyBytes.toString("utf8")) as Record<string, any>,
            });
          });
        },
      );
      if (options.cutAfter !== undefined && payload) {
        // The client goes away in the middle of the upload.
        req.on("error", () => resolve({ status: 0, headers: {}, body: Buffer.alloc(0), json: () => ({}) }));
        req.write(payload.subarray(0, options.cutAfter), () => setTimeout(() => req.destroy(), 30));
        return;
      }
      if (options.headersOnly && payload) {
        // The answer arrives while the body is still open. The client then stops sending.
        req.on("error", () => undefined);
        req.on("response", (res) => res.on("end", () => req.destroy()));
        req.write(payload);
        return;
      }
      req.on("error", reject);
      if (payload) req.write(payload);
      req.end();
    });

  try {
    await run({ mediaFolder, boards, request, described });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
}

test("a request with a forged cookie gets no media file", async () => {
  const before = { domain: process.env.CUSTOMER_DOMAIN, port: process.env.PUBLIC_AROZ_PORT };
  process.env.CUSTOMER_DOMAIN = "box.example.test";
  // No ArozOS listens on this port, so no cookie can be confirmed.
  process.env.PUBLIC_AROZ_PORT = "9";
  try {
    // No allowRequest: the routes use the real check, which asks ArozOS about the cookie.
    await withServer(async ({ mediaFolder, request }) => {
      await writeFile(path.join(mediaFolder, "obj-0001-secret.png"), "private picture");
      const forged = {
        host: "box.example.test",
        "sec-fetch-site": "same-origin",
        cookie: "session=aaaaaaaaaaaaaaaaaaaaaaaa",
      };
      for (const url of [
        `/api/excalidraw/media/file?path=${board}&id=obj-0001`,
        `/api/excalidraw/media/thumb?path=${board}&id=obj-0001`,
        `/api/excalidraw/media?path=${board}`,
        "/api/excalidraw/boards",
      ]) {
        const reply = await request("GET", url, { headers: forged });
        assert.equal(reply.status, 401, url);
        assert.equal(reply.json().code, "OWNER_SESSION_REQUIRED");
        assert.ok(!reply.body.toString("utf8").includes("private picture"));
      }
      const write = await request("POST", "/api/excalidraw/media", {
        headers: forged,
        json: { path: boardPath, file: "obj-0001-secret.png", description: "x" },
      });
      assert.equal(write.status, 401);

      // A direct call on localhost passes, as the companion on the box does.
      const local = await request("GET", "/api/excalidraw/boards");
      assert.equal(local.status, 200);
    }, {});
  } finally {
    if (before.domain === undefined) delete process.env.CUSTOMER_DOMAIN;
    else process.env.CUSTOMER_DOMAIN = before.domain;
    if (before.port === undefined) delete process.env.PUBLIC_AROZ_PORT;
    else process.env.PUBLIC_AROZ_PORT = before.port;
  }
});

test("the routes add, list, describe, and serve a media card", async () => {
  await withServer(async ({ mediaFolder, request }) => {
    await writeFile(path.join(mediaFolder, "upload.mp4"), "0123456789");

    const added = await request("POST", "/api/excalidraw/media", {
      json: { path: boardPath, file: "upload.mp4", description: "Hiker fills the bottle" },
    });
    assert.equal(added.status, 201);
    assert.equal(added.json().id, "obj-0001");

    const again = await request("POST", "/api/excalidraw/media", {
      json: { path: boardPath, file: "obj-0001-hiker-fills-the-bottle.mp4", description: "Other words" },
    });
    assert.equal(again.status, 200);
    assert.equal(again.json().created, false);

    const outside = await request("POST", "/api/excalidraw/media", {
      json: { path: boardPath, file: "../Spring campaign.excalidraw", description: "The board" },
    });
    assert.equal(outside.status, 400);

    const described = await request("POST", "/api/excalidraw/media/describe", {
      json: { path: boardPath, id: "obj-0001", description: "A hiker fills a blue bottle at a stream" },
    });
    assert.equal(described.status, 200);

    const listed = (await request("GET", `/api/excalidraw/media?path=${board}`)).json();
    assert.equal(listed.mediaFolder, "Planning/Spring campaign.media");
    assert.equal(listed.cards.length, 1);
    assert.deepEqual(
      {
        id: listed.cards[0].id,
        mediaKind: listed.cards[0].mediaKind,
        description: listed.cards[0].description,
        file: listed.cards[0].file,
      },
      {
        id: "obj-0001",
        mediaKind: "video",
        description: "A hiker fills a blue bottle at a stream",
        file: "Planning/Spring campaign.media/obj-0001-hiker-fills-the-bottle.mp4",
      },
    );
    assert.equal(listed.storyboard, null);

    const boards = (await request("GET", "/api/excalidraw/boards")).json().boards;
    assert.deepEqual(
      boards.map((entry: { path: string; name: string; mediaCards: number }) => [entry.path, entry.name, entry.mediaCards]),
      [[boardPath, "Spring campaign", 1]],
    );

    const file = `/api/excalidraw/media/file?path=${board}&id=obj-0001`;
    const whole = await request("GET", file);
    assert.equal(whole.status, 200);
    assert.equal(whole.body.toString("utf8"), "0123456789");
    assert.equal(whole.headers["accept-ranges"], "bytes");
    assert.match(String(whole.headers["content-type"]), /^video\/mp4/);
    assert.equal(whole.headers["content-disposition"], undefined);

    // A phone asks for a part of a video.
    const part = await request("GET", file, { headers: { range: "bytes=2-5" } });
    assert.equal(part.status, 206);
    assert.equal(part.headers["content-range"], "bytes 2-5/10");
    assert.equal(part.body.toString("utf8"), "2345");

    const download = await request("GET", `${file}&download=1`);
    assert.equal(
      download.headers["content-disposition"],
      'attachment; filename="obj-0001-hiker-fills-the-bottle.mp4"',
    );

    const missingCard = await request("GET", `/api/excalidraw/media/file?path=${board}&id=obj-0009`);
    assert.equal(missingCard.status, 404);
    assert.equal(missingCard.json().code, "MEDIA_CARD_NOT_FOUND");

    // The owner deleted the media file in the file manager.
    await rm(path.join(mediaFolder, "obj-0001-hiker-fills-the-bottle.mp4"));
    const gone = await request("GET", file);
    assert.equal(gone.status, 404);
    assert.equal(gone.json().code, "MEDIA_FILE_MISSING");
    assert.deepEqual(gone.json().details, {
      file: "obj-0001-hiker-fills-the-bottle.mp4",
      folder: "Planning/Spring campaign.media",
    });
  });
});

test("the storyboard keeps its rows in order after two writes", async () => {
  await withServer(async ({ mediaFolder, request }) => {
    const scene = (sees: string, hears = "Music", seconds = 5) => ({ sees, hears, seconds });
    const first = await request("POST", "/api/excalidraw/storyboard", {
      json: { path: boardPath, scenes: [scene("Hiker walks"), scene("Hiker fills the bottle"), scene("Hiker drinks")] },
    });
    assert.equal(first.status, 200);
    assert.equal(first.json().storyboard.status, "draft");
    assert.deepEqual(
      first.json().storyboard.scenes.map((row: { number: number; sees: string }) => [row.number, row.sees]),
      [
        [1, "Hiker walks"],
        [2, "Hiker fills the bottle"],
        [3, "Hiker drinks"],
      ],
    );

    await writeFile(path.join(mediaFolder, "clip.mp4"), "clip");
    const clip = await request("POST", "/api/excalidraw/media", {
      json: { path: boardPath, file: "clip.mp4", description: "Clip of scene 2", sceneId: "scene-2" },
    });
    assert.equal(clip.status, 201);

    // The owner approves, then asks for a change of scene 2 and for one scene less.
    const approved = await request("POST", "/api/excalidraw/storyboard", {
      json: {
        path: boardPath,
        scenes: [scene("Hiker walks"), scene("Hiker fills the bottle"), scene("Hiker drinks")],
        status: "approved",
      },
    });
    assert.equal(approved.json().storyboard.status, "approved");

    const changed = await request("POST", "/api/excalidraw/storyboard", {
      json: { path: boardPath, scenes: [scene("Hiker walks"), scene("Close-up of the bottle")] },
    });
    const rows = changed.json().storyboard.scenes;
    assert.deepEqual(
      rows.map((row: { number: number; sees: string; status: string; mediaCardIds: string[] }) => [
        row.number,
        row.sees,
        row.status,
        row.mediaCardIds,
      ]),
      [
        [1, "Hiker walks", "approved", []],
        [2, "Close-up of the bottle", "draft", ["obj-0001"]],
      ],
    );
    assert.equal(changed.json().storyboard.status, "draft");

    const bad = await request("POST", "/api/excalidraw/storyboard", {
      json: { path: boardPath, scenes: [{ sees: "", hears: "", seconds: 5 }] },
    });
    assert.equal(bad.status, 400);
  });
});

const upload = (name: string, extra = "") =>
  `/api/excalidraw/media/upload?path=${board}&name=${encodeURIComponent(name)}${extra}`;

test("a file that the owner drops becomes a media card", async () => {
  await withServer(async ({ mediaFolder, request, boards, described }) => {
    const photo = Buffer.alloc(3 * 1024 * 1024, 7);
    const reply = await request("POST", upload("bottle.jpg", "&x=420&y=180"), { raw: photo });
    assert.equal(reply.status, 201);
    const card = reply.json().card;
    assert.equal(card.id, "obj-0001");
    assert.equal(card.body, "bottle.jpg");
    assert.equal(card.createdBy, "HUMAN");
    assert.deepEqual(card.media, { mediaKind: "picture", file: "obj-0001-bottle.jpg", source: "owner" });
    assert.deepEqual(card.geometry, { x: 420, y: 180, width: 0, height: 0 });
    assert.deepEqual(await readdir(mediaFolder), ["obj-0001-bottle.jpg"]);
    assert.equal((await readFile(path.join(mediaFolder, "obj-0001-bottle.jpg"))).length, photo.length);

    // A picture gets a description later, and an audio file keeps its file name.
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(described, [{ path: boardPath, id: "obj-0001" }]);
    const audio = await request("POST", upload("jingle.mp3"), { raw: Buffer.from("audio bytes") });
    assert.equal(audio.status, 201);
    assert.equal(audio.json().card.body, "jingle.mp3");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(described.length, 1);

    const head = await boards.getHead(boardPath);
    assert.equal(head.workspace.mediaCounter, 2);
  });
});

test("the box refuses another file type", async () => {
  await withServer(async ({ mediaFolder, request, boards }) => {
    const sheet = await request("POST", upload("budget.xlsx"), { raw: Buffer.from("cells") });
    assert.equal(sheet.status, 415);
    assert.equal(
      sheet.json().error,
      "A whiteboard takes pictures, videos, and audio files of these types: png, jpg, jpeg, webp, gif, mp4, webm, mov, mp3, wav, m4a, ogg, flac.",
    );

    // The name says picture, but the content is no media.
    const fake = await request("POST", upload("notes.png"), { raw: Buffer.from("not media at all") });
    assert.equal(fake.status, 400);
    assert.match(fake.json().error, /not a picture, a video, or an audio file/);

    const noBoard = await request(
      "POST",
      `/api/excalidraw/media/upload?path=${encodeURIComponent("Planning/none.excalidraw")}&name=a.png`,
      { raw: Buffer.from("x") },
    );
    assert.equal(noBoard.status, 404);

    assert.deepEqual(await readdir(mediaFolder), []);
    assert.deepEqual(Object.keys((await boards.getHead(boardPath)).workspace.objects), []);
  });
});

test("the box refuses a file whose size in the header is over the limit", async () => {
  await withServer(async ({ mediaFolder, request }) => {
    // The header says 350 MB, so the box answers before it reads the body.
    const declared = await request("POST", upload("clip.mp4"), {
      headers: { "content-length": String(350 * 1024 * 1024) },
      raw: Buffer.from("the first bytes"),
      headersOnly: true,
    });
    assert.equal(declared.status, 413);
    assert.equal(declared.json().error, "A video can be at most 200 MB.");
    assert.deepEqual(await readdir(mediaFolder), []);
  });
});

test("the box counts the bytes of a file with no size in the header", async () => {
  await withServer(async ({ mediaFolder, request, boards }) => {
    const streamed = await request("POST", upload("big.png"), {
      raw: Buffer.alloc(26 * 1024 * 1024, 1),
      chunked: true,
    });
    assert.equal(streamed.status, 413);
    assert.equal(streamed.json().error, "A picture can be at most 25 MB.");
    assert.deepEqual(await readdir(mediaFolder), []);
    assert.deepEqual(Object.keys((await boards.getHead(boardPath)).workspace.objects), []);
  });
});

test("an upload that is cut off leaves no file", async () => {
  await withServer(async ({ mediaFolder, request, boards }) => {
    await request("POST", upload("clip.mp4"), {
      raw: Buffer.alloc(4 * 1024 * 1024, 2),
      cutAfter: 64 * 1024,
      headers: { "content-length": String(4 * 1024 * 1024) },
    });
    // The server sees the cut a moment after the client went away.
    for (let attempt = 0; attempt < 50 && (await readdir(mediaFolder)).length > 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.deepEqual(await readdir(mediaFolder), []);
    const head = await boards.getHead(boardPath);
    assert.deepEqual(Object.keys(head.workspace.objects), []);
  });
});

test("the reads of the whiteboard view give the drawing and the items, and change no file", async () => {
  await withServer(async ({ mediaFolder, request }) => {
    const folder = path.dirname(mediaFolder);
    const hashes = async (): Promise<Record<string, string>> => {
      const result: Record<string, string> = {};
      for (const name of (await readdir(folder)).sort()) {
        const file = path.join(folder, name);
        if ((await stat(file)).isFile()) result[name] = createHash("sha256").update(await readFile(file)).digest("hex");
      }
      return result;
    };

    await writeFile(path.join(mediaFolder, "clip.mp4"), "0123456789");
    const added = await request("POST", "/api/excalidraw/media", {
      json: { path: boardPath, file: "clip.mp4", description: "Hiker fills the bottle" },
    });
    assert.equal(added.status, 201);

    const before = await hashes();
    assert.equal(Object.keys(before).length, 3, "the whiteboard file, the item file, and the event file");

    const view = await request("GET", `/api/excalidraw/view?path=${encodeURIComponent(boardPath)}`);
    assert.equal(view.status, 200);
    assert.equal(view.headers["cache-control"], "no-store");
    const data = view.json();
    assert.equal(data.name, path.basename(boardPath, ".excalidraw"));
    assert.equal(data.scene.type, "excalidraw");
    assert.equal(data.workspace.objects["obj-0001"].media.mediaKind, "video");

    assert.equal((await request("GET", `/api/excalidraw/media?path=${encodeURIComponent(boardPath)}`)).status, 200);
    assert.equal(
      (await request("GET", `/api/excalidraw/media/file?path=${encodeURIComponent(boardPath)}&id=obj-0001`)).status,
      200,
    );
    assert.deepEqual(await hashes(), before);

    // A whiteboard that has no item file yet: the view shows it and makes no sibling file.
    const plain = "Planning/Plain drawing.excalidraw";
    await writeFile(path.join(folder, "Plain drawing.excalidraw"), JSON.stringify({ type: "excalidraw", elements: [] }));
    const plainView = await request("GET", `/api/excalidraw/view?path=${encodeURIComponent(plain)}`);
    assert.equal(plainView.status, 200);
    assert.deepEqual(plainView.json().workspace.objects, {});
    assert.deepEqual(
      (await readdir(folder)).filter((name) => name.startsWith("Plain drawing")),
      ["Plain drawing.excalidraw"],
    );

    const missing = await request("GET", `/api/excalidraw/view?path=${encodeURIComponent("Planning/Deleted.excalidraw")}`);
    assert.equal(missing.status, 404);
    assert.equal(missing.json().code, "CWM_BOARD_NOT_FOUND");
  });
});

test("the view route needs a desktop session", async () => {
  await withServer(
    async ({ request }) => {
      const view = await request("GET", `/api/excalidraw/view?path=${encodeURIComponent(boardPath)}`);
      assert.equal(view.status, 401);
      assert.equal(view.json().error, "desktop_session_required");
    },
    { allowRequest: () => false },
  );
});
