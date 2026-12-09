/**
 * Tests of the media route for audio, a whiteboard, and reference inputs (change
 * media-studio-board, tasks 6.1 to 6.4). The tests of the picture and the video path without a
 * whiteboard, and of the safe download, are in scripts/test-content-router.mjs.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { CwmMediaService } from "../excalidraw/media.js";
import {
  convertAudioToMp3,
  makeReferenceCopy,
  mediaKindOfExtension,
  probeMediaFile,
  REFERENCE_MAX_SIDE,
  type MediaProbe,
} from "../excalidraw/mediaTools.js";
import { resolveCwmBoardPaths } from "../excalidraw/paths.js";
import { CwmBoardService } from "../excalidraw/service.js";
import { CwmBoardStore } from "../excalidraw/store.js";
import { RouterError, type RouterCallRequest, type RouterClient } from "./client.js";
import {
  capabilityOfKind,
  findMediaInReply,
  makeMedia,
  parseMediaRequest,
  rawAudioFormat,
  registerRouterMediaRoutes,
  type MediaDeps,
  type MediaRequest,
  type MediaResult,
} from "./media.js";

const boardPath = "Planning/Spring campaign.excalidraw";
const otherBoardPath = "Planning/Other.excalidraw";

/** The catalog of the tests: each provider endpoint with its capabilities. */
const CATALOG: Record<string, string[]> = {
  "minimax.voice-gen.speech-2-8-turbo": ["voice-gen.speech-2-8-turbo.generate"],
  "google-ai.voice-gen.gemini-3-8-flash-lite-tts": ["voice-gen.gemini-3-8-flash-lite-tts.generate"],
  "google-ai.music-gen.lyria-3-clip": ["music-gen.lyria-3-clip.generate"],
  "explorium.businesses.profile": ["company.profile"],
  "fal.fal-ai.flux-2.flash": ["image.generate"],
  "fal.fal-ai.flux-kontext": ["image.from_image"],
  "fal.fal-ai.nano-banana-pro": ["image.generate"],
  "google-ai.image-gen.gemini-3-1-flash-image": ["image-gen.gemini-3-1-flash-image.generate"],
  "fal.fal-ai.bytedance.seedance.v1.pro.fast.image-to-video": ["video.from_image"],
};

/** The inputs that the catalog lists for a provider endpoint. An endpoint with no entry lists none. */
const INPUTS: Record<string, unknown> = {
  "fal.fal-ai.flux-2.flash": { type: "object", properties: { prompt: { type: "string" }, image_size: { type: "string" } }, required: ["prompt"] },
  "fal.fal-ai.flux-kontext": { type: "object", properties: { prompt: { type: "string" }, image_url: { type: "string" } }, required: ["prompt", "image_url"] },
  // The made-up inputs that the catalog listed for each fal.ai provider endpoint on 2026-12-01.
  "fal.fal-ai.nano-banana-pro": { type: "object", properties: { prompt: { type: "string" }, image_url: { type: "string" } }, required: ["prompt"] },
  "minimax.voice-gen.speech-2-8-turbo": { type: "object", properties: { text: { type: "string" }, model: { type: "string" }, voice_setting: { type: "object" }, output_format: { type: "string" } }, required: ["model", "text"] },
};

/** The reply of the MiniMax voice purchase of task 1.2 on a box, with a link that has no secret. */
const MINIMAX_REPLY = {
  data: { audio: "https://minimax-audio.example/audio%2Feffect%2F075cd783_9226.mp3?Expires=1&Signature=x", status: 2, ced: "" },
  extra_info: { audio_length: 2772, audio_sample_rate: 32000, audio_size: 46068, bitrate: 128000, audio_format: "mp3", audio_channel: 1 },
  trace_id: "075cd783",
  base_resp: { status_code: 0, status_msg: "success" },
};
/** The fal replies of task 1.1 on a box. */
const FAL_IMAGE_REPLY = {
  images: [{ url: "https://v3b.fal.media/files/b/0ab49063/guPByFvF.png", content_type: "image/png", file_name: "guPByFvF.png", file_size: null, width: 1024, height: 576 }],
  timings: { inference: 0.87 },
  seed: 1235738016,
  prompt: "Redraw this picture as a soft watercolor painting.",
};
const FAL_VIDEO_REPLY = {
  video: { url: "https://v3b.fal.media/files/b/0ab4906f/mq1a6_video.mp4", content_type: "video/mp4", file_name: "video.mp4", file_size: 2270592 },
  seed: 975986631,
};
/** A Gemini answer with the audio inside, as the catalog describes it. */
const geminiReply = (mimeType: string, data: Buffer) => ({
  candidates: [{ content: { parts: [{ text: "Here is the audio." }, { inlineData: { mimeType, data: data.toString("base64") } }] } }],
  usageMetadata: { totalTokenCount: 12 },
});

