/**
 * The drawing of media cards and storyboard rows. The Joshu API writes the items of a whiteboard
 * and never writes elements, so this code draws each item of kind `media` or `scene` that has no
 * element yet. jWhiteboard and the whiteboard view use the same functions, and the functions run
 * in Node tests, so they take no canvas and no network.
 */
import type { ExcalidrawElement } from "@excalidraw/element/types";
import type { CwmMediaKind, CwmObject, CwmWorkspace } from "@joshu/whiteboard-cwm";

import {
  BOUND_TEXT_PADDING,
  elementBase,
  measureWrappedTextHeight,
  metadata,
  stableElementId,
  stableHash,
  wrapPlainText,
  type CwmElementData,
} from "./sceneMaterializer";

/** The link of the element of a media card. The media viewer opens from it. */
export const MEDIA_LINK_PREFIX = "joshu://media/";

export function mediaCardLink(objectId: string): string {
  return `${MEDIA_LINK_PREFIX}${encodeURIComponent(objectId)}`;
}

/** The id of the media card that a link names, or null for another link. */
export function mediaCardIdOfLink(link: string | null | undefined): string | null {
  if (!link || !link.startsWith(MEDIA_LINK_PREFIX)) return null;
  const id = decodeURIComponent(link.slice(MEDIA_LINK_PREFIX.length));
  return id.length > 0 ? id : null;
}

/** The thumbnail of a picture or a video, as the browser loaded it from the box. */
export interface MediaThumbnail {
  readonly dataURL: string;
  readonly width: number;
  readonly height: number;
}

/**
 * The thumbnails that the caller loaded, by the id of the media card. A value of null means that
 * the box has no thumbnail for the media card, so the media card gets a placeholder. A media
 * card with no entry, whose thumbnail the box has, is not drawn in this run.
 */
export type MediaThumbnails = Readonly<Record<string, MediaThumbnail | null>>;

/** One picture that an image element shows. The caller gives it to Excalidraw. */
export interface MediaImageFile {
  readonly id: string;
  readonly dataURL: string;
  readonly mimeType: "image/jpeg" | "image/svg+xml";
  readonly created: number;
}

export interface MediaDrawResult {
  /** The whole scene: the elements of the input, and the new and the changed elements. */
  readonly elements: readonly ExcalidrawElement[];
  /** The pictures of the new image elements. */
  readonly files: readonly MediaImageFile[];
  /** False when the run drew, changed, and removed nothing. */
  readonly changed: boolean;
}

const FREE_ORIGIN_X = 80;
const FREE_ORIGIN_Y = 80;
const FREE_GAP_BELOW_SCENE = 60;
const MEDIA_GAP = 24;
const MEDIA_MAX_SIDE = 256;
const MEDIA_COLUMNS = 4;
const AUDIO_CARD_WIDTH = 256;
const AUDIO_CARD_HEIGHT = 96;
const PLACEHOLDER_WIDTH = 256;
const PLACEHOLDER_HEIGHT = 144;
const ROW_CARD_WIDTH = 420;
const ROW_CLIP_MAX_WIDTH = 256;
const ROW_CLIP_MAX_HEIGHT = 144;
const ROW_GAP = 24;
const ROW_FONT_SIZE = 16;
const ROW_FONT_FAMILY = 1;
const ROW_LINE_HEIGHT = 1.25;
const ROW_COLOR_DRAFT = "#fff7e8";
const ROW_COLOR_APPROVED = "#e6f4ea";

const KIND_LABEL: Readonly<Record<CwmMediaKind, string>> = {
  picture: "Picture",
  video: "Video",
  audio: "Audio",
};

interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

function isMediaCard(object: CwmObject): boolean {
  return object.kind === "media" && object.media !== undefined;
}

function isStoryboardRow(object: CwmObject): boolean {
  return object.kind === "scene" && object.scene !== undefined;
}

