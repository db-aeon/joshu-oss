/**
 * Pictures, videos, and audio files through the content router (change content-router, design
 * decision D7, and change media-studio-board, design decisions D8 and D9).
 * `POST /api/router/media` is the endpoint of the Hermes plugin `joshu-media`. It calls the content
 * router with a provider endpoint (or with `auto` for a picture or a video), waits for the result,
 * finds the file in the reply, and saves it. Without a whiteboard, the file goes to the Desktop of
 * the owner. With a whiteboard, the file goes to the media folder of the whiteboard and gets its
 * media card in the same call. The box holds no provider key for this: the content router reaches
 * the provider and takes the cost from the usage wallet.
 */

import type { CwmMediaKind } from "@joshu/whiteboard-cwm";
import type { Request, Response, Router } from "express";
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import net from "node:net";
import { CwmBackendError, CwmMediaFileError } from "../excalidraw/errors.js";
import { CwmMediaService, MAX_DESCRIPTION_LENGTH, sceneRowId } from "../excalidraw/media.js";
import { convertAudioToMp3, makeReferenceCopy, type RawAudioFormat } from "../excalidraw/mediaTools.js";
import { resolveCwmBoardPaths } from "../excalidraw/paths.js";
import { cwmBoardService } from "../excalidrawApi.js";
import { verifyArozosDesktopSession } from "../httpLocalhost.js";
import { resolveJoshuPublicApiBase } from "../ownerChannel/publicUrl.js";
import { resolveReportRoots } from "../research/store.js";
import { whiteboardViewPath } from "../whiteboardViewPage.js";
import { boxRouterClient, RouterError, type RouterClient, type RouterUnavailable } from "./client.js";

export type MediaKind = "image" | "video" | "audio";

/** The capability of a request with provider endpoint `auto`. An audio request has none. */
export const MEDIA_CAPABILITY: Record<"image" | "video", string> = { image: "image.generate", video: "video.generate" };

/** The kind of a media card for each kind of the media route. */
const CARD_KIND: Record<MediaKind, CwmMediaKind> = { image: "picture", video: "video", audio: "audio" };
const KIND_WORD: Record<MediaKind, string> = { image: "picture", video: "video", audio: "audio file" };

/**
 * The capability of a provider endpoint that fits the kind, or null. A request can then reach no
 * other paid provider endpoint, for example one that sells data.
 */
export function capabilityOfKind(kind: MediaKind, capabilities: readonly string[] | undefined): string | null {
  const fits =
    kind === "image"
      ? (c: string) => c === "image.generate" || c === "image.from_image" || c.startsWith("image-gen.")
      : kind === "video"
        ? (c: string) => c === "video.generate" || c === "video.from_image"
        : (c: string) => c.startsWith("voice-gen.") || c.startsWith("music-gen.");
  return (capabilities ?? []).find(fits) ?? null;
}

/** A video can take minutes; a picture takes seconds; a piece of music can take a few minutes. */
export const MEDIA_TIMEOUT_MS: Record<MediaKind, number> = { image: 3 * 60_000, video: 10 * 60_000, audio: 5 * 60_000 };
export const MEDIA_ROUTE_MAX_BYTES: Record<MediaKind, number> = {
  image: 25 * 1024 * 1024,
  video: 200 * 1024 * 1024,
  audio: 25 * 1024 * 1024,
};

/** The file extension of each media type that a browser plays. */
const EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/vnd.wave": "wav",
  "audio/mp4": "m4a",
  "audio/m4a": "m4a",
  "audio/x-m4a": "m4a",
  "audio/ogg": "ogg",
  "audio/flac": "flac",
  "audio/x-flac": "flac",
};

