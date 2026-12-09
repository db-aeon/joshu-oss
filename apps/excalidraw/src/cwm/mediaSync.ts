/**
 * How an open whiteboard gets the media cards that the box added: the addresses of the media
 * routes, the loading of thumbnails, one drawing run, and the check for new events (change
 * media-studio-board, D4 and D5). No function here needs React, so the tests run in Node.
 */
import type { ExcalidrawElement } from "@excalidraw/element/types";
import type { CwmObject, CwmWorkspace } from "@joshu/whiteboard-cwm";

import {
  materializeMediaItems,
  mediaCardsThatNeedThumbnail,
  type MediaDrawResult,
  type MediaThumbnail,
  type MediaThumbnails,
} from "./mediaMaterializer";

/** jWhiteboard asks for new events at this interval while its window is visible. */
export const BOARD_EVENTS_POLL_MS = 5_000;

/** The base address of the media routes, from the base address of the item routes. */
export function resolveMediaApiBase(cwmApiBase: string): string {
  return cwmApiBase.replace(/\/+$/, "").replace(/\/cwm$/, "");
}

function mediaUrl(base: string, route: string, query: Readonly<Record<string, string>>): string {
  const search = new URLSearchParams(query).toString();
  return `${base}${route}?${search}`;
}

export function mediaThumbnailUrl(base: string, boardPath: string, id: string): string {
  return mediaUrl(base, "/media/thumb", { path: boardPath, id });
}

export function mediaFileUrl(base: string, boardPath: string, id: string, download = false): string {
  return mediaUrl(base, "/media/file", { path: boardPath, id, ...(download ? { download: "1" } : {}) });
}

export function mediaUploadUrl(
  base: string,
  boardPath: string,
  fileName: string,
  point?: { readonly x: number; readonly y: number },
): string {
  return mediaUrl(base, "/media/upload", {
    path: boardPath,
    name: fileName,
    ...(point ? { x: String(Math.round(point.x)), y: String(Math.round(point.y)) } : {}),
  });
}

/**
 * Loads the thumbnail of one media card. The answer is null when the box has no thumbnail file,
 * and the loader throws when the request failed for another reason.
 */
export type ThumbnailLoader = (objectId: string) => Promise<MediaThumbnail | null>;

/**
 * Load the thumbnails of the given media cards. A media card whose request failed gets no
 * entry, so the drawing waits for the next run and does not draw a placeholder for a thumbnail
 * that exists.
 */
export async function loadThumbnails(
  cards: readonly CwmObject[],
  load: ThumbnailLoader,
): Promise<MediaThumbnails> {
  const entries = await Promise.all(
    cards.map(async (card): Promise<readonly [string, MediaThumbnail | null] | null> => {
      try {
        return [card.id, await load(card.id)];
      } catch {
        return null;
      }
    }),
  );
  return Object.fromEntries(entries.filter((entry): entry is readonly [string, MediaThumbnail | null] => entry !== null));
}

export interface DrawMediaInput {
  /** The elements of the whiteboard now, with the deleted ones. Read again after the thumbnails load. */
  readonly getElements: () => readonly ExcalidrawElement[];
  readonly workspace: CwmWorkspace;
  readonly loadThumbnail: ThumbnailLoader;
  readonly now?: number;
}

/**
 * One drawing run: load the thumbnails that are needed, then draw on the elements as they are
 * after the load. A change that the owner made while the thumbnails loaded is kept, because the
 * run reads the elements again and only adds to them.
 */
export async function drawMediaItems(input: DrawMediaInput): Promise<MediaDrawResult> {
  const needed = mediaCardsThatNeedThumbnail(input.getElements(), input.workspace);
  const thumbnails = needed.length > 0 ? await loadThumbnails(needed, input.loadThumbnail) : {};
  return materializeMediaItems(input.getElements(), input.workspace, thumbnails, input.now);
}

export interface BoardEventsPollInput {
  /** False while the window is hidden. A hidden window asks nothing. */
  readonly isVisible: () => boolean;
  /** The last event that this window has, or null while no whiteboard is loaded. */
  readonly localHead: () => number | null;
  /** Ask the box for its last event after the given one. */
  readonly fetchHead: (afterSequence: number) => Promise<number>;
  /** Load the items again. Called only when the box has a newer event. */
  readonly onNewer: () => Promise<void>;
}