const probeByExtension: MediaProbe = async (file) => {
  const kind = mediaKindOfExtension(path.extname(file).slice(1));
  if (kind === null) return null;
  if ((await readFile(file)).subarray(0, 9).toString("utf8") === "not media") return null;
  return kind === "picture" ? { kind } : { kind, durationSeconds: 5 };
};

interface Fixture {
  readonly root: string;
  readonly desktop: string;
  readonly mediaFolder: string;
  readonly media: CwmMediaService;
  readonly calls: RouterCallRequest[];
  readonly downloads: string[];
  /** The reply of the next purchase. */
  reply: unknown;
  deps(over?: Partial<MediaDeps>): MediaDeps;
  make(request: Record<string, unknown>, over?: Partial<MediaDeps>): Promise<MediaResult>;
  /** Put a file of the owner on the whiteboard as a media card, and return its id. */
  addCard(file: string, description: string, board?: string): Promise<string>;
}

async function withBoard(run: (fixture: Fixture) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "router-media-"));
  const desktop = path.join(root, "Desktop");
  const boards = new CwmBoardService(new CwmBoardStore(root));
  await boards.createBoard({ path: boardPath });
  await boards.createBoard({ path: otherBoardPath });
  const media = new CwmMediaService(boards.store, { probe: probeByExtension, makeThumbnail: async () => false });
  const mediaFolder = resolveCwmBoardPaths(root, boardPath).mediaFolderPath;
  const calls: RouterCallRequest[] = [];
  const downloads: string[] = [];
  const client: RouterClient = {
    async call(request) {
      calls.push(request);
      return { call_id: "rc_1", endpoint: request.endpoint === "auto" ? "fal.fal-ai.flux-2.flash" : request.endpoint, capability: request.capability ?? "", channel: "treg", cost_usd: 0.003, body: fixture.reply };
    },
    async search() {
      throw new Error("not used");
    },
    async endpoint(id) {
      return CATALOG[id] ? ({ id, capabilities: CATALOG[id], inputs: INPUTS[id] ?? {} } as never) : null;
    },
  };
  const fetchImpl = (async (url: string) => {
    downloads.push(url);
    const type = url.includes(".mp3") ? "audio/mpeg" : url.includes(".mp4") ? "video/mp4" : "image/png";
    return new Response(Buffer.from(`FILE ${type}`), { status: 200, headers: { "content-type": type } });
  }) as unknown as typeof fetch;
  const fixture: Fixture = {
    root,
    desktop,
    mediaFolder,
    media,
    calls,
    downloads,
    reply: FAL_IMAGE_REPLY,
    deps: (over = {}) => ({
      client,
      desktopRoot: desktop,
      boards: media,
      fetchImpl,
      lookup: async () => ["151.101.1.1"],
      whiteboardLink: (board, open) => `https://box.example.com/joshu/whiteboard?path=${encodeURIComponent(board)}${open ? `&open=${open}` : ""}`,
      referenceCopy: async (file) => Buffer.from(`JPEG of ${path.basename(file)}`),
      convertAudio: async () => {
        throw new Error("no conversion expected");
      },
      now: () => new Date("2026-11-30T12:00:00Z"),
      ...over,
    }),
    async make(request, over) {
      const parsed = parseMediaRequest(request);
      if (typeof parsed === "string") return { ok: false, status: 400, error: parsed };
      return makeMedia(parsed, fixture.deps(over));
    },
    async addCard(file, description, board = boardPath) {
      const folder = resolveCwmBoardPaths(root, board).mediaFolderPath;
      await mkdir(folder, { recursive: true });
      await writeFile(path.join(folder, file), `bytes of ${file}`);
      return (await media.addMediaCard({ path: board, file, description, source: "owner" })).card.id;
    },
  };
  try {
    await run(fixture);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const voice = { kind: "audio", prompt: "Welcome to the spring sale.", endpoint: "minimax.voice-gen.speech-2-8-turbo" };

test("the capability of a provider endpoint must fit the kind", () => {
  assert.equal(capabilityOfKind("image", ["image.generate"]), "image.generate");
  assert.equal(capabilityOfKind("image", ["image.from_image"]), "image.from_image");
  assert.equal(capabilityOfKind("image", ["image-gen.gemini-3-1-flash-image.generate"]), "image-gen.gemini-3-1-flash-image.generate");
  assert.equal(capabilityOfKind("video", ["video-gen.task.status"]), null, "a status call is no purchase of a video");
  assert.equal(capabilityOfKind("video", ["x.search", "video.from_image"]), "video.from_image");
  assert.equal(capabilityOfKind("audio", ["voice-gen.speech-2-8-turbo.generate"]), "voice-gen.speech-2-8-turbo.generate");
  assert.equal(capabilityOfKind("audio", ["music-gen.lyria-3-clip.generate"]), "music-gen.lyria-3-clip.generate");
  assert.equal(capabilityOfKind("audio", ["company.profile", "video.generate"]), null);
  assert.equal(capabilityOfKind("image", ["video.generate"]), null);
  assert.equal(capabilityOfKind("video", undefined), null);
});

test("the file of a reply is found with no rule for a provider", () => {
  // The replies that the purchases on a box gave.
  assert.deepEqual(findMediaInReply(MINIMAX_REPLY, "audio"), { from: "link", url: MINIMAX_REPLY.data.audio });
  assert.deepEqual(findMediaInReply(FAL_IMAGE_REPLY, "image"), { from: "link", url: FAL_IMAGE_REPLY.images[0]!.url, type: "image/png" });
  assert.deepEqual(findMediaInReply(FAL_VIDEO_REPLY, "video"), { from: "link", url: FAL_VIDEO_REPLY.video.url, type: "video/mp4" });
  // The fal replies of the older tests: a link with an extension and no media type.
  assert.deepEqual(findMediaInReply({ images: [{ url: "https://fal.media/files/a/b.png" }] }, "image"), { from: "link", url: "https://fal.media/files/a/b.png" });
  assert.deepEqual(findMediaInReply({ video: { url: "https://fal.media/files/c/d.mp4" } }, "video"), { from: "link", url: "https://fal.media/files/c/d.mp4" });
  // A link with no extension counts below a field that names the kind, and not elsewhere.
  assert.deepEqual(findMediaInReply({ status: "https://x.example/status/1", video: { url: "https://x.example/files/77" } }, "video"), { from: "link", url: "https://x.example/files/77" });
  assert.equal(findMediaInReply({ status: "https://x.example/status/1" }, "video"), null);
  // A reply for a video also has a cover picture: each kind takes its own file.
  const both = { thumbnail: { url: "https://x.example/cover.jpg" }, video: { url: "https://x.example/clip.mp4" } };
  assert.equal((findMediaInReply(both, "video") as { url: string }).url, "https://x.example/clip.mp4");
  assert.equal((findMediaInReply(both, "image") as { url: string }).url, "https://x.example/cover.jpg");
  // Data inside the reply: a part with a media type and base64 text, or a data URI.
  const inline = findMediaInReply(geminiReply("audio/mpeg", Buffer.from("MP3 bytes")), "audio");
  assert.deepEqual(inline, { from: "data", base64: Buffer.from("MP3 bytes").toString("base64"), type: "audio/mpeg" });
  assert.deepEqual(findMediaInReply({ audio: `data:audio/L16;rate=24000;base64,${Buffer.from("pcm").toString("base64")}` }, "audio"), {
    from: "data",
    base64: Buffer.from("pcm").toString("base64"),
    type: "audio/l16;rate=24000",
  });
  assert.equal(findMediaInReply(geminiReply("audio/mpeg", Buffer.from("MP3 bytes")), "image"), null, "audio is not a picture");
  assert.equal(findMediaInReply({ text: "no file" }, "audio"), null);
  assert.deepEqual(rawAudioFormat("audio/L16;codec=pcm;rate=24000"), { sampleRate: 24000, channels: 1 });
  assert.deepEqual(rawAudioFormat("audio/pcm;rate=44100;channels=2"), { sampleRate: 44100, channels: 2 });
  assert.equal(rawAudioFormat("audio/mpeg"), null);
});

test("an audio request needs a provider endpoint of a voice or a music capability", async () => {
  await withBoard(async (f) => {
    assert.match(parseMediaRequest({ kind: "audio", prompt: "x" }) as string, /needs a provider endpoint/);
    assert.match(parseMediaRequest({ kind: "audio", prompt: "x", endpoint: "auto" }) as string, /needs a provider endpoint/);
    // Scenario "Another paid provider endpoint": a data endpoint is refused, and nothing is bought.
    const data = await f.make({ ...voice, endpoint: "explorium.businesses.profile" });
    assert.deepEqual([data.ok, (data as { status: number }).status], [false, 400]);
    assert.match((data as { error: string }).error, /voice or a music capability/);
    const picture = await f.make({ ...voice, endpoint: "fal.fal-ai.flux-2.flash" });
    assert.equal(picture.ok, false, "a picture endpoint is not an audio endpoint");
    const unknown = await f.make({ ...voice, endpoint: "nobody.voice-gen.x" });
    assert.equal(unknown.ok, false);
    assert.equal(f.calls.length, 0, "the usage wallet has no purchase");
  });
});

test("a voiceover whose reply has a link is downloaded and saved as an MP3 file", async () => {
  await withBoard(async (f) => {
    f.reply = MINIMAX_REPLY;
    const result = await f.make({ ...voice, options: { output_format: "url", text: voice.prompt } });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    // The provider endpoint lists its inputs, and `prompt` is not one of them, so the route does
    // not send the request text as `prompt`. The caller passes the words as `text` in the options.
    assert.deepEqual(f.calls[0], {
      endpoint: voice.endpoint,
      capability: "voice-gen.speech-2-8-turbo.generate",
      params: { output_format: "url", text: voice.prompt },
    });
    assert.deepEqual(f.downloads, [MINIMAX_REPLY.data.audio]);
    assert.match(result.desktopPath ?? "", /^audio-20261130-120000-[0-9a-f]{6}\.mp3$/);
    assert.equal(readFileSync(result.path, "utf8"), "FILE audio/mpeg");
    assert.equal(result.costUsd, 0.003);
  });
});

test("audio inside the reply is saved, and the answer has no file data", async () => {
  await withBoard(async (f) => {
    const sound = Buffer.from("MP3 bytes of a piece of music ".repeat(40));
    f.reply = geminiReply("audio/mpeg", sound);
    const result = await f.make({ kind: "audio", prompt: "calm piano", endpoint: "google-ai.music-gen.lyria-3-clip" });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(readFileSync(result.path), sound);
    assert.ok(result.path.endsWith(".mp3"));
    assert.equal(f.downloads.length, 0, "nothing to download");
    const answer = JSON.stringify(result);
    assert.ok(!answer.includes(sound.toString("base64").slice(0, 40)), "the answer has no audio data");
    assert.ok(answer.length < 600);
    assert.equal(result.url, undefined);
  });
});

test("raw audio samples and audio that a browser cannot play become an MP3 file", async () => {
  await withBoard(async (f) => {
    const converted: { bytes: number; raw: unknown }[] = [];
    const convertAudio: MediaDeps["convertAudio"] = async (bytes, raw) => {
      converted.push({ bytes: bytes.length, raw });
      return Buffer.from("MP3 from ffmpeg");
    };
    f.reply = geminiReply("audio/L16;codec=pcm;rate=24000", Buffer.alloc(4800));
    const raw = await f.make({ ...voice, endpoint: "google-ai.voice-gen.gemini-3-8-flash-lite-tts" }, { convertAudio });
    assert.equal(raw.ok, true);
    if (!raw.ok) return;
    assert.deepEqual(converted[0], { bytes: 4800, raw: { sampleRate: 24000, channels: 1 } });
    assert.ok(raw.path.endsWith(".mp3"));
    assert.equal(readFileSync(raw.path, "utf8"), "MP3 from ffmpeg");

    f.reply = geminiReply("audio/aac", Buffer.from("AAC bytes"));
    const aac = await f.make(voice, { convertAudio });
    assert.equal(aac.ok, true);
    assert.deepEqual(converted[1], { bytes: 9, raw: undefined }, "ffmpeg reads the type of other audio from the bytes");

    f.reply = geminiReply("audio/wav", Buffer.from("RIFF"));
    const wav = await f.make(voice, { convertAudio });
    assert.ok(wav.ok && wav.path.endsWith(".wav"), "a type that a browser plays is saved as it is");
    assert.equal(converted.length, 2);

    f.reply = geminiReply("audio/aac", Buffer.from("AAC bytes"));
    const broken = await f.make(voice, { convertAudio: async () => { throw new Error("Invalid data found"); } });
    assert.deepEqual([broken.ok, (broken as { status: number }).status], [false, 502]);
    assert.match((broken as { error: string }).error, /cannot be saved as an MP3 file: Invalid data found/);
  });
});

test("audio that is larger than 25 MB is not saved, and the error names the limit", async () => {
  await withBoard(async (f) => {
    const before = existsSync(f.desktop) ? readdirSync(f.desktop).length : 0;
    // Data inside the reply.
    f.reply = geminiReply("audio/mpeg", Buffer.alloc(26 * 1024 * 1024, 1));
    const inline = await f.make(voice);
    assert.equal(inline.ok, false);
    assert.match((inline as { error: string }).error, /too large \(the limit is 25 MB\)/);
    // A link: the size in the header, and the size of the stream.
    f.reply = MINIMAX_REPLY;
    const declared = (async () => new Response(Buffer.from("x"), { status: 200, headers: { "content-type": "audio/mpeg", "content-length": String(26 * 1024 * 1024) } })) as unknown as typeof fetch;
    assert.match(((await f.make(voice, { fetchImpl: declared })) as { error: string }).error, /the limit is 25 MB/);
    const streamed = (async () =>
      new Response(new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(1024 * 1024)); } }), { status: 200, headers: { "content-type": "audio/mpeg" } })) as unknown as typeof fetch;
    assert.match(((await f.make(voice, { fetchImpl: streamed })) as { error: string }).error, /the limit is 25 MB/);
    assert.equal(existsSync(f.desktop) ? readdirSync(f.desktop).length : 0, before, "no file is saved");
  });
});