/** The extensions of a link that tell the kind of its file. */
const LINK_EXTENSIONS: Record<MediaKind, RegExp> = {
  image: /\.(png|jpe?g|webp|gif)$/,
  video: /\.(mp4|webm|mov)$/,
  audio: /\.(mp3|wav|m4a|ogg|flac|aac|opus)$/,
};
/** The extensions that the box saves as they are. Audio of another type becomes an MP3 file. */
const SAVED_EXTENSIONS: Record<MediaKind, readonly string[]> = {
  image: ["png", "jpg", "webp", "gif"],
  video: ["mp4", "webm", "mov"],
  audio: ["mp3", "wav", "m4a", "ogg", "flac"],
};
/** Names of a field in a reply that tell the kind of the link below it. */
const KIND_NAMES: Record<MediaKind, RegExp> = {
  image: /image|picture|photo/i,
  video: /video|clip/i,
  audio: /audio|voice|speech|music|song|sound/i,
};
/** Media types of audio samples with no file header. */
const RAW_AUDIO_TYPES = ["audio/l16", "audio/pcm", "audio/raw", "audio/x-raw", "audio/x-pcm"];

const MEDIA_CARD_ID = /^obj-\d{4,}$/;
/** The most reference inputs of one purchase (design D9). */
export const MAX_REFERENCE_INPUTS = 4;

export type MediaRequest = {
  kind: MediaKind;
  prompt: string;
  /** A provider endpoint id. Default for a picture or a video: `auto`. An audio request needs one. */
  endpoint?: string;
  /** Inputs of the provider endpoint besides the prompt, for example `aspect_ratio` or `duration`. */
  options?: Record<string, unknown>;
  /** Path of the whiteboard that gets the file and its media card, relative to the files root. */
  board?: string;
  /** The description of the media card. Required with `board`. */
  description?: string;
  /** Number of the storyboard row that the media card belongs to. */
  scene?: number;
  /** The media card is a reference picture of a video ad. */
  role?: "reference";
  /** Name of an input of the provider endpoint, and the media card ids of the whiteboard to send as that input. */
  inputs?: Record<string, string | string[]>;
};

export type MediaResult =
  | {
      ok: true;
      /** The absolute path of the file on the box. */
      path: string;
      /** The file name on the Desktop, for a request without a whiteboard. */
      desktopPath?: string;
      /** The link of the provider to the file, when the reply had a link. */
      url?: string;
      endpoint: string;
      channel: string;
      costUsd: number;
      /** With a whiteboard: the id of the media card. */
      id?: string;
      board?: string;
      /** With a whiteboard: the media file, relative to the files root. */
      file?: string;
      /** With a whiteboard: the whiteboard link. */
      link?: string;
      /** With a whiteboard: the whiteboard link that opens the media card. */
      cardLink?: string;
    }
  | { ok: false; status: number; error: string; kind?: string };

/** What the media route needs from the media service of the whiteboards. Tests pass their own. */
export type MediaBoards = Pick<CwmMediaService, "listMedia" | "resolveMediaCardFile" | "addMediaCard"> & {
  readonly store: { readonly filesRoot: string };
};

export type MediaDeps = {
  client: RouterClient | null;
  unavailable?: RouterUnavailable;
  /** The Desktop of the owner. */
  desktopRoot: string | null;
  /** The media service of the whiteboards, for a request with `board`. */
  boards?: MediaBoards | null;
  /** The whiteboard link of a whiteboard, with or without a media card to open. */
  whiteboardLink?: (board: string, open?: string) => string;
  /** The small JPEG copy of a reference picture. Default: ffmpeg. */
  referenceCopy?: (absolutePath: string) => Promise<Buffer>;
  /** Audio that a browser cannot play, as an MP3 file. Default: ffmpeg. */
  convertAudio?: (bytes: Buffer, raw?: RawAudioFormat) => Promise<Buffer>;
  fetchImpl?: typeof fetch;
  /** The IP addresses of a host name. Tests pass a fake. Default: the DNS of the box. */
  lookup?: (host: string) => Promise<string[]>;
  now?: () => Date;
};

function megabytes(bytes: number): number {
  return Math.round(bytes / (1024 * 1024));
}

function tooLarge(maxBytes: number): string {
  return `the file is too large (the limit is ${megabytes(maxBytes)} MB)`;
}

/** The most redirects that a download follows; the box checks the host of each one. */
const MAX_REDIRECTS = 3;

