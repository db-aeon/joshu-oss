/**
 * The media cards of a whiteboard. This module is the only place that makes an item of kind
 * `media`. It checks the media file first, so a media card always has a file in the media
 * folder of its own whiteboard, and it gives the id.
 */
import {
  CWM_STORYBOARD_STATUSES,
  deriveInverseOperations,
  nextMediaCardId,
  type CwmActor,
  type CwmEvent,
  type CwmGeometry,
  type CwmMediaKind,
  type CwmMediaRole,
  type CwmMediaSource,
  type CwmObject,
  type CwmSemanticOperation,
  type CwmStoryboardStatus,
  type CwmWorkspace,
} from "@joshu/whiteboard-cwm";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rename, stat } from "node:fs/promises";
import path from "node:path";

import { CwmConflictError, CwmInputError, CwmMediaFileError, CwmMediaNotFoundError } from "./errors.js";
import {
  CWM_BOARD_SUFFIX,
  CWM_MEDIA_FOLDER_SUFFIX,
  CWM_THUMBNAILS_FOLDER,
  resolveCwmBoardPaths,
  resolveCwmMediaFilePath,
} from "./paths.js";
import {
  MEDIA_EXTENSIONS,
  makeThumbnailFile,
  mediaExtension,
  probeMediaFile,
  type MediaProbe,
  type ThumbnailMaker,
} from "./mediaTools.js";
import { isPathWithin, type CwmBoardStore } from "./store.js";

/** The most characters of the description of a media card. */
export const MAX_DESCRIPTION_LENGTH = 2_000;
const MAX_SLUG_WORDS = 6;
const MAX_SLUG_LENGTH = 48;
const MUTATE_ATTEMPTS = 4;
const MAX_BOARD_DEPTH = 5;
const MAX_BOARDS = 500;
const MAX_SCENES = 40;
const MAX_SCENE_TEXT = 2_000;
const MAX_SCENE_SECONDS = 600;

export interface BoardSummary {
  /** Path of the whiteboard, relative to the files root. */
  readonly path: string;
  readonly name: string;
  readonly mediaCards: number;
  readonly updatedAt: string;
}

export interface MediaCardSummary {
  readonly id: string;
  readonly mediaKind: CwmMediaKind;
  readonly description: string;
  /** Path of the media file, relative to the files root. */
  readonly file: string;
  readonly fileName: string;
  readonly hasThumbnail: boolean;
  readonly durationSeconds?: number;
  readonly source: CwmMediaSource;
  readonly role?: CwmMediaRole;
  readonly sceneId?: string;
  readonly createdAt: string;
}

export interface SceneSummary {
  readonly id: string;
  readonly number: number;
  readonly sees: string;
  readonly hears: string;
  readonly seconds: number;
  readonly status: CwmStoryboardStatus;
  /** Ids of the media cards that belong to the scene. */
  readonly mediaCardIds: readonly string[];
}

/** The largest whiteboard file that the whiteboard view reads. A whiteboard file holds thumbnails, and no media file. */
const MAX_VIEW_SCENE_BYTES = 20 * 1024 * 1024;

/** What the whiteboard view needs of one whiteboard: the drawing and the items. */
export interface BoardView {
  readonly path: string;
  /** The name of the whiteboard: the file name with no extension. */
  readonly name: string;
  /** The content of the whiteboard file. */
  readonly scene: unknown;
  readonly workspace: CwmWorkspace;
}

export interface BoardMedia {
  readonly path: string;
  /** The media folder, relative to the files root. */
  readonly mediaFolder: string;
  readonly headSequence: number;
  readonly cards: readonly MediaCardSummary[];
  /** Null when the whiteboard has no storyboard. */
  readonly storyboard: { readonly status: CwmStoryboardStatus; readonly scenes: readonly SceneSummary[] } | null;
}

export interface SceneInput {
  readonly sees: string;
  readonly hears: string;
  readonly seconds: number;
}

export interface SetStoryboardRequest {
  readonly path: string;
  /** The rows in order. Row 1 is the first scene. A shorter list removes the later rows. */
  readonly scenes: readonly SceneInput[];
  /** Without a status, a row keeps its status, and a new or changed row is a draft. */
  readonly status?: CwmStoryboardStatus;
}

