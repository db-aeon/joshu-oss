/**
 * The media files of the media card links in a text of the owner outbox.
 *
 * A reply of the companion names a file with the whiteboard link that opens its media card
 * (`…/whiteboard?path=<whiteboard>&open=<id>`). The Slack sender and the Telegram sender upload
 * the media file of each such link with the text, the same as the PDF of a report link. The text
 * keeps the link, so a failed upload loses nothing.
 */
import { statSync } from "node:fs";
import path from "node:path";

import { CwmMediaService } from "./excalidraw/media.js";
import { cwmBoardService } from "./excalidrawApi.js";
import { resolveJoshuPublicApiBase } from "./ownerChannel/publicUrl.js";

/** The most files that one text brings. A video ad with more scenes keeps its links. */
export const MAX_MEDIA_FILES_IN_TEXT = 10;
/** The largest file that the box uploads to a chat. A bot of Telegram can send 50 MB. */
export const MAX_MEDIA_UPLOAD_BYTES = 45 * 1024 * 1024;

const LINK_IN_TEXT = /https?:\/\/[^\s<>"')\]]+/g;
const MEDIA_CARD_ID = /^obj-\d{4,}$/;

export type MediaLinkFile = { path: string; filename: string; title: string };

export type MediaLinkDeps = {
  /** The address of the Joshu API that the owner reaches, for example `https://box.example.com/joshu`. */
  publicBase?: string;
  /** The media file of a media card. Default: the media service of this box. */
  resolve?: (boardPath: string, id: string) => Promise<{ absolutePath: string; description: string }>;
};

const services = new WeakMap<object, CwmMediaService>();

async function resolveOnBox(boardPath: string, id: string): Promise<{ absolutePath: string; description: string }> {
  const board = cwmBoardService();
  let media = services.get(board);
  if (!media) {
    media = new CwmMediaService(board.store);
    services.set(board, media);
  }
  const resolved = await media.resolveMediaCardFile(boardPath, id, "file");
  return { absolutePath: resolved.absolutePath, description: resolved.card.body };
}

/** The whiteboard and the media card of each media card link of this box in `text`, each one once. */
export function mediaCardLinksInText(text: string, publicBase = resolveJoshuPublicApiBase()): { board: string; id: string }[] {
  const page = `${publicBase.replace(/\/+$/, "")}/whiteboard`;
  const found: { board: string; id: string }[] = [];
  for (const [raw] of text.matchAll(LINK_IN_TEXT)) {
    // A link at the end of a sentence can have a period or a comma after it.
    const link = raw.replace(/[.,;:!?]+$/, "");
    if (!link.startsWith(`${page}?`)) continue;
    let url: URL;
    try {
      url = new URL(link);
    } catch {
      continue;
    }
    const board = url.searchParams.get("path") ?? "";
    const id = url.searchParams.get("open") ?? "";
    if (!board || !MEDIA_CARD_ID.test(id)) continue;
    if (!found.some((f) => f.board === board && f.id === id)) found.push({ board, id });
  }
  return found;
}

/** The media files of the media card links in an owner outbox text. Never throws. */
export async function mediaFilesInText(text: string, deps: MediaLinkDeps = {}): Promise<MediaLinkFile[]> {
  if (!text.includes("/whiteboard?")) return [];
  const files: MediaLinkFile[] = [];
  try {
    const resolve = deps.resolve ?? resolveOnBox;
    for (const { board, id } of mediaCardLinksInText(text, deps.publicBase)) {
      if (files.length >= MAX_MEDIA_FILES_IN_TEXT) break;
      try {
        const { absolutePath, description } = await resolve(board, id);
        const size = statSync(absolutePath).size;
        if (size === 0 || size > MAX_MEDIA_UPLOAD_BYTES) continue;
        if (!files.some((f) => f.path === absolutePath)) {
          files.push({ path: absolutePath, filename: path.basename(absolutePath), title: description.slice(0, 120) || id });
        }
      } catch {
        // The whiteboard or the media file is gone. The text still has the link.
      }
    }
  } catch {
    return files;
  }
  return files;
}