/** The elements of one item, also the deleted ones. Proposal previews do not count. */
function elementsOfItem(
  scene: readonly ExcalidrawElement[],
  workspace: CwmWorkspace,
  object: CwmObject,
): ExcalidrawElement[] {
  const ids = new Set<string>([
    stableElementId(workspace.id, object.id, "card"),
    ...(object.sceneBinding?.elementIds ?? []),
  ]);
  return scene.filter((element) => {
    const data = metadata(element);
    if (data?.preview) return false;
    return ids.has(element.id) || data?.objectId === object.id;
  });
}

/**
 * The media cards that have no element and whose thumbnail the caller must load before the
 * media card can be drawn.
 */
export function mediaCardsThatNeedThumbnail(
  scene: readonly ExcalidrawElement[],
  workspace: CwmWorkspace,
): readonly CwmObject[] {
  return Object.values(workspace.objects).filter(
    (object) =>
      isMediaCard(object) &&
      object.media!.mediaKind !== "audio" &&
      object.media!.thumbnail !== undefined &&
      elementsOfItem(scene, workspace, object).length === 0,
  );
}

/**
 * The media cards whose elements the owner deleted. The caller removes each of them from the
 * items, so that the next load does not draw it again. A media card that was never drawn has no
 * element at all and is not in the answer.
 */
export function mediaCardsWithDeletedElements(
  scene: readonly ExcalidrawElement[],
  workspace: CwmWorkspace,
): readonly string[] {
  return Object.values(workspace.objects)
    .filter(isMediaCard)
    .filter((object) => {
      const elements = elementsOfItem(scene, workspace, object);
      return elements.length > 0 && elements.every((element) => element.isDeleted);
    })
    .map((object) => object.id);
}

/** The id of the media card that an element belongs to, or null. */
export function mediaCardIdOfElement(element: ExcalidrawElement): string | null {
  const data = metadata(element);
  if (data?.itemKind === "media" && data.objectId) return data.objectId;
  return mediaCardIdOfLink(element.link);
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function svgDataUrl(svg: string): string {
  const bytes = new TextEncoder().encode(svg);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `data:image/svg+xml;base64,${btoa(binary)}`;
}

function shortText(value: string, maxLength: number): string {
  const text = value.replace(/\s+/g, " ").trim();
  return text.length <= maxLength ? text : `${text.slice(0, maxLength - 1).trimEnd()}…`;
}

/** A length as the owner reads it: 0:42, 3:05, or 1:02:09. */
export function formatMediaLength(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return "";
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = String(total % 60).padStart(2, "0");
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${rest}` : `${minutes}:${rest}`;
}

/** The drawn card of an audio file: the name and the length. The box keeps no thumbnail file for audio. */
export function audioCardSvg(name: string, durationSeconds: number | undefined): string {
  const length = formatMediaLength(durationSeconds);
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${AUDIO_CARD_WIDTH * 2}" height="${AUDIO_CARD_HEIGHT * 2}" viewBox="0 0 ${AUDIO_CARD_WIDTH} ${AUDIO_CARD_HEIGHT}">`,
    `<rect x="1" y="1" width="${AUDIO_CARD_WIDTH - 2}" height="${AUDIO_CARD_HEIGHT - 2}" rx="10" fill="#f3efe8" stroke="#5f4b32" stroke-width="2"/>`,
    `<circle cx="40" cy="48" r="22" fill="#5f4b32"/>`,
    `<path d="M33 37 L33 59 L52 48 Z" fill="#f3efe8"/>`,
    `<text x="76" y="44" font-family="sans-serif" font-size="14" font-weight="600" fill="#30281f">${escapeXml(shortText(name, 22))}</text>`,
    `<text x="76" y="66" font-family="sans-serif" font-size="13" fill="#6b5f52">${escapeXml(length ? `Audio, ${length}` : "Audio")}</text>`,
    `</svg>`,
  ].join("");
}