/** The id of the storyboard row with this number. */
export function sceneRowId(number: number): string {
  return `scene-${number}`;
}

export interface CwmMediaDependencies {
  readonly now?: () => string;
  readonly id?: (prefix: string) => string;
  readonly probe?: MediaProbe;
  readonly makeThumbnail?: ThumbnailMaker;
}

export interface AddMediaCardRequest {
  /** Path of the whiteboard, relative to the files root. */
  readonly path: string;
  /** Path of the media file, relative to the media folder of the whiteboard. */
  readonly file: string;
  readonly description: string;
  readonly source: CwmMediaSource;
  /** When given, the file must be of this kind. */
  readonly mediaKind?: CwmMediaKind;
  readonly role?: CwmMediaRole;
  /** Id of the storyboard row that the media card belongs to. */
  readonly sceneId?: string;
  /** The place of a drop of the owner. Without it, jWhiteboard picks a free place. */
  readonly geometry?: CwmGeometry;
  /** Words for the file name, when the description is not a good source, for example a file name. */
  readonly nameWords?: string;
}

export interface AddMediaCardResult {
  readonly card: CwmObject;
  /** False when a media card for the same media file was there already. */
  readonly created: boolean;
  readonly workspace: CwmWorkspace;
}

/** Words of a description for a file name, for example "blue-bottle-on-a-rock". */
export function mediaFileSlug(description: string): string {
  const words = description
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .slice(0, MAX_SLUG_WORDS);
  let slug = "";
  for (const word of words) {
    const next = slug ? `${slug}-${word}` : word;
    if (next.length > MAX_SLUG_LENGTH) break;
    slug = next;
  }
  return slug || "file";
}

function findCardByFile(workspace: CwmWorkspace, file: string): CwmObject | undefined {
  return Object.values(workspace.objects).find(
    (object) => object.kind === "media" && object.media?.file === file,
  );
}

/** Carries the media card that already has the media file out of the store mutation. */
class ExistingMediaCard extends Error {
  constructor(
    readonly card: CwmObject,
    readonly workspace: CwmWorkspace,
  ) {
    super("media card exists");
  }
}

export class CwmMediaService {
  private readonly now: () => string;
  private readonly id: (prefix: string) => string;
  private readonly probe: MediaProbe;
  private readonly makeThumbnail: ThumbnailMaker;

  constructor(
    readonly store: CwmBoardStore,
    dependencies: CwmMediaDependencies = {},
  ) {
    this.now = dependencies.now ?? (() => new Date().toISOString());
    this.id = dependencies.id ?? ((prefix) => `${prefix}-${randomUUID()}`);
    this.probe = dependencies.probe ?? probeMediaFile;
    this.makeThumbnail = dependencies.makeThumbnail ?? makeThumbnailFile;
  }

