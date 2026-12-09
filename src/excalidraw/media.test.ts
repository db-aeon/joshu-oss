import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { CwmInputError } from "./errors.js";
import { CwmMediaService, mediaFileSlug } from "./media.js";
import {
  THUMBNAIL_MAX_SIDE,
  makeThumbnailFile,
  mediaKindOfExtension,
  probeMediaFile,
  probeResultFromFfprobe,
  type MediaProbe,
} from "./mediaTools.js";
import { resolveCwmBoardPaths, resolveCwmMediaFilePath } from "./paths.js";
import { CwmBoardService } from "./service.js";
import { CwmBoardStore } from "./store.js";

const now = "2026-11-29T00:00:00.000Z";
const boardPath = "Planning/Water bottle pictures.excalidraw";

/** A probe that reads the kind from the extension, so these tests need no ffprobe. */
const probeByExtension: MediaProbe = async (file) => {
  const kind = mediaKindOfExtension(path.extname(file).slice(1));
  return kind === null ? null : kind === "picture" ? { kind } : { kind, durationSeconds: 8 };
};

interface Fixture {
  readonly root: string;
  readonly mediaFolder: string;
  readonly boards: CwmBoardService;
  readonly media: CwmMediaService;
  put(file: string, content?: string): Promise<void>;
}