function ipv4Private(ip: string): boolean {
  const [a, b] = ip.split(".").map(Number) as [number, number];
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19))
  );
}

/** True for a loopback, private, link-local, shared, multicast, or unspecified address. */
export function privateAddress(ip: string): boolean {
  const kind = net.isIP(ip);
  if (kind === 4) return ipv4Private(ip);
  if (kind !== 6) return true;
  const v = ip.toLowerCase();
  const mapped = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return ipv4Private(mapped[1]!);
  return v === "::" || v === "::1" || /^f[cd]/.test(v) || /^fe[89ab]/.test(v) || /^ff/.test(v) || v.startsWith("::ffff:");
}

async function defaultLookup(host: string): Promise<string[]> {
  return (await dnsLookup(host, { all: true })).map((a) => a.address);
}

/**
 * Check a link before the download: https only, and a host whose addresses are all public, so a
 * reply cannot make the box fetch from itself or from the private network. Returns an error text.
 */
export async function checkDownloadUrl(raw: string, lookup: (host: string) => Promise<string[]> = defaultLookup): Promise<string | null> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "the link is not valid";
  }
  if (url.protocol !== "https:") return "the link is not https";
  if (url.username || url.password) return "the link has a user name";
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return `the host ${host} is not public`;
  let addresses: string[];
  try {
    addresses = net.isIP(host) ? [host] : await lookup(host);
  } catch {
    return `the host ${host} has no address`;
  }
  if (!addresses.length || addresses.some(privateAddress)) return `the host ${host} is not public`;
  return null;
}

/**
 * Download a file with the checks of `checkDownloadUrl` on the link and on each redirect, and a
 * byte limit on the header and on the stream. Returns the bytes and the media type, or an error text.
 */
export async function downloadMedia(
  first: string,
  maxBytes: number,
  deadline: number,
  fetchImpl: typeof fetch = fetch,
  lookup?: (host: string) => Promise<string[]>,
): Promise<{ bytes: Buffer; type: string } | { error: string }> {
  let url = first;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const bad = await checkDownloadUrl(url, lookup);
    if (bad) return { error: bad };
    const res = await fetchImpl(url, { redirect: "manual", signal: AbortSignal.timeout(Math.max(10_000, deadline - Date.now())) });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      await res.body?.cancel().catch(() => undefined);
      if (!location) return { error: `redirect ${res.status} has no location` };
      url = new URL(location, url).toString();
      continue;
    }
    if (!res.ok) return { error: `the download answered ${res.status}` };
    const declared = Number(res.headers.get("content-length") ?? "");
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      return { error: tooLarge(maxBytes) };
    }
    const type = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (!res.body) return { error: "the file is empty" };
    const chunks: Buffer[] = [];
    let total = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { error: tooLarge(maxBytes) };
      }
      chunks.push(Buffer.from(value));
    }
    return { bytes: Buffer.concat(chunks), type };
  }
  return { error: "too many redirects" };
}

/** The file of a reply: a link, or data inside the reply as base64 text. */
export type FoundMedia =
  | { from: "link"; url: string; type?: string }
  | { from: "data"; base64: string; type: string };