  /**
   * Add the media card for a media file that is in the media folder of the whiteboard. The
   * media file gets its final name, `<id>-<words of the description>.<extension>`.
   */
  async addMediaCard(input: AddMediaCardRequest): Promise<AddMediaCardResult> {
    const description = typeof input.description === "string" ? input.description.trim() : "";
    if (!description) throw new CwmInputError("description is required");
    if (description.length > MAX_DESCRIPTION_LENGTH) {
      throw new CwmInputError(`description must be at most ${MAX_DESCRIPTION_LENGTH} characters`);
    }
    const paths = resolveCwmBoardPaths(this.store.filesRoot, input.path);
    const sourcePath = resolveCwmMediaFilePath(paths, input.file);

    // A media card for this media file may exist, under the name that the request gives.
    const head = await this.store.getHead(input.path);
    const known = findCardByFile(head.workspace, input.file);
    if (known) return { card: known, created: false, workspace: head.workspace };

    const checked = await this.checkMediaFile(paths.mediaFolderPath, sourcePath, input.mediaKind);
    const actor: CwmActor = input.source === "owner" ? "HUMAN" : "AI";

    for (let attempt = 1; ; attempt += 1) {
      let renamedTo: string | undefined;
      try {
        const current = attempt === 1 ? head : await this.store.getHead(input.path);
        const committed = await this.store.mutate(
          input.path,
          current.workspace.headSequence,
          async (loaded) => {
            const existing = findCardByFile(loaded.workspace, input.file);
            if (existing) throw new ExistingMediaCard(existing, loaded.workspace);
            if (input.sceneId !== undefined && loaded.workspace.objects[input.sceneId]?.kind !== "scene") {
              throw new CwmInputError(`The storyboard has no row "${input.sceneId}"`);
            }

            const id = nextMediaCardId(loaded.workspace);
            const fileName = `${id}-${mediaFileSlug(input.nameWords ?? description)}.${checked.extension}`;
            const finalPath = path.join(paths.mediaFolderPath, fileName);
            if (finalPath !== sourcePath) {
              await rename(sourcePath, finalPath);
              renamedTo = finalPath;
            }
            const thumbnail = `${CWM_THUMBNAILS_FOLDER}/${id}.jpg`;
            const hasThumbnail = await this.makeThumbnail(
              checked.kind,
              finalPath,
              path.join(paths.thumbnailsFolderPath, `${id}.jpg`),
            );

            const occurredAt = this.now();
            const card: CwmObject = {
              id,
              kind: "media",
              phase: "accepted",
              body: description,
              createdBy: actor,
              createdAt: occurredAt,
              updatedAt: occurredAt,
              provenance: [],
              ...(input.geometry === undefined ? {} : { geometry: input.geometry }),
              media: {
                mediaKind: checked.kind,
                file: fileName,
                ...(hasThumbnail ? { thumbnail } : {}),
                ...(checked.durationSeconds === undefined
                  ? {}
                  : { durationSeconds: Math.round(checked.durationSeconds * 10) / 10 }),
                source: input.source,
                ...(input.role === undefined ? {} : { role: input.role }),
                ...(input.sceneId === undefined ? {} : { sceneId: input.sceneId }),
              },
            };
            const event: CwmEvent = {
              id: this.id("event"),
              workspaceId: loaded.workspace.id,
              sequence: loaded.workspace.headSequence + 1,
              kind: "OPERATIONS_APPLIED",
              actor,
              actionClass: "MECHANICAL",
              occurredAt,
              operations: [{ type: "UPSERT_OBJECT", object: card }],
              inverseOperations: [{ type: "REMOVE_OBJECT", objectId: id }],
              reason: "media card added",
            };
            return { event };
          },
        );
        const written = committed.event.operations[0];
        const card =
          written?.type === "UPSERT_OBJECT" ? committed.workspace.objects[written.object.id] : undefined;
        if (!card) throw new CwmConflictError("The media card was not written");
        return { card, created: true, workspace: committed.workspace };
      } catch (error) {
        if (error instanceof ExistingMediaCard) {
          return { card: error.card, created: false, workspace: error.workspace };
        }
        // The media card was not written, so the media file gets its first name back.
        if (renamedTo !== undefined) await rename(renamedTo, sourcePath).catch(() => undefined);
        // Another write came first. Read the whiteboard again and try once more.
        if (error instanceof CwmConflictError && attempt < MUTATE_ATTEMPTS) continue;
        throw error;
      }
    }
  }