test("a picture for a whiteboard goes to its media folder and gets its media card", async () => {
  await withBoard(async (f) => {
    const result = await f.make({ kind: "image", prompt: "a blue bottle on a rock, lake, morning light", board: boardPath, description: "Blue bottle on a rock next to a lake" });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.id, "obj-0001");
    assert.equal(result.board, boardPath);
    assert.equal(result.file, "Planning/Spring campaign.media/obj-0001-blue-bottle-on-a-rock-next.png");
    assert.equal(result.path, path.join(f.mediaFolder, "obj-0001-blue-bottle-on-a-rock-next.png"));
    assert.equal(result.link, `https://box.example.com/joshu/whiteboard?path=${encodeURIComponent(boardPath)}`);
    assert.equal(result.cardLink, `${result.link}&open=obj-0001`);
    assert.equal(result.desktopPath, undefined);
    assert.deepEqual(readdirSync(f.mediaFolder).filter((name) => !name.startsWith(".")), ["obj-0001-blue-bottle-on-a-rock-next.png"], "the file has its final name");
    assert.ok(!existsSync(f.desktop), "nothing goes to the Desktop");
    const listed = await f.media.listMedia(boardPath);
    assert.deepEqual(
      listed.cards.map((card) => [card.id, card.mediaKind, card.description, card.source]),
      [["obj-0001", "picture", "Blue bottle on a rock next to a lake", "companion"]],
    );
    // The default link of a box: the address of the box and the whiteboard view.
    process.env.CUSTOMER_DOMAIN = "box.example.com";
    process.env.PUBLIC_BASE_PATH = "/joshu";
    try {
      const real = await f.make({ kind: "image", prompt: "x", board: boardPath, description: "Second picture" }, { whiteboardLink: undefined as never });
      assert.ok(real.ok);
      assert.equal(real.ok && real.cardLink, "https://box.example.com/joshu/whiteboard?path=Planning%2FSpring+campaign.excalidraw&open=obj-0002");
    } finally {
      delete process.env.CUSTOMER_DOMAIN;
      delete process.env.PUBLIC_BASE_PATH;
    }
  });
});

