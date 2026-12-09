/**
 * How much space the media folders of all whiteboards take. The box health check reports the
 * numbers, so that the fleet audit sees a box whose media files fill the disk. Nothing but the
 * owner deletes a media file.
 */
import { readdir, stat } from "node:fs/promises";
import path from "node:path";

import { CWM_MEDIA_FOLDER_SUFFIX } from "./paths.js";

const MAX_DEPTH = 5;
const CACHE_MS = 60_000;

export interface WhiteboardMediaUsage {
  /** Number of media folders. */
  readonly folders: number;
  /** Number of files in the media folders, with the thumbnails. */
  readonly files: number;
  /** Bytes of those files. */
  readonly bytes: number;
}

async function folderUsage(directory: string): Promise<{ files: number; bytes: number }> {
  let files = 0;
  let bytes = 0;
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const absolutePath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      const inner = await folderUsage(absolutePath);
      files += inner.files;
      bytes += inner.bytes;
    } else if (entry.isFile()) {
      const info = await stat(absolutePath).catch(() => null);
      if (info) {
        files += 1;
        bytes += info.size;
      }
    }
  }
  return { files, bytes };
}

/** Add up the media folders (`<name>.media`) under the files root. */
export async function measureWhiteboardMedia(filesRoot: string): Promise<WhiteboardMediaUsage> {
  let folders = 0;
  let files = 0;
  let bytes = 0;
  const walk = async (directory: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH) return;
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const absolutePath = path.join(directory, entry.name);
      if (entry.name.endsWith(CWM_MEDIA_FOLDER_SUFFIX)) {
        const usage = await folderUsage(absolutePath);
        folders += 1;
        files += usage.files;
        bytes += usage.bytes;
      } else {
        await walk(absolutePath, depth + 1);
      }
    }
  };
  await walk(filesRoot, 0);
  return { folders, files, bytes };
}

/**
 * The same numbers, kept for a minute. The control plane and the fleet scripts ask the health
 * check often, and a walk over all media files each time would be wasted work.
 */
export function cachedWhiteboardMediaUsage(
  filesRoot: () => string | null,
  now: () => number = Date.now,
): () => Promise<WhiteboardMediaUsage> {
  let cached: { at: number; root: string; value: WhiteboardMediaUsage } | undefined;
  return async () => {
    const root = filesRoot();
    if (!root) return { folders: 0, files: 0, bytes: 0 };
    if (cached && cached.root === root && now() - cached.at < CACHE_MS) return cached.value;
    const value = await measureWhiteboardMedia(root);
    cached = { at: now(), root, value };
    return value;
  };
}
