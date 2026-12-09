/**
 * What the box asks ffmpeg and ffprobe about a media file: which kind of file it is, how long
 * it is, and a thumbnail for a picture or a video. Both tools are in the box image.
 */
import type { CwmMediaKind } from "@joshu/whiteboard-cwm";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** The longest side of a thumbnail, in pixels. */
export const THUMBNAIL_MAX_SIDE = 512;
const PROBE_TIMEOUT_MS = 20_000;
const THUMBNAIL_TIMEOUT_MS = 60_000;
/** The longest side of the copy of a reference picture that a purchase gets, in pixels. */
export const REFERENCE_MAX_SIDE = 1536;
const REFERENCE_TIMEOUT_MS = 60_000;
const REFERENCE_MAX_BYTES = 4 * 1024 * 1024;
const AUDIO_CONVERT_TIMEOUT_MS = 120_000;

/** The file extensions that a media card of each kind can have. A browser plays each of them. */
export const MEDIA_EXTENSIONS: Readonly<Record<CwmMediaKind, readonly string[]>> = {
  picture: ["png", "jpg", "jpeg", "webp", "gif"],
  video: ["mp4", "webm", "mov"],
  audio: ["mp3", "wav", "m4a", "ogg", "flac"],
};

/** The largest file of each kind that the box keeps, for a file that the companion makes or the owner drops. */
export const MEDIA_MAX_BYTES: Readonly<Record<CwmMediaKind, number>> = {
  picture: 25 * 1024 * 1024,
  audio: 25 * 1024 * 1024,
  video: 200 * 1024 * 1024,
};

export interface MediaProbeResult {
  readonly kind: CwmMediaKind;
  /** Length of a video or an audio file. A picture has none. */
  readonly durationSeconds?: number;
}

export type MediaProbe = (absolutePath: string) => Promise<MediaProbeResult | null>;
export type ThumbnailMaker = (
  kind: CwmMediaKind,
  sourcePath: string,
  targetPath: string,
) => Promise<boolean>;

/** The extension of a file name, in lower case and without the dot. */
export function mediaExtension(fileName: string): string {
  return path.extname(fileName).slice(1).toLowerCase();
}

/** The kind that a file extension stands for, or null for an extension that no kind has. */
export function mediaKindOfExtension(extension: string): CwmMediaKind | null {
  for (const [kind, extensions] of Object.entries(MEDIA_EXTENSIONS)) {
    if (extensions.includes(extension)) return kind as CwmMediaKind;
  }
  return null;
}

interface FfprobeStream {
  readonly codec_type?: string;
  readonly width?: number;
  readonly height?: number;
  readonly disposition?: { readonly attached_pic?: number };
}
interface FfprobeOutput {
  readonly streams?: readonly FfprobeStream[];
  readonly format?: { readonly format_name?: string; readonly duration?: string };
}

/** Read the kind and the length from the ffprobe answer. Exported for tests. */
export function probeResultFromFfprobe(output: FfprobeOutput): MediaProbeResult | null {
  const streams = output.streams ?? [];
  // The cover picture of an audio file is a video stream that ffprobe marks as attached.
  // ffprobe trusts the file extension, so a text file named "x.png" gives a video stream with
  // no size. Only a stream that ffprobe could decode the size of counts.
  const video = streams.filter(
    (stream) =>
      stream.codec_type === "video" &&
      stream.disposition?.attached_pic !== 1 &&
      (stream.width ?? 0) > 0 &&
      (stream.height ?? 0) > 0,
  );
  const audio = streams.filter((stream) => stream.codec_type === "audio");
  const formatName = output.format?.format_name ?? "";
  const duration = Number(output.format?.duration);
  const durationSeconds = Number.isFinite(duration) && duration > 0 ? duration : undefined;

  if (video.length > 0) {
    // ffprobe reads a picture as one video frame, in a format named image2 or <codec>_pipe.
    const isPicture = formatName.split(",").some((name) => name === "image2" || name.endsWith("_pipe"));
    if (isPicture || formatName === "gif") return { kind: "picture" };
    return durationSeconds === undefined ? { kind: "video" } : { kind: "video", durationSeconds };
  }
  if (audio.length > 0) {
    return durationSeconds === undefined ? { kind: "audio" } : { kind: "audio", durationSeconds };
  }
  return null;
}