test("a clip of a scene belongs to the row of that scene, and a reference picture has its role", async () => {
  await withBoard(async (f) => {
    await f.media.setStoryboard({ path: boardPath, scenes: [{ sees: "A hiker", hears: "Wind", seconds: 5 }, { sees: "The bottle", hears: "Water", seconds: 5 }] });
    f.reply = FAL_VIDEO_REPLY;
    const clip = await f.make({ kind: "video", prompt: "the hiker drinks", board: boardPath, description: "The hiker drinks from the bottle", scene: 2 });
    assert.equal(clip.ok, true);
    const listed = await f.media.listMedia(boardPath);
    assert.equal(listed.cards[0]?.sceneId, "scene-2");
    assert.deepEqual(listed.storyboard?.scenes.map((row) => row.mediaCardIds), [[], [clip.ok ? clip.id : ""]]);

    // A row that the storyboard does not have is refused before the purchase.
    const calls = f.calls.length;
    const missing = await f.make({ kind: "video", prompt: "x", board: boardPath, description: "A clip", scene: 7 });
    assert.deepEqual([missing.ok, (missing as { status: number }).status], [false, 400]);
    assert.match((missing as { error: string }).error, /has no row 7/);
    assert.equal(f.calls.length, calls);

    f.reply = FAL_IMAGE_REPLY;
    const reference = await f.make({ kind: "image", prompt: "the hiker, front view", board: boardPath, description: "The hiker", role: "reference" });
    assert.ok(reference.ok);
    assert.equal((await f.media.listMedia(boardPath)).cards.find((card) => card.id === (reference.ok ? reference.id : ""))?.role, "reference");
  });
});

