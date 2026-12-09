/**
 * Routes for the media cards and the storyboard of a whiteboard.
 *
 * Each route needs a desktop session that ArozOS confirms, or a direct call on localhost. The
 * older whiteboard routes only check that a cookie is present. These routes serve files of the
 * owner, also to a phone, so they use the strong check.
 */
import { CwmValidationError, type CwmObject, type CwmStoryboardStatus } from "@joshu/whiteboard-cwm";
import type { NextFunction, Request, Response, Router } from "express";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";

import { CwmBackendError, CwmInputError } from "./excalidraw/errors.js";
import { CwmMediaService, type CwmMediaDependencies, type SceneInput } from "./excalidraw/media.js";
import { describeUploadedMediaCard } from "./excalidraw/mediaDescribe.js";
import { MEDIA_EXTENSIONS, MEDIA_MAX_BYTES, mediaExtension, mediaKindOfExtension } from "./excalidraw/mediaTools.js";
import { resolveCwmBoardPaths } from "./excalidraw/paths.js";
import type { CwmBoardService } from "./excalidraw/service.js";
import { cwmBoardService } from "./excalidrawApi.js";
import { verifyArozosDesktopSession } from "./httpLocalhost.js";

export const WHITEBOARD_MEDIA_API_PATHS = [
  "/api/excalidraw/boards",
  "/api/excalidraw/media",
  "/api/excalidraw/storyboard",
  "/api/excalidraw/view",
] as const;

export interface WhiteboardMediaRouteDeps {
  /** The whiteboard service whose store the media service shares. Tests pass their own. */
  readonly boards?: () => CwmBoardService;
  readonly allowRequest?: (req: Request) => boolean | Promise<boolean>;
  readonly media?: CwmMediaDependencies;
  /**
   * Called after a file of the owner became a media card, and not awaited. It writes the
   * description of a picture or a video. The default asks a model to look at the thumbnail.
   */
  readonly describeUpload?: (input: { readonly path: string; readonly card: CwmObject }) => Promise<void>;
}

const KIND_WORDS = { picture: "A picture", audio: "An audio file", video: "A video" } as const;

/** A request that the box refuses with the reason that the owner reads in jWhiteboard. */
class UploadRefused extends CwmBackendError {
  constructor(status: 413 | 415, code: string, message: string) {
    super(status, code, message);
    this.name = "UploadRefused";
  }
}

/**
 * Write the body of a request to a file, and stop at the limit. The request is not destroyed
 * when the body is too large, because the owner must still get the answer with the reason. The
 * rest of the body is read and dropped.
 */
function receiveUpload(
  req: Request,
  targetPath: string,
  limit: number,
  tooLarge: () => Error,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const out = createWriteStream(targetPath, { flags: "wx", mode: 0o600 });
    let received = 0;
    let settled = false;
    const settle = (error?: Error): void => {
      if (settled) return;
      settled = true;
      if (error) {
        out.destroy();
        reject(error);
      } else {
        resolve();
      }
    };
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      received += chunk.length;
      if (received > limit) {
        settle(tooLarge());
        return;
      }
      if (!out.write(chunk)) {
        req.pause();
        out.once("drain", () => req.resume());
      }
    });
    req.on("end", () => {
      if (!settled) out.end(() => settle());
    });
    req.on("aborted", () => settle(new CwmInputError("The upload was cut off")));
    req.on("error", (error) => settle(error));
    out.on("error", (error) => settle(error));
  });
}

/**
 * The path of a new whiteboard with this name, in folder Planning, where jWhiteboard also puts
 * a new whiteboard. Characters that a file name cannot have become spaces.
 */
export function newBoardPath(name: string): string {
  const clean = name
    .replace(/\.excalidraw$/i, "")
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[. ]+|[. ]+$/g, "")
    .slice(0, 80)
    .trim();
  if (!clean) throw new CwmInputError("name must have a letter or a number");
  return `Planning/${clean}.excalidraw`;
}

function megabytes(bytes: number): number {
  return Math.round(bytes / (1024 * 1024));
}

function finiteQuery(value: unknown): number | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function body(req: Request): Record<string, unknown> {
  if (!isRecord(req.body)) throw new CwmInputError("JSON object body required");
  return req.body;
}

function text(value: unknown, name: string): string {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== "string" || !raw) throw new CwmInputError(`${name} is required`);
  return raw;
}

function optionalText(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new CwmInputError(`${name} must be a string`);
  return value;
}