async function withBoard(run: (fixture: Fixture) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "cwm-media-"));
  try {
    const store = new CwmBoardStore(root);
    const boards = new CwmBoardService(store, { now: () => now });
    await boards.createBoard({ path: boardPath });
    const mediaFolder = resolveCwmBoardPaths(root, boardPath).mediaFolderPath;
    await mkdir(mediaFolder, { recursive: true });
    const media = new CwmMediaService(store, {
      now: () => now,
      probe: probeByExtension,
      makeThumbnail: async (kind) => kind !== "audio",
    });
    await run({
      root,
      mediaFolder,
      boards,
      media,
      put: (file, content = "data") => writeFile(path.join(mediaFolder, file), content),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const isInputError = (pattern: RegExp) => (error: unknown) =>
  error instanceof CwmInputError && pattern.test(error.message);

test("the media folder is next to the whiteboard and has its name", () => {
  const paths = resolveCwmBoardPaths("/files", boardPath);
  assert.equal(paths.mediaFolderPath, "/files/Planning/Water bottle pictures.media");
  assert.equal(paths.mediaFolderRelativePath, "Planning/Water bottle pictures.media");
  assert.equal(paths.thumbnailsFolderPath, "/files/Planning/Water bottle pictures.media/.thumbs");
  assert.equal(
    resolveCwmMediaFilePath(paths, "obj-0001-bottle.png"),
    "/files/Planning/Water bottle pictures.media/obj-0001-bottle.png",
  );
  for (const file of ["../other.png", "/etc/passwd", "a/../../b.png", ".thumbs/obj-0001.jpg", "a\\b.png", ""]) {
    assert.throws(() => resolveCwmMediaFilePath(paths, file), CwmInputError, `path "${file}"`);
  }
});

test("the words of a description become a file name", () => {
  assert.equal(mediaFileSlug("Blue bottle on a rock next to a lake"), "blue-bottle-on-a-rock-next");
  assert.equal(mediaFileSlug("Café Münster: Frühstück!"), "cafe-munster-fruhstuck");
  assert.equal(mediaFileSlug("???"), "file");
});

test("ids count up, and the media file gets the id and words of the description", async () => {
  await withBoard(async ({ media, mediaFolder, put }) => {
    await put("upload-1.png");
    await put("upload-2.mp4");
    const first = await media.addMediaCard({
      path: boardPath,
      file: "upload-1.png",
      description: "Blue bottle on a rock",
      source: "companion",
    });
    assert.equal(first.created, true);
    assert.equal(first.card.id, "obj-0001");
    assert.equal(first.card.kind, "media");
    assert.equal(first.card.body, "Blue bottle on a rock");
    assert.deepEqual(first.card.media, {
      mediaKind: "picture",
      file: "obj-0001-blue-bottle-on-a-rock.png",
      thumbnail: ".thumbs/obj-0001.jpg",
      source: "companion",
    });

    const second = await media.addMediaCard({
      path: boardPath,
      file: "upload-2.mp4",
      description: "Hiker fills the bottle",
      source: "owner",
      mediaKind: "video",
    });
    assert.equal(second.card.id, "obj-0002");
    assert.equal(second.card.createdBy, "HUMAN");
    assert.equal(second.card.media?.durationSeconds, 8);
    assert.equal(second.workspace.mediaCounter, 2);

    const files = (await readdir(mediaFolder)).sort();
    assert.deepEqual(files, ["obj-0001-blue-bottle-on-a-rock.png", "obj-0002-hiker-fills-the-bottle.mp4"]);
  });
});

test("a deleted id is not used again", async () => {
  await withBoard(async ({ media, boards, put }) => {
    await put("a.png");
    await put("b.png");
    await put("c.png");
    await media.addMediaCard({ path: boardPath, file: "a.png", description: "One", source: "companion" });
    const second = await media.addMediaCard({ path: boardPath, file: "b.png", description: "Two", source: "companion" });
    await boards.propose({
      path: boardPath,
      headSequence: second.workspace.headSequence,
      actor: "HUMAN",
      operations: [{ type: "REMOVE_OBJECT", objectId: "obj-0002" }],
    });
    const third = await media.addMediaCard({ path: boardPath, file: "c.png", description: "Three", source: "companion" });
    assert.equal(third.card.id, "obj-0003");
  });
});

test("no media card without a media file", async () => {
  await withBoard(async ({ media, boards, root, mediaFolder, put }) => {
    const add = (file: string, extra = {}) =>
      media.addMediaCard({ path: boardPath, file, description: "A file", source: "companion", ...extra });

    await assert.rejects(add("missing.png"), isInputError(/does not exist/));

    await writeFile(path.join(root, "Planning", "secret.png"), "secret");
    await assert.rejects(add("../secret.png"), isInputError(/media folder/));

    await symlink(path.join(root, "Planning", "secret.png"), path.join(mediaFolder, "link.png"));
    await assert.rejects(add("link.png"), isInputError(/normal file/));

    await put("empty.png", "");
    await assert.rejects(add("empty.png"), isInputError(/empty/));

    await put("notes.txt");
    await assert.rejects(add("notes.txt"), isInputError(/not a picture, a video, or an audio file/));

    await put("clip.mp4");
    await assert.rejects(add("clip.mp4", { mediaKind: "picture" }), isInputError(/video file, not a picture file/));

    await put("photo.png");
    await assert.rejects(add("photo.png", { sceneId: "scene-9" }), isInputError(/no row "scene-9"/));

    const head = await boards.getHead(boardPath);
    assert.equal(head.workspace.headSequence, 0);
    assert.deepEqual(Object.keys(head.workspace.objects), []);
    // A refused file keeps its name.
    assert.ok((await readdir(mediaFolder)).includes("photo.png"));
  });
});

test("the same media file gives the same media card", async () => {
  await withBoard(async ({ media, put }) => {
    await put("upload.png");
    const first = await media.addMediaCard({
      path: boardPath,
      file: "upload.png",
      description: "Blue bottle",
      source: "companion",
    });
    const again = await media.addMediaCard({
      path: boardPath,
      file: first.card.media?.file ?? "",
      description: "Another description",
      source: "companion",
    });
    assert.equal(again.created, false);
    assert.equal(again.card.id, "obj-0001");
    assert.equal(again.card.body, "Blue bottle");
    assert.equal(
      Object.values(again.workspace.objects).filter((object) => object.kind === "media").length,
      1,
    );
  });
});

test("ffprobe answers are read as a picture, a video, or an audio file", () => {
  const video = { codec_type: "video", width: 1280, height: 720 };
  const audio = { codec_type: "audio" };
  assert.deepEqual(probeResultFromFfprobe({ streams: [video], format: { format_name: "png_pipe" } }), {
    kind: "picture",
  });
  assert.deepEqual(probeResultFromFfprobe({ streams: [video], format: { format_name: "image2" } }), {
    kind: "picture",
  });
  assert.deepEqual(
    probeResultFromFfprobe({
      streams: [video, audio],
      format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: "8.04" },
    }),
    { kind: "video", durationSeconds: 8.04 },
  );
  // The cover picture of an audio file does not make it a video.
  assert.deepEqual(
    probeResultFromFfprobe({
      streams: [{ ...video, disposition: { attached_pic: 1 } }, audio],
      format: { format_name: "mp3", duration: "20.5" },
    }),
    { kind: "audio", durationSeconds: 20.5 },
  );
  assert.equal(probeResultFromFfprobe({ streams: [], format: { format_name: "tty" } }), null);
  // A text file with a picture extension gives a video stream with no size.
  assert.equal(
    probeResultFromFfprobe({
      streams: [{ codec_type: "video", width: 0, height: 0 }],
      format: { format_name: "image2" },
    }),
    null,
  );
});

const hasFfmpeg =
  spawnSync("ffmpeg", ["-version"]).status === 0 && spawnSync("ffprobe", ["-version"]).status === 0;

test("ffmpeg makes thumbnails and reads lengths", { skip: hasFfmpeg ? false : "ffmpeg is not installed" }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cwm-thumbs-"));
  const make = (args: string[]) => execFileSync("ffmpeg", ["-y", "-loglevel", "error", ...args]);
  const sizeOf = (file: string): { width: number; height: number } => {
    const out = execFileSync("ffprobe", [
      "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "json", file,
    ]);
    return (JSON.parse(String(out)) as { streams: { width: number; height: number }[] }).streams[0]!;
  };
  try {
    const picture = path.join(dir, "picture.png");
    const video = path.join(dir, "clip.mp4");
    const shortVideo = path.join(dir, "short.mp4");
    const audio = path.join(dir, "voice.wav");
    const broken = path.join(dir, "broken.png");
    make(["-f", "lavfi", "-i", "testsrc=size=1600x900", "-frames:v", "1", picture]);
    make(["-f", "lavfi", "-i", "testsrc=size=1280x720:rate=10:duration=2", "-pix_fmt", "yuv420p", video]);
    make(["-f", "lavfi", "-i", "testsrc=size=640x360:rate=10:duration=0.5", "-pix_fmt", "yuv420p", shortVideo]);
    make(["-f", "lavfi", "-i", "sine=frequency=440:duration=3", audio]);
    await writeFile(broken, "this is not a picture");

    assert.deepEqual(await probeMediaFile(picture), { kind: "picture" });
    const probedVideo = await probeMediaFile(video);
    assert.equal(probedVideo?.kind, "video");
    assert.ok(Math.abs((probedVideo?.durationSeconds ?? 0) - 2) < 0.3);
    const probedAudio = await probeMediaFile(audio);
    assert.equal(probedAudio?.kind, "audio");
    assert.ok(Math.abs((probedAudio?.durationSeconds ?? 0) - 3) < 0.3);
    assert.equal(await probeMediaFile(broken), null);

    const pictureThumb = path.join(dir, ".thumbs", "obj-0001.jpg");
    assert.equal(await makeThumbnailFile("picture", picture, pictureThumb), true);
    assert.deepEqual(sizeOf(pictureThumb), { width: THUMBNAIL_MAX_SIDE, height: 288 });

    const videoThumb = path.join(dir, ".thumbs", "obj-0002.jpg");
    assert.equal(await makeThumbnailFile("video", video, videoThumb), true);
    assert.deepEqual(sizeOf(videoThumb), { width: THUMBNAIL_MAX_SIDE, height: 288 });

    // A video shorter than one second still gives a frame.
    const shortThumb = path.join(dir, ".thumbs", "obj-0003.jpg");
    assert.equal(await makeThumbnailFile("video", shortVideo, shortThumb), true);
    assert.ok((await stat(shortThumb)).size > 0);

    assert.equal(await makeThumbnailFile("audio", audio, path.join(dir, ".thumbs", "obj-0004.jpg")), false);
    assert.equal(await makeThumbnailFile("picture", broken, path.join(dir, ".thumbs", "obj-0005.jpg")), false);
    assert.deepEqual((await readdir(path.join(dir, ".thumbs"))).sort(), [
      "obj-0001.jpg",
      "obj-0002.jpg",
      "obj-0003.jpg",
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a media card is still added when the thumbnail fails", async () => {
  await withBoard(async ({ root, put }) => {
    const media = new CwmMediaService(new CwmBoardStore(root), {
      now: () => now,
      probe: probeByExtension,
      makeThumbnail: async () => false,
    });
    await put("broken.png");
    const result = await media.addMediaCard({
      path: boardPath,
      file: "broken.png",
      description: "A picture that ffmpeg cannot read",
      source: "owner",
    });
    assert.equal(result.created, true);
    assert.equal(result.card.media?.thumbnail, undefined);
    assert.equal(result.card.media?.file, "obj-0001-a-picture-that-ffmpeg-cannot-read.png");
  });
});