test("a whiteboard that does not exist is refused before the purchase", async () => {
  await withBoard(async (f) => {
    const result = await f.make({ kind: "image", prompt: "x", board: "Planning/Nothing.excalidraw", description: "A picture" });
    assert.deepEqual([result.ok, (result as { status: number }).status, (result as { kind?: string }).kind], [false, 404, "unknown whiteboard"]);
    assert.match((result as { error: string }).error, /Planning\/Nothing\.excalidraw does not exist/);
    const outside = await f.make({ kind: "image", prompt: "x", board: "../outside.excalidraw", description: "A picture" });
    assert.equal(outside.ok, false);
    assert.equal(f.calls.length, 0, "the usage wallet has no purchase");
    // Requests that the route refuses at once.
    assert.match(parseMediaRequest({ kind: "image", prompt: "x", board: boardPath }) as string, /needs description/);
    assert.match(parseMediaRequest({ kind: "image", prompt: "x", board: boardPath, description: "d".repeat(2001) }) as string, /at most 2000 characters/);
    assert.match(parseMediaRequest({ kind: "image", prompt: "x", scene: 2 }) as string, /need board/);
    assert.match(parseMediaRequest({ kind: "image", prompt: "x", board: boardPath, description: "d", scene: "two" }) as string, /number of a storyboard row/);
    assert.match(parseMediaRequest({ kind: "video", prompt: "x", board: boardPath, description: "d", role: "reference" }) as string, /only a picture/);
  });
});