/** A text that is a web link. The download refuses a link that is not https. */
function webLink(value: unknown): URL | null {
  if (typeof value !== "string" || !/^https?:\/\//.test(value) || /\s/.test(value)) return null;
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function typeOfKind(value: unknown, kind: MediaKind): string | null {
  if (typeof value !== "string" || value.length > 120) return null;
  const type = value.trim().toLowerCase();
  return type.startsWith(`${kind}/`) ? type : null;
}

const BASE64_TEXT = /^[A-Za-z0-9+/_-]+={0,2}$/;
const MAX_REPLY_NODES = 20_000;
const MAX_REPLY_DEPTH = 16;

/**
 * Find the file of the kind in the reply of a purchase, with no rule for a provider. The reply is
 * read in its own order. The first of these wins: a text that is a link whose path has an
 * extension of the kind; an object with a media type of the kind and a link; an object
 * with a media type of the kind and base64 text; a data URI of the kind. When none is there, the
 * first link below a field whose name tells the kind wins, for example `video.url`. A link that
 * is not https is refused at the download.
 */
export function findMediaInReply(body: unknown, kind: MediaKind): FoundMedia | null {
  let nodes = 0;
  let named: FoundMedia | null = null;
  const visit = (value: unknown, depth: number, underKindName: boolean): FoundMedia | null => {
    if (++nodes > MAX_REPLY_NODES || depth > MAX_REPLY_DEPTH) return null;
    if (typeof value === "string") {
      if (value.startsWith("data:")) {
        const match = /^data:([^;,]+)((?:;[^;,]+)*);base64,(.+)$/s.exec(value);
        const type = match ? typeOfKind(match[1], kind) : null;
        return match && type ? { from: "data", base64: match[3]!, type: `${type}${match[2]!.toLowerCase()}` } : null;
      }
      const link = webLink(value);
      if (!link) return null;
      if (LINK_EXTENSIONS[kind].test(link.pathname.toLowerCase())) return { from: "link", url: value };
      if (underKindName && !named) named = { from: "link", url: value };
      return null;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = visit(item, depth + 1, underKindName);
        if (found) return found;
      }
      return null;
    }
    if (!value || typeof value !== "object") return null;
    const entries = Object.entries(value as Record<string, unknown>);
    const typed = entries.map(([key, v]) => [key, typeOfKind(v, kind)] as const).find(([, type]) => type);
    if (typed) {
      const [typeKey, type] = typed as [string, string];
      const link = entries.find(([, v]) => webLink(v));
      if (link) return { from: "link", url: link[1] as string, type };
      const data = entries.find(([key, v]) => key !== typeKey && typeof v === "string" && v.length >= 8 && BASE64_TEXT.test(v));
      if (data) return { from: "data", base64: data[1] as string, type };
    }
    for (const [key, child] of entries) {
      const found = visit(child, depth + 1, underKindName || KIND_NAMES[kind].test(key));
      if (found) return found;
    }
    return null;
  };
  return visit(body, 0, false) ?? named;
}

/** The sample rate and the channels of raw audio samples, from a type like `audio/L16;rate=24000`. */
export function rawAudioFormat(type: string): RawAudioFormat | null {
  const [base, ...params] = type.toLowerCase().split(";").map((part) => part.trim());
  if (!RAW_AUDIO_TYPES.includes(base ?? "")) return null;
  const read = (name: string, fallback: number) => {
    const value = Number(params.find((p) => p.startsWith(`${name}=`))?.slice(name.length + 1));
    return Number.isFinite(value) && value > 0 ? Math.round(value) : fallback;
  };
  return { sampleRate: read("rate", 24_000), channels: read("channels", 1) };
}

function scenesText(value: unknown): number | null | "bad" {
  if (value === undefined || value === null || value === "") return null;
  const n = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : NaN;
  return Number.isInteger(n) && n >= 1 ? n : "bad";
}

/** The reference inputs of a request, or an error text. A value must be a media card id. */
function parseInputs(raw: unknown): Record<string, string | string[]> | string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) return "inputs must be an object, for example {\"image_url\": \"obj-0002\"}";
  const inputs: Record<string, string | string[]> = {};
  let count = 0;
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!name.trim() || name === "prompt") return "an input needs the name of an input of the provider endpoint, and not prompt";
    const ids = Array.isArray(value) ? value : [value];
    if (!ids.length) continue;
    for (const id of ids) {
      if (typeof id !== "string" || !MEDIA_CARD_ID.test(id)) {
        return "a reference input must be the id of a media card of the whiteboard, for example obj-0002, and not a file path or a link";
      }
    }
    count += ids.length;
    inputs[name] = Array.isArray(value) ? (ids as string[]) : (ids[0] as string);
  }
  if (count > MAX_REFERENCE_INPUTS) return `a purchase can have at most ${MAX_REFERENCE_INPUTS} reference inputs`;
  return count ? inputs : null;
}

