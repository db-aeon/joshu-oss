import assert from "node:assert/strict";
import test from "node:test";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { MediaViewerView, checkMediaFile, type MediaFileState, type MediaViewerCard } from "./MediaViewer";

const fileUrl = "/joshu/api/excalidraw/media/file?path=Planning%2Fad.excalidraw&id=obj-0002";
const downloadUrl = `${fileUrl}&download=1`;

function render(card: MediaViewerCard, fileState: MediaFileState = { kind: "ready" }): string {
  return renderToStaticMarkup(
    createElement(MediaViewerView, { card, fileUrl, downloadUrl, fileState, onClose: () => undefined }),
  );
}

const picture: MediaViewerCard = {
  id: "obj-0002",
  mediaKind: "picture",
  description: "A dog on a red sofa",
  fileName: "obj-0002-a-dog-on-a-red-sofa.png",
};

test("a picture is shown at full size with the description, the id, and the download button", () => {
  const html = render(picture);
  assert.match(html, /<img[^>]+class="media-viewer-picture"[^>]+src="[^"]*id=obj-0002"/);
  assert.match(html, /alt="A dog on a red sofa"/);
  assert.match(html, /Picture <code>obj-0002<\/code>/);
  assert.match(html, /<p class="media-viewer-description">A dog on a red sofa<\/p>/);
  assert.match(html, /<a class="media-viewer-download" href="[^"]*download=1" download="obj-0002-a-dog-on-a-red-sofa.png">Download<\/a>/);
  assert.match(html, /role="dialog" aria-modal="true"/);
});

test("a video gets a player that also plays inside the page of a phone", () => {
  const html = render({ ...picture, id: "obj-0003", mediaKind: "video", fileName: "obj-0003-clip.mp4" });
  assert.match(html, /<video[^>]+class="media-viewer-video"/);
  assert.match(html, /controls=""/);
  assert.match(html, /playsInline=""/i);
  assert.match(html, /Video <code>obj-0003<\/code>/);
});

test("an audio file gets a player", () => {
  const html = render({ ...picture, id: "obj-0004", mediaKind: "audio", fileName: "obj-0004-voice.mp3" });
  assert.match(html, /<audio[^>]+class="media-viewer-audio"[^>]+controls=""/);
  assert.match(html, /Audio <code>obj-0004<\/code>/);
});

test("a missing media file names the file and the folder, says what to do, and has no download button", () => {
  const html = render(picture, {
    kind: "missing",
    file: "obj-0002-a-dog-on-a-red-sofa.png",
    folder: "Planning/ad.media",
  });
  assert.match(html, /role="alert"/);
  assert.match(html, /<code>obj-0002-a-dog-on-a-red-sofa.png<\/code> is not in the folder <code>Planning\/ad.media<\/code>/);
  assert.match(html, /Put the file back into the folder to open it here\./);
  assert.doesNotMatch(html, /media-viewer-download/);
  assert.doesNotMatch(html, /<img/);
  // The description and the id stay, so the owner knows which media card it is.
  assert.match(html, /A dog on a red sofa/);
});

test("while the box is asked, the media viewer says that it opens the file", () => {
  const html = render(picture, { kind: "checking" });
  assert.match(html, /role="status"[^>]*>Opening the file/);
  assert.doesNotMatch(html, /media-viewer-download/);
});

test("the check reads the missing file answer of the box", async () => {
  const realFetch = globalThis.fetch;
  const controller = new AbortController();
  try {
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      assert.equal((init?.headers as Record<string, string>).Range, "bytes=0-0");
      return new Response(
        JSON.stringify({
          ok: false,
          code: "MEDIA_FILE_MISSING",
          details: { file: "obj-0002-a.png", folder: "Planning/ad.media" },
        }),
        { status: 404, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;
    assert.deepEqual(await checkMediaFile(fileUrl, controller.signal), {
      kind: "missing",
      file: "obj-0002-a.png",
      folder: "Planning/ad.media",
    });

    globalThis.fetch = (async () => new Response("x", { status: 206 })) as typeof fetch;
    assert.deepEqual(await checkMediaFile(fileUrl, controller.signal), { kind: "ready" });

    globalThis.fetch = (async () => {
      throw new Error("offline");
    }) as typeof fetch;
    const failed = await checkMediaFile(fileUrl, controller.signal);
    assert.equal(failed.kind, "error");
  } finally {
    globalThis.fetch = realFetch;
  }
});