/** The placeholder of a media card whose thumbnail is missing: the kind and the description. */
export function placeholderSvg(mediaKind: CwmMediaKind, description: string): string {
  const lines = wrapPlainText(shortText(description, 70), PLACEHOLDER_WIDTH - 32, 13).split("\n").slice(0, 3);
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${PLACEHOLDER_WIDTH * 2}" height="${PLACEHOLDER_HEIGHT * 2}" viewBox="0 0 ${PLACEHOLDER_WIDTH} ${PLACEHOLDER_HEIGHT}">`,
    `<rect x="1" y="1" width="${PLACEHOLDER_WIDTH - 2}" height="${PLACEHOLDER_HEIGHT - 2}" rx="10" fill="#ecebe8" stroke="#8a8274" stroke-width="2" stroke-dasharray="6 5"/>`,
    `<text x="16" y="34" font-family="sans-serif" font-size="14" font-weight="600" fill="#30281f">${escapeXml(`${KIND_LABEL[mediaKind]}, no thumbnail`)}</text>`,
    ...lines.map(
      (line, index) =>
        `<text x="16" y="${62 + index * 20}" font-family="sans-serif" font-size="13" fill="#6b5f52">${escapeXml(line)}</text>`,
    ),
    `</svg>`,
  ].join("");
}