test("a request without a whiteboard saves the file on the Desktop and adds no media card", async () => {
  await withBoard(async (f) => {
    const result = await f.make({ kind: "image", prompt: "a red bicycle" }, { boards: null });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(path.dirname(result.path), f.desktop);
    assert.match(result.desktopPath ?? "", /^image-20261130-120000-[0-9a-f]{6}\.png$/);
    assert.equal(result.id, undefined);
    assert.equal(result.link, undefined);
    assert.equal((await f.media.listMedia(boardPath)).cards.length, 0);
    assert.deepEqual(f.calls[0], { endpoint: "auto", capability: "image.generate", params: { prompt: "a red bicycle" } });
  });
});

test("a paid file that is not of the kind is removed, and each other paid file stays", async () => {
  await withBoard(async (f) => {
    // The provider sent a page of text under a picture link.
    const page = (async () => new Response(Buffer.from("not media"), { status: 200, headers: { "content-type": "image/png" } })) as unknown as typeof fetch;
    const unusable = await f.make({ kind: "image", prompt: "x", board: boardPath, description: "A picture" }, { fetchImpl: page });
    assert.deepEqual([unusable.ok, (unusable as { status: number }).status], [false, 502]);
    assert.match((unusable as { error: string }).error, /was paid and is not usable/);
    assert.deepEqual(readdirSync(f.mediaFolder).filter((name) => !name.startsWith(".")), []);
    // The storyboard row of the request was removed during the purchase: the paid file stays.
    await f.media.setStoryboard({ path: boardPath, scenes: [{ sees: "A", hears: "B", seconds: 5 }, { sees: "C", hears: "D", seconds: 5 }] });
    const shorter: MediaDeps["boards"] = {
      store: f.media.store,
      listMedia: f.media.listMedia.bind(f.media),
      resolveMediaCardFile: f.media.resolveMediaCardFile.bind(f.media),
      addMediaCard: async (input) => {
        await f.media.setStoryboard({ path: boardPath, scenes: [{ sees: "A", hears: "B", seconds: 5 }] });
        return f.media.addMediaCard(input);
      },
    };
    const lateRow = await f.make({ kind: "image", prompt: "x", board: boardPath, description: "A picture of scene 2", scene: 2 }, { boards: shorter });
    assert.deepEqual([lateRow.ok, (lateRow as { status: number }).status], [false, 500]);
    assert.match((lateRow as { error: string }).error, /is in the media folder as incoming-[0-9a-f]{8}\.png/);
    const afterLateRow = readdirSync(f.mediaFolder).filter((name) => !name.startsWith("."));
    assert.equal(afterLateRow.length, 1, "the paid file is kept");
    await rm(path.join(f.mediaFolder, afterLateRow[0]!));
    // The media card cannot be written: the file stays, and the error names it.
    const failing = { ...f.media, store: f.media.store, listMedia: f.media.listMedia.bind(f.media), resolveMediaCardFile: f.media.resolveMediaCardFile.bind(f.media), addMediaCard: async () => { throw new Error("disk full"); } };
    const kept = await f.make({ kind: "image", prompt: "x", board: boardPath, description: "A picture" }, { boards: failing as never });
    assert.deepEqual([kept.ok, (kept as { status: number }).status], [false, 500]);
    const left = readdirSync(f.mediaFolder).filter((name) => !name.startsWith("."));
    assert.equal(left.length, 1);
    assert.match(left[0]!, /^incoming-[0-9a-f]{8}\.png$/);
    assert.ok((kept as { error: string }).error.includes(left[0]!));
  });
});

test("a media card of the whiteboard is a reference input of a purchase", async () => {
  await withBoard(async (f) => {
    const photo = await f.addCard("bottle.jpg", "Photo of the bottle");
    const second = await f.addCard("label.png", "Photo of the label");
    // Scenario "Product photo as a reference": one id for one input.
    const result = await f.make({
      kind: "image",
      prompt: "the bottle on a rock",
      endpoint: "fal.fal-ai.flux-kontext",
      options: { image_url: "ignored", guidance_scale: 3 },
      board: boardPath,
      description: "The bottle on a rock",
      inputs: { image_url: photo },
    });
    assert.equal(result.ok, true);
    const params = f.calls[0]!.params;
    assert.equal(f.calls[0]!.capability, "image.from_image");
    assert.equal(params.image_url, `data:image/jpeg;base64,${Buffer.from("JPEG of obj-0001-photo-of-the-bottle.jpg").toString("base64")}`);
    assert.equal(params.guidance_scale, 3);
    assert.equal(params.prompt, "the bottle on a rock");
    assert.equal(result.ok && result.id, "obj-0003", "the new picture is a new media card on the same whiteboard");
    assert.ok(!JSON.stringify(result).includes("base64"), "the answer has no file data");

    // A list of ids stays a list, for an input that takes more than one picture.
    f.reply = FAL_VIDEO_REPLY;
    await f.make({ kind: "video", prompt: "x", endpoint: "fal.fal-ai.bytedance.seedance.v1.pro.fast.image-to-video", board: boardPath, description: "A clip", inputs: { image_urls: [photo, second] } });
    const list = f.calls[1]!.params.image_urls as string[];
    assert.equal(f.calls[1]!.capability, "video.from_image");
    assert.equal(list.length, 2);
    assert.ok(list.every((item) => item.startsWith("data:image/jpeg;base64,")));
  });
});