/** The request of a body of `POST /api/router/media`, or an error text. */
export function parseMediaRequest(raw: unknown): MediaRequest | string {
  const b = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const kind = b.kind === "image" || b.kind === "video" || b.kind === "audio" ? b.kind : null;
  if (!kind) return "kind must be image, video, or audio";
  const prompt = typeof b.prompt === "string" ? b.prompt.trim() : "";
  if (!prompt) return "prompt is required";
  const endpoint = typeof b.endpoint === "string" && b.endpoint.trim() && b.endpoint.trim() !== "auto" ? b.endpoint.trim() : undefined;
  if (kind === "audio" && !endpoint) {
    return "an audio request needs a provider endpoint of a voice or a music capability, because the content router picks none for audio";
  }
  const options = b.options && typeof b.options === "object" && !Array.isArray(b.options) ? (b.options as Record<string, unknown>) : {};
  const request: MediaRequest = { kind, prompt, ...(endpoint ? { endpoint } : {}), options };

  const board = typeof b.board === "string" ? b.board.trim() : "";
  const description = typeof b.description === "string" ? b.description.trim() : "";
  const scene = scenesText(b.scene);
  if (scene === "bad") return "scene must be the number of a storyboard row, for example 2";
  const inputs = parseInputs(b.inputs);
  if (typeof inputs === "string") return inputs;
  if (b.role !== undefined && b.role !== null && b.role !== "" && b.role !== "reference") return "role must be reference";
  const role = b.role === "reference" ? "reference" : undefined;
  if (!board) {
    if (scene !== null || inputs || role) return "scene, inputs, and role need board, the path of a whiteboard";
    return request;
  }
  if (!description) return "a request with board needs description, a short text that tells what the file shows";
  // The media service has the same limit. The check is here so that it comes before the purchase.
  if (description.length > MAX_DESCRIPTION_LENGTH) return `description must be at most ${MAX_DESCRIPTION_LENGTH} characters`;
  if (inputs && !endpoint) {
    return "a request with inputs needs a provider endpoint, because the name of an input comes from the provider endpoint";
  }
  if (role && kind !== "image") return "only a picture can have the role reference";
  return {
    ...request,
    board,
    description,
    ...(scene === null ? {} : { scene }),
    ...(role ? { role } : {}),
    ...(inputs ? { inputs } : {}),
  };
}

function stamp(d: Date): string {
  return d.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
}

function refused(status: number, error: string, kind?: string): MediaResult {
  return { ok: false, status, error, ...(kind ? { kind } : {}) };
}

function boardError(err: unknown, board: string): MediaResult {
  if (err instanceof CwmBackendError) {
    if (err.code === "CWM_BOARD_NOT_FOUND") return refused(404, `the whiteboard ${board} does not exist`, "unknown whiteboard");
    return refused(err.status >= 500 ? 500 : 400, err.message);
  }
  return refused(500, (err as Error).message);
}

/**
 * Check the whiteboard, the storyboard row, and the reference inputs of a request before the
 * purchase, and make the small copy of each reference picture. Returns the parameters that the
 * purchase gets for the inputs, or the refusal.
 */
async function prepareBoard(
  request: MediaRequest & { board: string },
  boards: MediaBoards,
  referenceCopy: (absolutePath: string) => Promise<Buffer>,
): Promise<{ params: Record<string, unknown> } | { refusal: MediaResult }> {
  let media;
  try {
    media = await boards.listMedia(request.board);
  } catch (err) {
    return { refusal: boardError(err, request.board) };
  }
  if (request.scene !== undefined && !media.storyboard?.scenes.some((row) => row.number === request.scene)) {
    return { refusal: refused(400, `the storyboard of ${request.board} has no row ${request.scene}`) };
  }
  const params: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(request.inputs ?? {})) {
    const copies: string[] = [];
    for (const id of Array.isArray(value) ? value : [value]) {
      const card = media.cards.find((c) => c.id === id);
      if (!card) return { refusal: refused(400, `${id} is not a media card of the whiteboard ${request.board}`) };
      if (card.mediaKind !== "picture") {
        return { refusal: refused(400, `a reference input must be a picture, and the media card ${id} is ${card.mediaKind === "audio" ? "an audio file" : "a video"}`) };
      }
      try {
        const file = await boards.resolveMediaCardFile(request.board, id, "file");
        copies.push(`data:image/jpeg;base64,${(await referenceCopy(file.absolutePath)).toString("base64")}`);
      } catch (err) {
        const why = err instanceof CwmBackendError ? err.message : (err as Error).message;
        return { refusal: refused(400, `the picture of the media card ${id} cannot be read: ${why}`) };
      }
    }
    params[name] = Array.isArray(value) ? copies : copies[0];
  }
  return { params };
}