  /** The whiteboards of the owner, newest first. This reads files and writes nothing. */
  async listBoards(): Promise<readonly BoardSummary[]> {
    const root = this.store.filesRoot;
    const boards: BoardSummary[] = [];
    const walk = async (directory: string, depth: number): Promise<void> => {
      if (depth > MAX_BOARD_DEPTH || boards.length >= MAX_BOARDS) return;
      let entries;
      try {
        entries = await readdir(directory, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (boards.length >= MAX_BOARDS) return;
        if (entry.name.startsWith(".")) continue;
        const absolutePath = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          if (!entry.name.endsWith(CWM_MEDIA_FOLDER_SUFFIX)) await walk(absolutePath, depth + 1);
          continue;
        }
        if (!entry.isFile() || !entry.name.endsWith(CWM_BOARD_SUFFIX)) continue;
        const info = await stat(absolutePath).catch(() => null);
        if (!info) continue;
        boards.push({
          path: path.relative(root, absolutePath).split(path.sep).join("/"),
          name: entry.name.slice(0, -CWM_BOARD_SUFFIX.length),
          mediaCards: await countMediaCards(`${absolutePath}.cwm.json`),
          updatedAt: info.mtime.toISOString(),
        });
      }
    };
    await walk(root, 0);
    return boards.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  /**
   * The drawing and the items of one whiteboard, for the whiteboard view. This reads files and
   * writes nothing, also when the whiteboard has no item file yet.
   */
  async readBoardForView(boardPath: string): Promise<BoardView> {
    const loaded = await this.store.readHead(boardPath);
    const info = await stat(loaded.paths.boardPath);
    if (info.size > MAX_VIEW_SCENE_BYTES) {
      throw new CwmInputError("The whiteboard file is too large for the whiteboard view");
    }
    let scene: unknown;
    try {
      scene = JSON.parse(await readFile(loaded.paths.boardPath, "utf8"));
    } catch {
      throw new CwmInputError("The whiteboard file is not a valid drawing");
    }
    return {
      path: loaded.paths.relativePath,
      name: path.basename(loaded.paths.relativePath).slice(0, -CWM_BOARD_SUFFIX.length),
      scene,
      workspace: loaded.workspace,
    };
  }

  /** The media cards and the storyboard of one whiteboard. This reads files and writes nothing. */
  async listMedia(boardPath: string): Promise<BoardMedia> {
    const loaded = await this.store.readHead(boardPath);
    const objects = Object.values(loaded.workspace.objects);
    const cards = objects
      .filter((object) => object.kind === "media" && object.media !== undefined)
      .sort((left, right) => left.id.localeCompare(right.id))
      .map((object): MediaCardSummary => {
        const media = object.media!;
        return {
          id: object.id,
          mediaKind: media.mediaKind,
          description: object.body,
          file: `${loaded.paths.mediaFolderRelativePath}/${media.file}`,
          fileName: media.file,
          hasThumbnail: media.thumbnail !== undefined,
          ...(media.durationSeconds === undefined ? {} : { durationSeconds: media.durationSeconds }),
          source: media.source,
          ...(media.role === undefined ? {} : { role: media.role }),
          ...(media.sceneId === undefined ? {} : { sceneId: media.sceneId }),
          createdAt: object.createdAt,
        };
      });
    const scenes = objects
      .filter((object) => object.kind === "scene" && object.scene !== undefined)
      .sort((left, right) => left.scene!.number - right.scene!.number)
      .map((object): SceneSummary => {
        const scene = object.scene!;
        return {
          id: object.id,
          number: scene.number,
          sees: scene.sees,
          hears: scene.hears,
          seconds: scene.seconds,
          status: scene.status,
          mediaCardIds: cards.filter((card) => card.sceneId === object.id).map((card) => card.id),
        };
      });
    return {
      path: loaded.paths.relativePath,
      mediaFolder: loaded.paths.mediaFolderRelativePath,
      headSequence: loaded.workspace.headSequence,
      cards,
      storyboard:
        scenes.length === 0
          ? null
          : {
              status: scenes.every((scene) => scene.status === "approved") ? "approved" : "draft",
              scenes,
            },
    };
  }

  /** Change the description of a media card. */
  async describeMediaCard(input: {
    readonly path: string;
    readonly id: string;
    readonly description: string;
  }): Promise<CwmObject> {
    const description = typeof input.description === "string" ? input.description.trim() : "";
    if (!description) throw new CwmInputError("description is required");
    if (description.length > MAX_DESCRIPTION_LENGTH) {
      throw new CwmInputError(`description must be at most ${MAX_DESCRIPTION_LENGTH} characters`);
    }
    const workspace = await this.apply(input.path, "AI", "media card described", (current) => {
      const card = requireMediaCard(current, input.id);
      return [{ type: "UPSERT_OBJECT", object: { ...card, body: description, updatedAt: this.now() } }];
    });
    return requireMediaCard(workspace, input.id);
  }

  /** Write the rows of the storyboard, in order, and set their status. */
  async setStoryboard(input: SetStoryboardRequest): Promise<BoardMedia> {
    if (!Array.isArray(input.scenes) || input.scenes.length === 0) {
      throw new CwmInputError("scenes must have at least one row");
    }
    if (input.scenes.length > MAX_SCENES) {
      throw new CwmInputError(`A storyboard can have at most ${MAX_SCENES} rows`);
    }
    if (input.status !== undefined && !CWM_STORYBOARD_STATUSES.includes(input.status)) {
      throw new CwmInputError(`status must be one of ${CWM_STORYBOARD_STATUSES.join(", ")}`);
    }
    const rows = input.scenes.map((scene, index) => checkScene(scene, index));

    await this.apply(input.path, "AI", "storyboard written", (workspace) => {
      const occurredAt = this.now();
      const operations: CwmSemanticOperation[] = [];
      rows.forEach((row, index) => {
        const number = index + 1;
        const id = sceneRowId(number);
        const existing = workspace.objects[id];
        if (existing !== undefined && existing.kind !== "scene") {
          throw new CwmConflictError(`The item "${id}" is not a storyboard row`);
        }
        const before = existing?.scene;
        const sameText =
          before !== undefined &&
          before.sees === row.sees &&
          before.hears === row.hears &&
          before.seconds === row.seconds;
        const status = input.status ?? (sameText ? before.status : "draft");
        if (sameText && before.status === status && before.number === number) return;
        operations.push({
          type: "UPSERT_OBJECT",
          object: {
            id,
            kind: "scene",
            phase: "accepted",
            body: row.sees,
            createdBy: existing?.createdBy ?? "AI",
            createdAt: existing?.createdAt ?? occurredAt,
            updatedAt: occurredAt,
            provenance: existing?.provenance ?? [],
            ...(existing?.geometry === undefined ? {} : { geometry: existing.geometry }),
            ...(existing?.sceneBinding === undefined ? {} : { sceneBinding: existing.sceneBinding }),
            scene: { number, ...row, status },
          },
        });
      });
      // A shorter storyboard removes the later rows. Their clips stay as media cards with no row.
      for (const object of Object.values(workspace.objects)) {
        if (object.kind === "scene" && (object.scene?.number ?? 0) > rows.length) {
          operations.push({ type: "REMOVE_OBJECT", objectId: object.id });
        }
      }
      return operations;
    });
    return this.listMedia(input.path);
  }

  /** The media file or the thumbnail of a media card, checked to be inside the media folder. */
  async resolveMediaCardFile(
    boardPath: string,
    id: string,
    which: "file" | "thumbnail",
  ): Promise<{ readonly absolutePath: string; readonly card: CwmObject }> {
    const loaded = await this.store.readHead(boardPath);
    const card = requireMediaCard(loaded.workspace, id);
    const media = card.media!;
    const missing = (name: string): CwmMediaNotFoundError =>
      new CwmMediaNotFoundError("MEDIA_FILE_MISSING", `The file "${name}" is not in the media folder`, {
        file: name,
        folder: loaded.paths.mediaFolderRelativePath,
      });
    if (which === "thumbnail") {
      if (media.thumbnail === undefined) throw missing(`${CWM_THUMBNAILS_FOLDER}/${id}.jpg`);
      // The thumbnail path is made by this module, so it is a file name in the thumbnails folder.
      const absolutePath = path.join(loaded.paths.thumbnailsFolderPath, path.basename(media.thumbnail));
      if (!(await isNormalFile(absolutePath))) throw missing(media.thumbnail);
      return { absolutePath, card };
    }
    const absolutePath = resolveCwmMediaFilePath(loaded.paths, media.file);
    if (!(await isNormalFile(absolutePath))) throw missing(media.file);
    const [realFolder, realFile] = await Promise.all([
      realpath(loaded.paths.mediaFolderPath),
      realpath(absolutePath),
    ]);
    if (!isPathWithin(realFolder, realFile)) throw missing(media.file);
    return { absolutePath, card };
  }

  /** Apply operations that this module built, and try again when another write came first. */
  private async apply(
    boardPath: string,
    actor: CwmActor,
    reason: string,
    build: (workspace: CwmWorkspace) => readonly CwmSemanticOperation[],
  ): Promise<CwmWorkspace> {
    for (let attempt = 1; ; attempt += 1) {
      const head = await this.store.getHead(boardPath);
      const operations = build(head.workspace);
      if (operations.length === 0) return head.workspace;
      try {
        const committed = await this.store.mutate(boardPath, head.workspace.headSequence, (loaded) => {
          const current = build(loaded.workspace);
          const event: CwmEvent = {
            id: this.id("event"),
            workspaceId: loaded.workspace.id,
            sequence: loaded.workspace.headSequence + 1,
            kind: "OPERATIONS_APPLIED",
            actor,
            actionClass: "MECHANICAL",
            occurredAt: this.now(),
            operations: current,
            inverseOperations: deriveInverseOperations(loaded.workspace, current),
            reason,
          };
          return { event };
        });
        return committed.workspace;
      } catch (error) {
        if (error instanceof CwmConflictError && attempt < MUTATE_ATTEMPTS) continue;
        throw error;
      }
    }
  }

  /** The checks of a media file: inside the media folder, a file, not empty, and of its kind. */
  private async checkMediaFile(
    mediaFolderPath: string,
    absolutePath: string,
    expectedKind: CwmMediaKind | undefined,
  ): Promise<{ kind: CwmMediaKind; extension: string; durationSeconds?: number }> {
    await mkdir(mediaFolderPath, { recursive: true });
    let info;
    try {
      info = await lstat(absolutePath);
    } catch {
      throw new CwmMediaFileError("The media file does not exist in the media folder of the whiteboard");
    }
    // A link in the media folder could point to another file of the owner.
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new CwmMediaFileError("The media file must be a normal file in the media folder");
    }
    const [realFolder, realFile] = await Promise.all([realpath(mediaFolderPath), realpath(absolutePath)]);
    if (!isPathWithin(realFolder, realFile)) {
      throw new CwmMediaFileError("The media file must stay inside the media folder");
    }
    if (info.size === 0) throw new CwmMediaFileError("The media file is empty");

    const probed = await this.probe(absolutePath);
    if (probed === null) {
      throw new CwmMediaFileError("The media file is not a picture, a video, or an audio file");
    }
    if (expectedKind !== undefined && probed.kind !== expectedKind) {
      throw new CwmMediaFileError(`The media file is a ${probed.kind} file, not a ${expectedKind} file`);
    }
    const extension = mediaExtension(absolutePath);
    if (!MEDIA_EXTENSIONS[probed.kind].includes(extension)) {
      throw new CwmMediaFileError(
        `A ${probed.kind} file must have one of these types: ${MEDIA_EXTENSIONS[probed.kind].join(", ")}`,
      );
    }
    return probed.durationSeconds === undefined
      ? { kind: probed.kind, extension }
      : { kind: probed.kind, extension, durationSeconds: probed.durationSeconds };
  }
}