test("a file path, another kind, and a media card of another whiteboard are refused as a reference input", async () => {
  await withBoard(async (f) => {
    const photo = await f.addCard("bottle.jpg", "Photo of the bottle");
    const clip = await f.addCard("walk.mp4", "A walk");
    await f.addCard("a.jpg", "First", otherBoardPath);
    await f.addCard("b.jpg", "Second", otherBoardPath);
    const third = await f.addCard("c.jpg", "Third", otherBoardPath);
    assert.equal(third, "obj-0003");
    const base = { kind: "image", prompt: "x", endpoint: "fal.fal-ai.flux-kontext", board: boardPath, description: "A picture" };
    const copies: string[] = [];
    const referenceCopy = async (file: string) => {
      copies.push(file);
      return Buffer.from("JPEG");
    };

    // Scenario "A file path as a reference": a path and a link are no media card id.
    for (const value of ["Desktop/passport.jpg", "/home/owner/Desktop/passport.jpg", "../bottle.jpg", "https://x.example/a.jpg", "obj-1", 7]) {
      const refused = await f.make({ ...base, inputs: { image_url: value } }, { referenceCopy });
      assert.equal(refused.ok, false, String(value));
      assert.match((refused as { error: string }).error, /must be the id of a media card/, String(value));
    }
    // Scenario "A video as a reference".
    const video = await f.make({ ...base, inputs: { image_url: clip } }, { referenceCopy });
    assert.match((video as { error: string }).error, /must be a picture, and the media card obj-0002 is a video/);
    // A media card that only the other whiteboard has.
    const other = await f.make({ ...base, inputs: { image_url: third } }, { referenceCopy });
    assert.match((other as { error: string }).error, /obj-0003 is not a media card of the whiteboard Planning\/Spring campaign\.excalidraw/);
    // A provider endpoint that has no input of that name would ignore the picture and still
    // answer with a file, so the request is refused before the purchase.
    const noInput = await f.make({ ...base, endpoint: "fal.fal-ai.flux-2.flash", inputs: { image_url: photo } }, { referenceCopy });
    assert.deepEqual([noInput.ok, (noInput as { status: number }).status, (noInput as { kind?: string }).kind], [false, 400, "no reference input"]);
    assert.match((noInput as { error: string }).error, /flux-2\.flash does not make a picture from a picture/);
    // The walkthrough of 2026-12-01: the catalog listed an input image_url for a provider endpoint
    // that makes a picture from text, the provider ignored the picture, and the companion told
    // the owner that it used the picture. The capability decides, not the listed input.
    const fromText = await f.make({ ...base, endpoint: "fal.fal-ai.nano-banana-pro", inputs: { image_url: photo } }, { referenceCopy });
    assert.deepEqual([fromText.ok, (fromText as { kind?: string }).kind], [false, "no reference input"]);
    assert.match((fromText as { error: string }).error, /capability image\.from_image.*tell the owner that you cannot use the reference picture/);
    const wrongName = await f.make({ ...base, inputs: { reference: photo } }, { referenceCopy });
    assert.match((wrongName as { error: string }).error, /has no input reference/);
    copies.length = 0;
    // At most four, and only with a whiteboard and a provider endpoint.
    const five = await f.make({ ...base, inputs: { image_urls: [photo, photo, photo, photo, photo] } }, { referenceCopy });
    assert.match((five as { error: string }).error, /at most 4 reference inputs/);
    assert.match(parseMediaRequest({ kind: "image", prompt: "x", inputs: { image_url: photo } }) as string, /need board/);
    assert.match(parseMediaRequest({ kind: "image", prompt: "x", board: boardPath, description: "d", inputs: { image_url: photo } }) as string, /needs a provider endpoint/);
    assert.match(parseMediaRequest({ ...base, inputs: { prompt: photo } }) as string, /not prompt/);
    // A media card whose picture is gone.
    await rm(path.join(f.mediaFolder, "obj-0001-photo-of-the-bottle.jpg"));
    const gone = await f.make({ ...base, inputs: { image_url: photo } }, { referenceCopy });
    assert.match((gone as { error: string }).error, /picture of the media card obj-0001 cannot be read/);

    assert.equal(f.calls.length, 0, "no purchase, so no file of the owner left the box");
    assert.deepEqual(copies, [], "no copy was made of a refused input");
  });
});