/** Make one picture, video, or audio file and save it. Never throws. */
export async function makeMedia(request: MediaRequest, deps: MediaDeps): Promise<MediaResult> {
  if (!deps.client) {
    return refused(503, `the content router is not set up on this box (${deps.unavailable ?? "content router off"})`);
  }
  if (request.kind === "audio" && !request.endpoint) return refused(400, "an audio request needs a provider endpoint");
  const board = request.board;
  if (board && !deps.boards) return refused(503, "the box has no files folder for whiteboards");
  if (!board && !deps.desktopRoot) return refused(500, "the box has no owner Desktop");
  const fetchImpl = deps.fetchImpl ?? fetch;
  const timeoutMs = MEDIA_TIMEOUT_MS[request.kind];
  const maxBytes = MEDIA_ROUTE_MAX_BYTES[request.kind];
  const deadline = Date.now() + timeoutMs;
  const what = KIND_WORD[request.kind];

  // The whiteboard, the storyboard row, and the reference inputs are checked before the purchase,
  // so that a wrong request costs nothing.
  let inputParams: Record<string, unknown> = {};
  if (board) {
    const prepared = await prepareBoard({ ...request, board }, deps.boards!, deps.referenceCopy ?? makeReferenceCopy);
    if ("refusal" in prepared) return prepared.refusal;
    inputParams = prepared.params;
  }

  // A provider endpoint that the request names must be one that the router catalog lists under a
  // capability of the kind, so that a request cannot reach any other paid endpoint.
  let capability = request.kind === "audio" ? "" : MEDIA_CAPABILITY[request.kind];
  // The request text goes to the provider as input `prompt`, unless the catalog lists the inputs
  // of the provider endpoint and `prompt` is not one of them. A voice provider endpoint, for
  // example, takes its words as `text`, and the caller passes them in `options`.
  let sendPrompt = true;
  if (request.endpoint) {
    const detail = await deps.client.endpoint(request.endpoint, deadline).catch(() => null);
    const fits = capabilityOfKind(request.kind, detail?.capabilities);
    if (!fits) {
      const wanted = request.kind === "audio" ? "a voice or a music capability" : `a capability for a ${what}`;
      return refused(400, `${request.endpoint} is not a provider endpoint of ${wanted} in the router catalog`, "unknown endpoint");
    }
    capability = fits;
    // A reference picture works only with a provider endpoint that makes the file from a picture.
    // Another provider endpoint takes the request, ignores the picture, and still answers with a
    // file, and the companion would tell the owner that it used the picture.
    if (Object.keys(inputParams).length > 0) {
      const fromPicture = (detail?.capabilities ?? []).find((c) => c === `${request.kind}.from_image`);
      if (!fromPicture) {
        return refused(
          400,
          `${request.endpoint} does not make a ${what} from a picture, so it cannot take the reference picture. Use a provider endpoint of capability ${request.kind}.from_image. When the catalog has none, tell the owner that you cannot use the reference picture.`,
          "no reference input",
        );
      }
      capability = fromPicture;
    }
    // A provider endpoint that has no input of this name would make the file without the
    // reference picture and still answer with a file. The request is refused before the purchase,
    // so the companion never tells the owner that it used a picture that the provider did not get.
    const listed = (detail?.inputs as { properties?: unknown } | undefined)?.properties;
    if (listed && typeof listed === "object") {
      sendPrompt = Object.keys(listed).length === 0 || "prompt" in (listed as Record<string, unknown>);
      const missing = Object.keys(inputParams).find((name) => !(name in (listed as Record<string, unknown>)));
      if (missing) {
        const names = Object.keys(listed as Record<string, unknown>).slice(0, 12).join(", ");
        return refused(400, `${request.endpoint} has no input ${missing}, so it cannot take the reference picture. Its inputs are: ${names}`, "no reference input");
      }
    }
  }
  let reply;
  try {
    reply = await deps.client.call(
      {
        endpoint: request.endpoint ?? "auto",
        capability,
        params: { ...request.options, ...inputParams, ...(sendPrompt ? { prompt: request.prompt } : {}) },
      },
      deadline,
      { timeoutMs },
    );
  } catch (err) {
    if (err instanceof RouterError) {
      const status = err.kind === "usage wallet empty" ? 402 : err.kind === "unknown endpoint" ? 404 : err.kind === "rate limited" ? 429 : 502;
      return refused(status, err.message, err.kind);
    }
    return refused(502, (err as Error).message);
  }
  const found = findMediaInReply(reply.body, request.kind);
  if (!found) return refused(502, `the reply of ${reply.endpoint} has no ${what}, as a link or as data`);

  let bytes: Buffer;
  let type: string;
  if (found.from === "link") {
    let downloaded: Awaited<ReturnType<typeof downloadMedia>>;
    try {
      downloaded = await downloadMedia(found.url, maxBytes, deadline, fetchImpl, deps.lookup);
    } catch (err) {
      return refused(502, `the ${request.kind} download failed: ${(err as Error).message}`);
    }
    if ("error" in downloaded) return refused(502, `the ${request.kind} download failed: ${downloaded.error}`);
    bytes = downloaded.bytes;
    type = downloaded.type.startsWith(`${request.kind}/`) ? downloaded.type : (found.type ?? downloaded.type);
  } else {
    // Base64 text is four characters for three bytes, so the size is known before the decode.
    if (found.base64.length * 0.75 > maxBytes + 3) return refused(502, `the ${what} of the reply is not saved: ${tooLarge(maxBytes)}`);
    bytes = Buffer.from(found.base64, "base64");
    type = found.type;
  }
  if (!bytes.length) return refused(502, `the ${request.kind} file is empty`);

  const fromUrl =
    found.from === "link"
      ? new URL(found.url).pathname.toLowerCase().match(/\.([a-z0-9]{2,5})$/)?.[1]?.replace("jpeg", "jpg")
      : undefined;
  const known = EXTENSIONS[type.split(";")[0]!.trim()] ?? (fromUrl && SAVED_EXTENSIONS[request.kind].includes(fromUrl) ? fromUrl : undefined);
  let ext = known ?? (request.kind === "image" ? "png" : request.kind === "video" ? "mp4" : "mp3");
  if (request.kind === "audio" && !known) {
    // Raw samples, or audio of a type that a browser does not play, becomes an MP3 file.
    try {
      bytes = await (deps.convertAudio ?? convertAudioToMp3)(bytes, rawAudioFormat(type) ?? undefined);
    } catch (err) {
      return refused(502, `the audio of the reply cannot be saved as an MP3 file: ${(err as Error).message.split("\n")[0]}`);
    }
    if (bytes.length > maxBytes) return refused(502, `the audio is not saved: ${tooLarge(maxBytes)}`);
    ext = "mp3";
  }
  const paid = { endpoint: reply.endpoint, channel: reply.channel, costUsd: reply.cost_usd, ...(found.from === "link" ? { url: found.url } : {}) };

  if (!board) {
    const name = `${request.kind}-${stamp((deps.now ?? (() => new Date()))())}-${randomBytes(3).toString("hex")}.${ext}`;
    const file = path.join(deps.desktopRoot!, name);
    fs.mkdirSync(deps.desktopRoot!, { recursive: true });
    fs.writeFileSync(file, bytes);
    return { ok: true, path: file, desktopPath: name, ...paid };
  }

  // The file goes to the media folder first. The media service checks it, gives it its final
  // name, makes the thumbnail, and adds the media card.
  const boards = deps.boards!;
  const incoming = `incoming-${randomBytes(4).toString("hex")}.${ext}`;
  let folder: string;
  try {
    const paths = resolveCwmBoardPaths(boards.store.filesRoot, board);
    folder = paths.mediaFolderPath;
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, incoming), bytes, { mode: 0o600 });
  } catch (err) {
    return refused(500, `the ${what} was paid, and the box could not save it: ${(err as Error).message}`);
  }
  try {
    const added = await boards.addMediaCard({
      path: board,
      file: incoming,
      description: request.description ?? request.prompt,
      source: "companion",
      mediaKind: CARD_KIND[request.kind],
      ...(request.role ? { role: request.role } : {}),
      ...(request.scene === undefined ? {} : { sceneId: sceneRowId(request.scene) }),
    });
    const fileName = added.card.media?.file ?? incoming;
    const relativeFolder = path.relative(boards.store.filesRoot, folder).split(path.sep).join("/");
    const link = deps.whiteboardLink ?? ((b: string, open?: string) => `${resolveJoshuPublicApiBase()}${whiteboardViewPath("", b, open)}`);
    return {
      ok: true,
      path: path.join(folder, fileName),
      id: added.card.id,
      board,
      file: `${relativeFolder}/${fileName}`,
      link: link(board),
      cardLink: link(board, added.card.id),
      ...paid,
    };
  } catch (err) {
    // A file that is not of the kind has no use. For each other failure, for example a storyboard
    // row that was removed during the purchase, the paid file stays in the media folder, and
    // action addMedia of jWhiteboard can add its media card.
    const unusable = err instanceof CwmMediaFileError;
    if (unusable) fs.rmSync(path.join(folder, incoming), { force: true });
    const why = err instanceof CwmBackendError ? err.message : (err as Error).message;
    return refused(
      unusable ? 502 : 500,
      unusable
        ? `the ${what} of ${reply.endpoint} was paid and is not usable: ${why}`
        : `the ${what} was paid and is in the media folder as ${incoming}, and its media card was not added: ${why}`,
    );
  }
}