function requireMediaCard(workspace: CwmWorkspace, id: string): CwmObject {
  const card = typeof id === "string" ? workspace.objects[id] : undefined;
  if (card === undefined || card.kind !== "media" || card.media === undefined) {
    throw new CwmMediaNotFoundError("MEDIA_CARD_NOT_FOUND", `The whiteboard has no media card "${id}"`);
  }
  return card;
}

function checkScene(scene: SceneInput, index: number): SceneInput {
  const label = `scenes[${index}]`;
  if (typeof scene !== "object" || scene === null) throw new CwmInputError(`${label} must be an object`);
  const sees = typeof scene.sees === "string" ? scene.sees.trim() : "";
  const hears = typeof scene.hears === "string" ? scene.hears.trim() : "";
  if (!sees) throw new CwmInputError(`${label}.sees is required`);
  if (sees.length > MAX_SCENE_TEXT || hears.length > MAX_SCENE_TEXT) {
    throw new CwmInputError(`${label} text must be at most ${MAX_SCENE_TEXT} characters`);
  }
  const seconds = Number(scene.seconds);
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > MAX_SCENE_SECONDS) {
    throw new CwmInputError(`${label}.seconds must be a number from 1 to ${MAX_SCENE_SECONDS}`);
  }
  return { sees, hears, seconds };
}

async function isNormalFile(absolutePath: string): Promise<boolean> {
  try {
    const info = await lstat(absolutePath);
    return info.isFile() && !info.isSymbolicLink();
  } catch {
    return false;
  }
}

/** Count the media cards in a sidecar file without loading the whiteboard, which could write. */
async function countMediaCards(workspacePath: string): Promise<number> {
  try {
    const parsed = JSON.parse(await readFile(workspacePath, "utf8")) as {
      objects?: Record<string, { kind?: unknown }>;
    };
    return Object.values(parsed.objects ?? {}).filter((object) => object?.kind === "media").length;
  } catch {
    return 0;
  }
}