function sendError(res: Response, error: unknown): void {
  if (res.headersSent) return;
  if (error instanceof CwmBackendError) {
    res.status(error.status).json({
      ok: false,
      error: error.message,
      code: error.code,
      ...(error.details === undefined ? {} : { details: error.details }),
    });
    return;
  }
  if (error instanceof CwmValidationError) {
    res.status(400).json({ ok: false, error: error.message, code: "INVALID_CWM_DATA", issues: error.issues });
    return;
  }
  console.warn("[whiteboard-media] request failed:", error);
  res.status(500).json({ ok: false, error: "Whiteboard media request failed", code: "MEDIA_INTERNAL" });
}

function route(handler: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response): void => {
    void handler(req, res).catch((error) => sendError(res, error));
  };
}

/** A file name that is safe in a Content-Disposition header. */
function downloadName(fileName: string): string {
  return fileName.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 120) || "file";
}

export function registerWhiteboardMediaRoutes(router: Router, deps: WhiteboardMediaRouteDeps = {}): void {
  const allowed = deps.allowRequest ?? verifyArozosDesktopSession;
  const boards = deps.boards ?? cwmBoardService;
  const services = new WeakMap<CwmBoardService, CwmMediaService>();
  const media = (): CwmMediaService => {
    const board = boards();
    let current = services.get(board);
    if (!current) {
      // The media service shares the store of the whiteboard service, and so its lock.
      current = new CwmMediaService(board.store, deps.media);
      services.set(board, current);
    }
    return current;
  };

  router.use([...WHITEBOARD_MEDIA_API_PATHS], (req: Request, res: Response, next: NextFunction) => {
    void Promise.resolve(allowed(req))
      .then((ok) => {
        if (ok) {
          next();
          return;
        }
        res.status(401).json({ ok: false, error: "desktop_session_required", code: "OWNER_SESSION_REQUIRED" });
      })
      .catch((error) => sendError(res, error));
  });

  router.get(
    "/api/excalidraw/boards",
    route(async (_req, res) => {
      res.json({ ok: true, boards: await media().listBoards() });
    }),
  );

  router.post(
    "/api/excalidraw/boards",
    route(async (req, res) => {
      const input = body(req);
      const boardPath = optionalText(input.path, "path") ?? newBoardPath(text(input.name, "name"));
      const loaded = await boards().createBoard({ path: boardPath });
      res.status(201).json({
        ok: true,
        path: loaded.paths.relativePath,
        mediaFolder: loaded.paths.mediaFolderRelativePath,
      });
    }),
  );

  // The whiteboard view reads the drawing and the items in one request. The route changes no file.
  router.get(
    "/api/excalidraw/view",
    route(async (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.json({ ok: true, ...(await media().readBoardForView(text(req.query.path, "query path"))) });
    }),
  );

  router.get(
    "/api/excalidraw/media",
    route(async (req, res) => {
      res.json({ ok: true, ...(await media().listMedia(text(req.query.path, "query path"))) });
    }),
  );

  router.post(
    "/api/excalidraw/media",
    route(async (req, res) => {
      const input = body(req);
      const mediaKind = optionalText(input.mediaKind, "mediaKind");
      const role = optionalText(input.role, "role");
      if (mediaKind !== undefined && !["picture", "video", "audio"].includes(mediaKind)) {
        throw new CwmInputError("mediaKind must be picture, video, or audio");
      }
      if (role !== undefined && role !== "reference") {
        throw new CwmInputError("role must be reference");
      }
      const sceneId = optionalText(input.sceneId, "sceneId");
      const result = await media().addMediaCard({
        path: text(input.path, "path"),
        file: text(input.file, "file"),
        description: text(input.description, "description"),
        // A media card through this route is one that the companion adds. A file of the owner
        // comes through the upload route.
        source: "companion",
        ...(mediaKind === undefined ? {} : { mediaKind: mediaKind as "picture" | "video" | "audio" }),
        ...(role === undefined ? {} : { role: "reference" as const }),
        ...(sceneId === undefined ? {} : { sceneId }),
      });
      res.status(result.created ? 201 : 200).json({
        ok: true,
        created: result.created,
        id: result.card.id,
        card: result.card,
        headSequence: result.workspace.headSequence,
      });
    }),
  );

  router.post(
    "/api/excalidraw/media/describe",
    route(async (req, res) => {
      const input = body(req);
      const card = await media().describeMediaCard({
        path: text(input.path, "path"),
        id: text(input.id, "id"),
        description: text(input.description, "description"),
      });
      res.json({ ok: true, id: card.id, card });
    }),
  );

  router.post(
    "/api/excalidraw/storyboard",
    route(async (req, res) => {
      const input = body(req);
      if (!Array.isArray(input.scenes)) throw new CwmInputError("scenes must be an array");
      const status = optionalText(input.status, "status");
      const result = await media().setStoryboard({
        path: text(input.path, "path"),
        scenes: input.scenes as readonly SceneInput[],
        ...(status === undefined ? {} : { status: status as CwmStoryboardStatus }),
      });
      res.json({ ok: true, ...result });
    }),
  );

  const sendMediaFile = (which: "file" | "thumbnail") =>
    route(async (req, res) => {
      const resolved = await media().resolveMediaCardFile(
        text(req.query.path, "query path"),
        text(req.query.id, "query id"),
        which,
      );
      const fileName = resolved.card.media?.file ?? "file";
      const headers: Record<string, string> = {
        // A media file of the owner is private, and a description can change it.
        "Cache-Control": "private, no-cache",
        "X-Content-Type-Options": "nosniff",
      };
      if (which === "file" && req.query.download === "1") {
        headers["Content-Disposition"] = `attachment; filename="${downloadName(fileName)}"`;
      }
      // sendFile answers byte range requests, which a phone needs to play a video.
      await new Promise<void>((resolve, reject) => {
        res.sendFile(resolved.absolutePath, { dotfiles: "allow", acceptRanges: true, headers }, (error) =>
          error ? reject(error) : resolve(),
        );
      });
    });

  // The body of this route is the file itself, so the JSON parser leaves it alone.
  router.post(
    "/api/excalidraw/media/upload",
    route(async (req, res) => {
      const boardPath = text(req.query.path, "query path");
      const originalName = path.basename(text(req.query.name, "query name")).slice(0, 200);
      const extension = mediaExtension(originalName);
      const kind = mediaKindOfExtension(extension);
      if (kind === null) {
        throw new UploadRefused(
          415,
          "MEDIA_TYPE_NOT_SUPPORTED",
          `A whiteboard takes pictures, videos, and audio files of these types: ${Object.values(MEDIA_EXTENSIONS).flat().join(", ")}.`,
        );
      }
      const limit = MEDIA_MAX_BYTES[kind];
      const tooLarge = (): UploadRefused =>
        new UploadRefused(
          413,
          "MEDIA_FILE_TOO_LARGE",
          `${KIND_WORDS[kind]} can be at most ${megabytes(limit)} MB.`,
        );
      const declared = Number(req.headers["content-length"]);
      if (Number.isFinite(declared) && declared > limit) throw tooLarge();

      const service = media();
      // The whiteboard must exist before the box takes a file for it.
      await service.store.getHead(boardPath);
      const paths = resolveCwmBoardPaths(service.store.filesRoot, boardPath);
      await mkdir(paths.mediaFolderPath, { recursive: true });
      const tempName = `.upload-${randomUUID()}.${extension}`;
      const tempPath = path.join(paths.mediaFolderPath, tempName);

      try {
        // An upload that is cut off, or that is too large, rejects here, and the file is removed.
        await receiveUpload(req, tempPath, limit, tooLarge);
        const x = finiteQuery(req.query.x);
        const y = finiteQuery(req.query.y);
        const result = await service.addMediaCard({
          path: boardPath,
          file: tempName,
          // The file name is the first description. A picture or a video gets a better one later.
          description: originalName,
          nameWords: originalName.slice(0, originalName.length - extension.length - 1),
          source: "owner",
          ...(x === undefined || y === undefined ? {} : { geometry: { x, y, width: 0, height: 0 } }),
        });
        res.status(201).json({
          ok: true,
          id: result.card.id,
          card: result.card,
          headSequence: result.workspace.headSequence,
        });
        if (result.card.media?.mediaKind !== "audio") {
          const describe =
            deps.describeUpload ??
            (async (input: { readonly path: string; readonly card: CwmObject }): Promise<void> => {
              await describeUploadedMediaCard(service, input);
            });
          // The owner does not wait for the description. A failure leaves the file name.
          void describe({ path: boardPath, card: result.card }).catch((error) =>
            console.warn("[whiteboard-media] description failed:", (error as Error).message),
          );
        }
      } catch (error) {
        await rm(tempPath, { force: true });
        throw error;
      }
    }),
  );

  router.get("/api/excalidraw/media/file", sendMediaFile("file"));
  router.get("/api/excalidraw/media/thumb", sendMediaFile("thumbnail"));
}