export type RouterMediaRouteDeps = {
  projectRoot: string;
  /** Tests only. */
  media?: (request: MediaRequest) => Promise<MediaResult>;
  allowRequest?: (req: Request) => boolean | Promise<boolean>;
};

const mediaServices = new WeakMap<object, CwmMediaService>();

/** The media service of the whiteboards of this box, or null when the box has no files folder. */
function boxMediaBoards(): MediaBoards | null {
  try {
    const board = cwmBoardService();
    let current = mediaServices.get(board);
    if (!current) {
      // The media service shares the store of the whiteboard service, and so its lock.
      current = new CwmMediaService(board.store);
      mediaServices.set(board, current);
    }
    return current;
  } catch {
    return null;
  }
}

/** `POST /api/router/media`: the desktop session of the owner or direct localhost (the Hermes plugin). */
export function registerRouterMediaRoutes(router: Router, deps: RouterMediaRouteDeps): void {
  const allowed = deps.allowRequest ?? verifyArozosDesktopSession;
  router.post("/api/router/media", async (req: Request, res: Response) => {
    if (!(await allowed(req))) {
      res.status(403).json({ ok: false, error: "forbidden" });
      return;
    }
    const request = parseMediaRequest(req.body);
    if (typeof request === "string") {
      res.status(400).json({ ok: false, error: request });
      return;
    }
    const make =
      deps.media ??
      ((r: MediaRequest) => {
        const box = boxRouterClient(deps.projectRoot);
        return makeMedia(r, {
          client: box.client,
          ...(box.client ? {} : { unavailable: box.reason }),
          desktopRoot: resolveReportRoots(deps.projectRoot)?.desktopRoot ?? null,
          boards: r.board ? boxMediaBoards() : null,
        });
      });
    const result = await make(request);
    if (!result.ok) {
      res.status(result.status).json({ ok: false, error: result.error, ...(result.kind ? { kind: result.kind } : {}) });
      return;
    }
    res.json(result);
  });
}