/** One check for new events. The answer is true when the box had a newer event. */
export async function pollBoardEvents(input: BoardEventsPollInput): Promise<boolean> {
  if (!input.isVisible()) return false;
  const head = input.localHead();
  if (head === null) return false;
  const serverHead = await input.fetchHead(head);
  // The window can get a newer head from its own save while the request runs.
  const headNow = input.localHead();
  if (headNow === null || serverHead <= headNow) return false;
  await input.onNewer();
  return true;
}

/** Run a check at each interval, one at a time. The answer stops the checks. */
export function startBoardEventsPoll(
  tick: () => Promise<unknown>,
  intervalMs: number = BOARD_EVENTS_POLL_MS,
): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void tick()
      .catch((error) => console.warn("[cwm] events poll failed", error))
      .finally(() => {
        running = false;
      });
  }, intervalMs);
  return () => clearInterval(timer);
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error("could not read the thumbnail"));
    reader.readAsDataURL(blob);
  });
}

function imageSize(dataURL: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve({ width: image.naturalWidth, height: image.naturalHeight });
    image.onerror = () => reject(new Error("could not decode the thumbnail"));
    image.src = dataURL;
  });
}

/** The thumbnail loader of a browser: it asks the thumbnail route of the box. */
export function browserThumbnailLoader(base: string, boardPath: string): ThumbnailLoader {
  return async (objectId) => {
    const response = await fetch(mediaThumbnailUrl(base, boardPath, objectId));
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`thumbnail route answered HTTP ${response.status}`);
    const dataURL = await blobToDataUrl(await response.blob());
    return { dataURL, ...(await imageSize(dataURL)) };
  };
}

/** The part of the Excalidraw state that turns a point of the window into a point of the whiteboard. */
export interface ViewportState {
  readonly zoom?: { readonly value?: number };
  readonly offsetLeft?: number;
  readonly offsetTop?: number;
  readonly scrollX: number;
  readonly scrollY: number;
}

export function clientToScenePoint(
  client: { readonly clientX: number; readonly clientY: number },
  state: ViewportState,
): { x: number; y: number } {
  const zoom = Math.max(Number(state.zoom?.value) || 1, 0.01);
  const offsetLeft = Number.isFinite(state.offsetLeft) ? Number(state.offsetLeft) : 0;
  const offsetTop = Number.isFinite(state.offsetTop) ? Number(state.offsetTop) : 0;
  return {
    x: (client.clientX - offsetLeft) / zoom - state.scrollX,
    y: (client.clientY - offsetTop) / zoom - state.scrollY,
  };
}

/** A dropped file that Excalidraw itself opens: a whiteboard file or a library. */
export function isExcalidrawFileName(name: string): boolean {
  return /\.(excalidraw|excalidrawlib|json)$/i.test(name);
}

export type MediaUploadResult =
  | { readonly ok: true }
  /** The box refused the file. The reason is a sentence for the owner. */
  | { readonly ok: false; readonly reason: string };

/**
 * Send one file of the owner to the box as a new media card. The box checks the kind and the
 * size of the file and answers with the reason when it refuses the file.
 */
export async function uploadMediaFile(
  base: string,
  boardPath: string,
  file: { readonly name: string; readonly type: string } & Blob,
  point?: { readonly x: number; readonly y: number },
  fetchImpl: typeof fetch = fetch,
): Promise<MediaUploadResult> {
  try {
    const response = await fetchImpl(mediaUploadUrl(base, boardPath, file.name, point), {
      method: "POST",
      headers: { "Content-Type": file.type || "application/octet-stream" },
      body: file,
    });
    if (response.ok) return { ok: true };
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    if (response.status === 401) return { ok: false, reason: "Sign in to the desktop again to add a file." };
    return { ok: false, reason: body.error ?? "The box could not take the file. Try again." };
  } catch {
    return { ok: false, reason: "The box did not answer. Check the connection and try again." };
  }
}