function fitInside(width: number, height: number, maxWidth: number, maxHeight: number): { width: number; height: number } {
  if (!(width > 0) || !(height > 0)) return { width: maxWidth, height: maxHeight };
  const scale = Math.min(maxWidth / width, maxHeight / height, 1);
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

interface MediaPicture {
  readonly file: MediaImageFile;
  /** The size of the picture before it is fitted to its place. */
  readonly width: number;
  readonly height: number;
}

/** The picture that the element of a media card shows, or null when the caller has not loaded it yet. */
function pictureOfMediaCard(
  object: CwmObject,
  workspace: CwmWorkspace,
  thumbnails: MediaThumbnails,
  now: number,
): MediaPicture | null {
  const media = object.media!;
  const description = object.body || object.title || object.id;
  const fileId = (variant: string): string =>
    `cwm-media-${stableHash(`${workspace.id}:${object.id}:${variant}`)}`;
  if (media.mediaKind === "audio") {
    return {
      file: {
        id: fileId("audio"),
        dataURL: svgDataUrl(audioCardSvg(object.title || description, media.durationSeconds)),
        mimeType: "image/svg+xml",
        created: now,
      },
      width: AUDIO_CARD_WIDTH,
      height: AUDIO_CARD_HEIGHT,
    };
  }
  const thumbnail = thumbnails[object.id];
  if (thumbnail) {
    return {
      file: { id: fileId("thumbnail"), dataURL: thumbnail.dataURL, mimeType: "image/jpeg", created: now },
      width: thumbnail.width,
      height: thumbnail.height,
    };
  }
  if (thumbnail === null || media.thumbnail === undefined) {
    return {
      file: {
        id: fileId("placeholder"),
        dataURL: svgDataUrl(placeholderSvg(media.mediaKind, description)),
        mimeType: "image/svg+xml",
        created: now,
      },
      width: PLACEHOLDER_WIDTH,
      height: PLACEHOLDER_HEIGHT,
    };
  }
  return null;
}

function mediaElement(
  object: CwmObject,
  workspace: CwmWorkspace,
  picture: MediaPicture,
  box: Box,
): ExcalidrawElement {
  const data: CwmElementData = {
    objectId: object.id,
    role: "media",
    preview: false,
    previewText: shortText(object.body || object.title || object.id, 240),
    itemKind: "media",
    ...(object.media?.sceneId === undefined ? {} : { sceneId: object.media.sceneId }),
  };
  return {
    ...elementBase(stableElementId(workspace.id, object.id, "card"), "image", box, data),
    strokeColor: "transparent",
    backgroundColor: "transparent",
    strokeWidth: 1,
    roughness: 0,
    roundness: null,
    link: mediaCardLink(object.id),
    fileId: picture.file.id,
    status: "saved",
    scale: [1, 1],
    crop: null,
  } as unknown as ExcalidrawElement;
}

/** The text of a storyboard row, as the row card shows it. */
export function storyboardRowText(object: CwmObject): string {
  const scene = object.scene!;
  const seconds = `${scene.seconds} ${scene.seconds === 1 ? "second" : "seconds"}`;
  const lines = [`Scene ${scene.number}, ${seconds}, ${scene.status}`];
  const sees = (scene.sees || object.body).trim();
  if (sees) lines.push(`Sees: ${sees}`);
  if (scene.hears.trim()) lines.push(`Hears: ${scene.hears.trim()}`);
  return lines.join("\n").slice(0, 1200);
}

interface RowParts {
  readonly wrapped: string;
  readonly textHeight: number;
  readonly cardHeight: number;
}

function rowParts(text: string): RowParts {
  const wrapped = wrapPlainText(text, ROW_CARD_WIDTH - BOUND_TEXT_PADDING * 2, ROW_FONT_SIZE);
  const textHeight = measureWrappedTextHeight(wrapped, ROW_FONT_SIZE, ROW_LINE_HEIGHT);
  return { wrapped, textHeight, cardHeight: Math.max(ROW_CLIP_MAX_HEIGHT, textHeight + BOUND_TEXT_PADDING * 2) };
}

function rowColor(object: CwmObject): string {
  return object.scene!.status === "approved" ? ROW_COLOR_APPROVED : ROW_COLOR_DRAFT;
}

function rowElements(object: CwmObject, workspace: CwmWorkspace, x: number, y: number): ExcalidrawElement[] {
  const text = storyboardRowText(object);
  const parts = rowParts(text);
  const cardId = stableElementId(workspace.id, object.id, "card");
  const textId = stableElementId(workspace.id, object.id, "text");
  const common = { objectId: object.id, preview: false, previewText: text, itemKind: "scene" as const };
  const card = {
    ...elementBase(cardId, "rectangle", { x, y, width: ROW_CARD_WIDTH, height: parts.cardHeight }, {
      ...common,
      role: "card",
    }),
    backgroundColor: rowColor(object),
    boundElements: [{ id: textId, type: "text" as const }],
  };
  const textElement = {
    ...elementBase(
      textId,
      "text",
      {
        x: x + BOUND_TEXT_PADDING,
        y: y + BOUND_TEXT_PADDING,
        width: ROW_CARD_WIDTH - BOUND_TEXT_PADDING * 2,
        height: parts.textHeight,
      },
      { ...common, role: "text" },
    ),
    strokeColor: "#30281f",
    backgroundColor: "transparent",
    strokeWidth: 1,
    roundness: null,
    text: parts.wrapped,
    originalText: text,
    fontSize: ROW_FONT_SIZE,
    fontFamily: ROW_FONT_FAMILY,
    textAlign: "left",
    verticalAlign: "top",
    containerId: cardId,
    autoResize: true,
    lineHeight: ROW_LINE_HEIGHT,
  };
  return [card, textElement] as unknown as ExcalidrawElement[];
}

function bumped<T extends ExcalidrawElement>(element: T, changes: Record<string, unknown>, now: number): T {
  return {
    ...element,
    ...changes,
    version: (Number(element.version) || 1) + 1,
    versionNonce: (Number(element.versionNonce) || 1) + 1,
    updated: now,
  } as T;
}

/** Give the elements of a row the text and the color of the item, when the item changed. */
function refreshRowElements(
  scene: readonly ExcalidrawElement[],
  object: CwmObject,
  now: number,
): { elements: readonly ExcalidrawElement[]; changed: boolean } {
  const text = storyboardRowText(object);
  const color = rowColor(object);
  let changed = false;
  const elements = scene.map((element) => {
    const data = metadata(element);
    if (element.isDeleted || data?.itemKind !== "scene" || data.objectId !== object.id) return element;
    const sameText = data.previewText === text;
    if (data.role === "card") {
      if (sameText && element.backgroundColor === color) return element;
      changed = true;
      return bumped(
        element,
        {
          backgroundColor: color,
          height: Math.max(element.height, rowParts(text).cardHeight),
          customData: { ...element.customData, cwm: { ...data, previewText: text } },
        },
        now,
      );
    }
    if (data.role === "text" && !sameText) {
      changed = true;
      const parts = rowParts(text);
      return bumped(
        element,
        {
          text: parts.wrapped,
          originalText: text,
          height: parts.textHeight,
          customData: { ...element.customData, cwm: { ...data, previewText: text } },
        },
        now,
      );
    }
    return element;
  });
  return { elements, changed };
}

function boundsOf(elements: readonly ExcalidrawElement[]): Box | null {
  const live = elements.filter((element) => !element.isDeleted);
  if (live.length === 0) return null;
  const minX = Math.min(...live.map((element) => element.x));
  const minY = Math.min(...live.map((element) => element.y));
  const maxX = Math.max(...live.map((element) => element.x + element.width));
  const maxY = Math.max(...live.map((element) => element.y + element.height));
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/** A place below all that is on the whiteboard, at its left edge. */
function freeOrigin(scene: readonly ExcalidrawElement[]): { x: number; y: number } {
  const bounds = boundsOf(scene);
  if (!bounds) return { x: FREE_ORIGIN_X, y: FREE_ORIGIN_Y };
  return { x: bounds.x, y: bounds.y + bounds.height + FREE_GAP_BELOW_SCENE };
}

function rowCardElement(scene: readonly ExcalidrawElement[], rowId: string): ExcalidrawElement | null {
  return (
    scene.find((element) => {
      const data = metadata(element);
      return !element.isDeleted && data?.itemKind === "scene" && data.role === "card" && data.objectId === rowId;
    }) ?? null
  );
}

/**
 * Draw each media card and each storyboard row that has no element, give a changed row its new
 * text, and remove the elements of a row that the storyboard no longer has. Pass the scene with
 * its deleted elements, so that a media card that the owner just deleted is not drawn again.
 *
 * A second run with the answer of the first run draws nothing.
 */
export function materializeMediaItems(
  sceneWithDeleted: readonly ExcalidrawElement[],
  workspace: CwmWorkspace,
  thumbnails: MediaThumbnails = {},
  now: number = Date.now(),
): MediaDrawResult {
  let changed = false;
  const files: MediaImageFile[] = [];
  const objects = Object.values(workspace.objects);

  // A row that the storyboard no longer has: its elements go, and its clips stay.
  let scene: readonly ExcalidrawElement[] = sceneWithDeleted.filter((element) => {
    const data = metadata(element);
    const gone = data?.itemKind === "scene" && data.objectId !== undefined && !workspace.objects[data.objectId];
    if (gone && !element.isDeleted) changed = true;
    return !gone;
  });

  const rows = objects.filter(isStoryboardRow).sort((a, b) => a.scene!.number - b.scene!.number);
  for (const row of rows) {
    const refreshed = refreshRowElements(scene, row, now);
    if (refreshed.changed) {
      scene = refreshed.elements;
      changed = true;
    }
  }

  // New rows go below the lowest row, or to a free place when the whiteboard has no row yet.
  const missingRows = rows.filter((row) => elementsOfItem(scene, workspace, row).length === 0);
  if (missingRows.length > 0) {
    const drawnRows = rows
      .map((row) => rowCardElement(scene, row.id))
      .filter((element): element is ExcalidrawElement => element !== null);
    const lowest = drawnRows.sort((a, b) => b.y + b.height - (a.y + a.height))[0];
    const origin = lowest
      ? { x: lowest.x, y: lowest.y + lowest.height + ROW_GAP }
      : freeOrigin(scene);
    let y = origin.y;
    for (const row of missingRows) {
      const elements = rowElements(row, workspace, origin.x, y);
      scene = [...scene, ...elements];
      y += elements[0]!.height + ROW_GAP;
      changed = true;
    }
  }

  const missingMedia = objects
    .filter(isMediaCard)
    .filter((object) => elementsOfItem(scene, workspace, object).length === 0)
    .sort((a, b) => a.id.localeCompare(b.id));
  const drawable = missingMedia
    .map((object) => ({ object, picture: pictureOfMediaCard(object, workspace, thumbnails, now) }))
    .filter((entry): entry is { object: CwmObject; picture: MediaPicture } => entry.picture !== null);

  const place = (object: CwmObject, picture: MediaPicture, box: Box): void => {
    scene = [...scene, mediaElement(object, workspace, picture, box)];
    files.push(picture.file);
    changed = true;
  };

  // First the clips of a storyboard row: each goes to the right of its row and of the clips
  // that the row already has.
  const free: { object: CwmObject; picture: MediaPicture }[] = [];
  for (const entry of drawable) {
    const sceneId = entry.object.media!.sceneId;
    const rowCard = sceneId === undefined ? null : rowCardElement(scene, sceneId);
    if (!rowCard) {
      free.push(entry);
      continue;
    }
    const inRow = scene.filter((element) => {
      const data = metadata(element);
      return (
        !element.isDeleted &&
        data?.itemKind === "media" &&
        data.sceneId === sceneId &&
        element.y < rowCard.y + rowCard.height &&
        element.y + element.height > rowCard.y
      );
    });
    const right = Math.max(rowCard.x + rowCard.width, ...inRow.map((element) => element.x + element.width));
    const size = fitInside(entry.picture.width, entry.picture.height, ROW_CLIP_MAX_WIDTH, ROW_CLIP_MAX_HEIGHT);
    place(entry.object, entry.picture, { x: right + MEDIA_GAP, y: rowCard.y, ...size });
  }

  // Then the other media cards: at the place of the drop when the item has one, else in rows
  // of four at a free place.
  const origin = freeOrigin(scene);
  let column = 0;
  let x = origin.x;
  let y = origin.y;
  let rowHeight = 0;
  for (const entry of free) {
    const size = fitInside(entry.picture.width, entry.picture.height, MEDIA_MAX_SIDE, MEDIA_MAX_SIDE);
    const dropped = entry.object.geometry;
    if (dropped) {
      // The box stores the point of the drop with no size. The media card is centered on it.
      const hasSize = dropped.width > 0 && dropped.height > 0;
      place(
        entry.object,
        entry.picture,
        hasSize
          ? { x: dropped.x, y: dropped.y, width: dropped.width, height: dropped.height }
          : { x: dropped.x - size.width / 2, y: dropped.y - size.height / 2, ...size },
      );
      continue;
    }
    place(entry.object, entry.picture, { x, y, ...size });
    rowHeight = Math.max(rowHeight, size.height);
    column += 1;
    if (column >= MEDIA_COLUMNS) {
      column = 0;
      x = origin.x;
      y += rowHeight + MEDIA_GAP;
      rowHeight = 0;
    } else {
      x += size.width + MEDIA_GAP;
    }
  }

  return { elements: changed ? scene : sceneWithDeleted, files, changed };
}

/**
 * The media card under a point of the whiteboard, or null. The last element in the order is on
 * top. The check does not turn the point for a rotated element, which is enough for a double-click.
 */
export function mediaCardAtPoint(
  scene: readonly ExcalidrawElement[],
  point: { readonly x: number; readonly y: number },
): string | null {
  for (let index = scene.length - 1; index >= 0; index -= 1) {
    const element = scene[index]!;
    if (element.isDeleted || element.type !== "image") continue;
    const inside =
      point.x >= element.x &&
      point.x <= element.x + element.width &&
      point.y >= element.y &&
      point.y <= element.y + element.height;
    if (!inside) continue;
    const id = mediaCardIdOfElement(element);
    if (id) return id;
  }
  return null;
}