/** Ask ffprobe what a file is. The answer is null when ffprobe cannot read the file as media. */
export const probeMediaFile: MediaProbe = async (absolutePath) => {
  try {
    const { stdout } = await execFileAsync(
      "ffprobe",
      [
        "-v",
        "error",
        "-show_entries",
        "stream=codec_type,width,height:stream_disposition=attached_pic:format=format_name,duration",
        "-of",
        "json",
        absolutePath,
      ],
      { timeout: PROBE_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
    );
    return probeResultFromFfprobe(JSON.parse(stdout) as FfprobeOutput);
  } catch {
    return null;
  }
};

/**
 * Write the thumbnail of a picture or a video as a JPEG whose longest side is at most
 * THUMBNAIL_MAX_SIDE pixels. A video gives the frame at second 1, or its first frame when it is
 * shorter. An audio file has no thumbnail file. The answer is false when no thumbnail was made.
 */
export const makeThumbnailFile: ThumbnailMaker = async (kind, sourcePath, targetPath) => {
  if (kind === "audio") return false;
  const scale = `scale=${THUMBNAIL_MAX_SIDE}:${THUMBNAIL_MAX_SIDE}:force_original_aspect_ratio=decrease`;
  // ffmpeg picks the output format from the extension, so the temporary file keeps ".jpg".
  const tempPath = `${targetPath}.${process.pid}.tmp.jpg`;
  const run = (seek: readonly string[]): Promise<unknown> =>
    execFileAsync(
      "ffmpeg",
      ["-y", "-loglevel", "error", ...seek, "-i", sourcePath, "-frames:v", "1", "-vf", scale, "-q:v", "4", tempPath],
      { timeout: THUMBNAIL_TIMEOUT_MS },
    );
  const written = async (): Promise<boolean> => {
    try {
      return (await stat(tempPath)).size > 0;
    } catch {
      return false;
    }
  };
  try {
    await mkdir(path.dirname(targetPath), { recursive: true });
    if (kind === "video") {
      await run(["-ss", "1"]).catch(() => undefined);
      // A video shorter than one second gives no frame at second 1.
      if (!(await written())) await run([]);
    } else {
      await run([]);
    }
    if (!(await written())) return false;
    await rename(tempPath, targetPath);
    return true;
  } catch (error) {
    console.warn(`[whiteboard-media] thumbnail failed: ${(error as Error).message}`);
    return false;
  } finally {
    await rm(tempPath, { force: true });
  }
};

/**
 * The small copy of a picture that a purchase gets as a reference input: a JPEG whose longest
 * side is at most REFERENCE_MAX_SIDE pixels. A smaller picture keeps its size. The copy stays in
 * memory, and the picture of the media card does not change.
 */
export async function makeReferenceCopy(sourcePath: string): Promise<Buffer> {
  const side = REFERENCE_MAX_SIDE;
  const scale = `scale='min(${side},iw)':'min(${side},ih)':force_original_aspect_ratio=decrease`;
  const { stdout } = await execFileAsync(
    "ffmpeg",
    ["-loglevel", "error", "-i", sourcePath, "-frames:v", "1", "-vf", scale, "-q:v", "4", "-f", "mjpeg", "pipe:1"],
    { timeout: REFERENCE_TIMEOUT_MS, maxBuffer: REFERENCE_MAX_BYTES, encoding: "buffer" },
  );
  if (stdout.length === 0) throw new Error("ffmpeg made no picture");
  return stdout;
}

/** Raw audio samples have no file header, so the reader must know these two numbers. */
export interface RawAudioFormat {
  readonly sampleRate: number;
  readonly channels: number;
}

/**
 * Turn audio that a browser cannot play into an MP3 file. With `raw`, the bytes are 16-bit
 * samples with no file header. Without it, ffmpeg reads the type from the bytes.
 */
export async function convertAudioToMp3(bytes: Buffer, raw?: RawAudioFormat): Promise<Buffer> {
  const folder = await mkdtemp(path.join(os.tmpdir(), "joshu-audio-"));
  try {
    const source = path.join(folder, "in");
    const target = path.join(folder, "out.mp3");
    await writeFile(source, bytes, { mode: 0o600 });
    const input = raw ? ["-f", "s16le", "-ar", String(raw.sampleRate), "-ac", String(raw.channels)] : [];
    await execFileAsync(
      "ffmpeg",
      ["-y", "-loglevel", "error", ...input, "-i", source, "-vn", "-codec:a", "libmp3lame", "-q:a", "4", target],
      { timeout: AUDIO_CONVERT_TIMEOUT_MS },
    );
    const converted = await readFile(target);
    if (converted.length === 0) throw new Error("ffmpeg made no audio");
    return converted;
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