test("the route passes the new fields and answers with no file data", async () => {
  await withBoard(async (f) => {
    const handlers: Record<string, (req: unknown, res: unknown) => Promise<void>> = {};
    const seen: MediaRequest[] = [];
    registerRouterMediaRoutes({ post: (p: string, h: never) => (handlers[p] = h) } as never, {
      projectRoot: f.root,
      allowRequest: () => true,
      media: (request) => {
        seen.push(request);
        return makeMedia(request, f.deps());
      },
    });
    const send = async (body: unknown) => {
      const res = { code: 200, body: undefined as never as Record<string, unknown>, json(v: never) { this.body = v; return this; }, status(c: number) { this.code = c; return this; } };
      await handlers["/api/router/media"]!({ body }, res);
      return res;
    };
    const photo = await f.addCard("bottle.jpg", "Photo of the bottle");
    f.reply = geminiReply("image/png", Buffer.from("PNG bytes inside the reply"));
    const good = await send({ kind: "image", prompt: "p", endpoint: "fal.fal-ai.flux-kontext", board: boardPath, description: "The bottle", inputs: { image_url: photo } });
    assert.equal(good.code, 200);
    assert.deepEqual(seen[0]?.inputs, { image_url: "obj-0001" });
    assert.deepEqual(Object.keys(good.body).sort(), ["board", "cardLink", "channel", "costUsd", "endpoint", "file", "id", "link", "ok", "path"]);
    assert.ok(!JSON.stringify(good.body).includes(Buffer.from("PNG bytes inside the reply").toString("base64")));
    const bad = await send({ kind: "audio", prompt: "p" });
    assert.deepEqual([bad.code, bad.body.ok], [400, false]);
    const missing = await send({ kind: "image", prompt: "p", board: "Planning/Nothing.excalidraw", description: "d" });
    assert.deepEqual([missing.code, missing.body.kind], [404, "unknown whiteboard"]);
    // An empty usage wallet keeps its status.
    const empty = await makeMedia(parseMediaRequest(voice) as MediaRequest, f.deps({ client: { ...f.deps().client!, call: async () => { throw new RouterError("usage wallet empty", "empty"); } } }));
    assert.deepEqual([empty.ok, (empty as { status: number }).status], [false, 402]);
  });
});

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0 && spawnSync("ffprobe", ["-version"]).status === 0;

test("ffmpeg makes the small copy of a reference picture and an MP3 file from raw samples", { skip: hasFfmpeg ? false : "ffmpeg is not installed" }, async () => {
  const folder = await mkdtemp(path.join(tmpdir(), "router-media-ffmpeg-"));
  try {
    const make = (args: string[]) => execFileSync("ffmpeg", ["-y", "-loglevel", "error", ...args]);
    const size = async (bytes: Buffer) => {
      const file = path.join(folder, `probe-${bytes.length}.jpg`);
      await writeFile(file, bytes);
      const out = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", file]).toString().trim();
      return out.split(",").map(Number);
    };
    // A photo from a phone becomes a JPEG whose longest side is 1536 pixels.
    const large = path.join(folder, "large.png");
    make(["-f", "lavfi", "-i", "testsrc=size=4000x3000:rate=1", "-frames:v", "1", large]);
    const copy = await makeReferenceCopy(large);
    assert.deepEqual(copy.subarray(0, 3), Buffer.from([0xff, 0xd8, 0xff]), "the copy is a JPEG");
    assert.deepEqual(await size(copy), [REFERENCE_MAX_SIDE, 1152]);
    assert.ok(copy.length < 1024 * 1024, "the copy fits a call of the control plane");
    // A small picture keeps its size.
    const small = path.join(folder, "small.png");
    make(["-f", "lavfi", "-i", "testsrc=size=640x360:rate=1", "-frames:v", "1", small]);
    assert.deepEqual(await size(await makeReferenceCopy(small)), [640, 360]);

    // One second of raw samples at 24,000 Hz becomes an MP3 file of one second.
    const samples = Buffer.alloc(24_000 * 2);
    for (let i = 0; i < 24_000; i += 1) samples.writeInt16LE(Math.round(Math.sin((i / 24_000) * 2 * Math.PI * 440) * 12_000), i * 2);
    const mp3 = await convertAudioToMp3(samples, { sampleRate: 24_000, channels: 1 });
    const mp3File = path.join(folder, "voice.mp3");
    await writeFile(mp3File, mp3);
    const probed = await probeMediaFile(mp3File);
    assert.equal(probed?.kind, "audio");
    assert.ok(Math.abs((probed?.durationSeconds ?? 0) - 1) < 0.2, `one second, got ${probed?.durationSeconds}`);
    // Audio of another type: ffmpeg reads the type from the bytes.
    const aac = path.join(folder, "tone.aac");
    make(["-f", "lavfi", "-i", "sine=frequency=440:duration=1", aac]);
    const fromAac = path.join(folder, "from-aac.mp3");
    await writeFile(fromAac, await convertAudioToMp3(await readFile(aac)));
    assert.equal((await probeMediaFile(fromAac))?.kind, "audio");
    await assert.rejects(convertAudioToMp3(Buffer.from("not audio at all")));
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
