import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { CwmMediaService } from "./media.js";
import { MEDIA_DESCRIBE_INSTRUCTION, describeUploadedMediaCard } from "./mediaDescribe.js";
import { resolveCwmBoardPaths } from "./paths.js";
import { CwmBoardService } from "./service.js";
import { CwmBoardStore } from "./store.js";

const boardPath = "Planning/Spring campaign.excalidraw";

interface Captured {
  url: string;
  headers: Record<string, string>;
  body: Record<string, any>;
}

function stubModel(reply: { status?: number; content?: string }, calls: Captured[]): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(url),
      headers: init?.headers as Record<string, string>,
      body: JSON.parse(String(init?.body)) as Record<string, any>,
    });
    return new Response(JSON.stringify({ choices: [{ message: { content: reply.content ?? "" } }] }), {
      status: reply.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
}

async function withUpload(
  fileName: string,
  run: (media: CwmMediaService, card: Awaited<ReturnType<CwmMediaService["addMediaCard"]>>["card"]) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "cwm-describe-"));
  try {
    const store = new CwmBoardStore(root);
    await new CwmBoardService(store).createBoard({ path: boardPath });
    const paths = resolveCwmBoardPaths(root, boardPath);
    await mkdir(paths.mediaFolderPath, { recursive: true });
    await writeFile(path.join(paths.mediaFolderPath, fileName), "file bytes");
    const kind = fileName.endsWith(".mp3") ? "audio" : fileName.endsWith(".mp4") ? "video" : "picture";
    const media = new CwmMediaService(store, {
      probe: async () => ({ kind }),
      // The thumbnail of the test is a small file with known bytes.
      makeThumbnail: async (mediaKind, _source, target) => {
        if (mediaKind === "audio") return false;
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, "jpeg bytes");
        return true;
      },
    });
    const added = await media.addMediaCard({
      path: boardPath,
      file: fileName,
      description: fileName,
      source: "owner",
    });
    await run(media, added.card);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("a picture of the owner gets the description of the model, with no-training routing", async () => {
  await withUpload("IMG_2041.jpg", async (media, card) => {
    const calls: Captured[] = [];
    const description = await describeUploadedMediaCard(
      media,
      { path: boardPath, card },
      {
        apiKey: "test-key",
        model: "test/vision-model",
        fetchImpl: stubModel({ content: "  A blue water bottle stands on a wooden table.\n\nThe light is warm. " }, calls),
      },
    );
    assert.equal(description, "A blue water bottle stands on a wooden table. The light is warm.");
    const listed = await media.listMedia(boardPath);
    assert.equal(listed.cards[0]?.description, "A blue water bottle stands on a wooden table. The light is warm.");

    assert.equal(calls.length, 1);
    const call = calls[0]!;
    assert.equal(call.url, "https://openrouter.ai/api/v1/chat/completions");
    assert.equal(call.headers.Authorization, "Bearer test-key");
    assert.equal(call.body.model, "test/vision-model");
    // No-training routing: OpenRouter does not send the picture to a provider that may train on it.
    assert.equal(call.body.provider.data_collection, "deny");
    const parts = call.body.messages[0].content;
    assert.equal(parts[0].text, MEDIA_DESCRIBE_INSTRUCTION);
    assert.equal(
      parts[1].image_url.url,
      `data:image/jpeg;base64,${Buffer.from("jpeg bytes").toString("base64")}`,
    );
  });
});

test("a video is described from one frame", async () => {
  await withUpload("clip.mp4", async (media, card) => {
    const calls: Captured[] = [];
    await describeUploadedMediaCard(
      media,
      { path: boardPath, card },
      { apiKey: "k", fetchImpl: stubModel({ content: "A hiker fills a bottle at a stream." }, calls) },
    );
    assert.match(calls[0]!.body.messages[0].content[0].text, /^The picture is one frame of a video\. /);
    assert.equal((await media.listMedia(boardPath)).cards[0]?.description, "A hiker fills a bottle at a stream.");
  });
});

test("the file name stays when the model fails, gives nothing, or has no key", async () => {
  await withUpload("IMG_2041.jpg", async (media, card) => {
    const calls: Captured[] = [];
    await assert.rejects(
      describeUploadedMediaCard(
        media,
        { path: boardPath, card },
        { apiKey: "k", fetchImpl: stubModel({ status: 500 }, calls) },
      ),
      /HTTP 500/,
    );
    assert.equal(
      await describeUploadedMediaCard(
        media,
        { path: boardPath, card },
        { apiKey: "k", fetchImpl: stubModel({ content: "   " }, calls) },
      ),
      null,
    );
    assert.equal(calls.length, 2);
    assert.equal(
      await describeUploadedMediaCard(
        media,
        { path: boardPath, card },
        { apiKey: "", fetchImpl: stubModel({ content: "never used" }, calls) },
      ),
      null,
    );
    assert.equal(calls.length, 2);
    assert.equal((await media.listMedia(boardPath)).cards[0]?.description, "IMG_2041.jpg");
  });
});

test("an audio file gets no model call and keeps its file name", async () => {
  await withUpload("jingle.mp3", async (media, card) => {
    const calls: Captured[] = [];
    const description = await describeUploadedMediaCard(
      media,
      { path: boardPath, card },
      { apiKey: "k", fetchImpl: stubModel({ content: "never used" }, calls) },
    );
    assert.equal(description, null);
    assert.equal(calls.length, 0);
    assert.equal((await media.listMedia(boardPath)).cards[0]?.description, "jingle.mp3");
  });
});
