/**
 * Files in an answer of the companion (change media-studio-board).
 *
 * The companion names a file in a chat answer with a line `MEDIA:<path>`, the way of the Hermes
 * gateway. Slack and Telegram send such a file as an attachment. jChat gets the raw text, so it
 * takes each such line out of the text and shows the file in the chat: a picture, or a player for
 * a video or an audio file, with a download link. The browser reads the file through the media
 * route of ArozOS (`/media?file=user:/...`), with the desktop session of the owner, so only a file
 * in the files of the owner gets a preview.
 */

export type MediaKind = "image" | "video" | "audio" | "file";

export type MediaFile = {
  /** The path as the answer gives it. */
  path: string;
  /** The file name, for the caption and the download. */
  name: string;
  kind: MediaKind;
  /** The address of the file for the browser, or null for a file outside the files of the owner. */
  url: string | null;
};

export type MediaSegment = { kind: "text"; text: string } | { kind: "media"; file: MediaFile };

const KINDS: Record<string, MediaKind> = {
  png: "image",
  jpg: "image",
  jpeg: "image",
  gif: "image",
  webp: "image",
  avif: "image",
  mp4: "video",
  m4v: "video",
  mov: "video",
  webm: "video",
  mp3: "audio",
  m4a: "audio",
  aac: "audio",
  wav: "audio",
  ogg: "audio",
  oga: "audio",
  opus: "audio",
  flac: "audio",
};

const MEDIA_LINE = /^[ \t]*MEDIA:[ \t]*(\S.*?)[ \t]*$/;

/** The kind of a file from its extension. */
export function mediaKind(path: string): MediaKind {
  const extension = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? "";
  return KINDS[extension] ?? "file";
}

/**
 * The ArozOS path (`user:/...`) of a file in the files of the owner, for example
 * `/var/lib/arozos/files/users/<user>/Desktop/x.mp3` → `user:/Desktop/x.mp3`. Null for any other path.
 */
export function arozPathFor(path: string): string | null {
  if (path.startsWith("user:/")) return path;
  const rest = /\/files\/users\/[^/]+\/(.+)$/.exec(path)?.[1];
  if (!rest || rest.split("/").includes("..")) return null;
  return `user:/${rest}`;
}

export function mediaFileFor(path: string): MediaFile {
  const aroz = arozPathFor(path);
  return {
    path,
    name: path.split("/").pop() || path,
    kind: mediaKind(path),
    url: aroz ? `/media?file=${encodeURIComponent(aroz)}` : null,
  };
}

/**
 * Split an answer into text and files. While the answer streams, its last line can be a path that
 * is not finished, so that line stays out until it ends.
 */
export function splitMediaLines(text: string, streaming = false): MediaSegment[] {
  if (!text.includes("MEDIA:")) return [{ kind: "text", text }];
  const lines = text.split("\n");
  const segments: MediaSegment[] = [];
  let buffer: string[] = [];
  const flush = () => {
    if (buffer.length > 0) segments.push({ kind: "text", text: buffer.join("\n") });
    buffer = [];
  };
  lines.forEach((line, index) => {
    const match = MEDIA_LINE.exec(line);
    if (!match) {
      buffer.push(line);
      return;
    }
    if (streaming && index === lines.length - 1) return;
    flush();
    segments.push({ kind: "media", file: mediaFileFor(match[1]) });
  });
  flush();
  return segments;
}
