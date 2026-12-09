import path from "node:path";
import { CwmInputError } from "./errors.js";

export interface CwmBoardPaths {
  readonly filesRoot: string;
  readonly relativePath: string;
  readonly boardPath: string;
  readonly workspacePath: string;
  readonly eventsPath: string;
  /** The media folder of the whiteboard: `<name>.media` next to `<name>.excalidraw`. */
  readonly mediaFolderPath: string;
  /** The media folder, relative to the files root, with `/` as the separator. */
  readonly mediaFolderRelativePath: string;
  /** The hidden folder in the media folder that holds the thumbnails. */
  readonly thumbnailsFolderPath: string;
}

export const CWM_BOARD_SUFFIX = ".excalidraw";
export const CWM_MEDIA_FOLDER_SUFFIX = ".media";
export const CWM_THUMBNAILS_FOLDER = ".thumbs";

function isInsideRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

/** Resolve only relative .excalidraw boards and derive their exact sibling sidecars. */
export function resolveCwmBoardPaths(filesRoot: string, requestedPath: string): CwmBoardPaths {
  if (typeof requestedPath !== "string" || requestedPath.length === 0) {
    throw new CwmInputError("path is required");
  }
  if (requestedPath !== requestedPath.trim() || requestedPath.includes("\0")) {
    throw new CwmInputError("path must be a clean relative .excalidraw path");
  }

  // Treat backslashes as separators before validation so Windows-style traversal cannot
  // become a harmless-looking filename on Unix and later change meaning elsewhere.
  const portablePath = requestedPath.replace(/\\/g, "/");
  if (
    portablePath.startsWith("/") ||
    /^[A-Za-z]:\//.test(portablePath) ||
    portablePath.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new CwmInputError("path must stay within joshu's files");
  }
  if (!portablePath.endsWith(CWM_BOARD_SUFFIX)) {
    throw new CwmInputError("path must reference a .excalidraw board");
  }

  const root = path.resolve(filesRoot);
  const boardPath = path.resolve(root, ...portablePath.split("/"));
  if (!isInsideRoot(root, boardPath) || boardPath === root) {
    throw new CwmInputError("path must stay within joshu's files");
  }

  const mediaFolderPath = `${boardPath.slice(0, -CWM_BOARD_SUFFIX.length)}${CWM_MEDIA_FOLDER_SUFFIX}`;
  return {
    filesRoot: root,
    relativePath: portablePath,
    boardPath,
    workspacePath: `${boardPath}.cwm.json`,
    eventsPath: `${boardPath}.cwm.events.jsonl`,
    mediaFolderPath,
    mediaFolderRelativePath: `${portablePath.slice(0, -CWM_BOARD_SUFFIX.length)}${CWM_MEDIA_FOLDER_SUFFIX}`,
    thumbnailsFolderPath: path.join(mediaFolderPath, CWM_THUMBNAILS_FOLDER),
  };
}

/**
 * Resolve a path inside the media folder of a whiteboard. The path is relative to the media
 * folder. A path that steps out of the media folder, or into the thumbnails folder, is refused,
 * so a media card can only name a file that was put into its own media folder.
 */
export function resolveCwmMediaFilePath(paths: CwmBoardPaths, file: string): string {
  if (typeof file !== "string" || file.length === 0) {
    throw new CwmInputError("file is required");
  }
  if (file !== file.trim() || file.includes("\0") || file.includes("\\")) {
    throw new CwmInputError("file must be a clean relative path inside the media folder");
  }
  const parts = file.split("/");
  if (
    file.startsWith("/") ||
    parts.some((part) => part === "" || part === "." || part === "..") ||
    parts[0] === CWM_THUMBNAILS_FOLDER
  ) {
    throw new CwmInputError("file must be a clean relative path inside the media folder");
  }
  const absolutePath = path.resolve(paths.mediaFolderPath, ...parts);
  if (!isInsideRoot(paths.mediaFolderPath, absolutePath) || absolutePath === paths.mediaFolderPath) {
    throw new CwmInputError("file must stay inside the media folder");
  }
  return absolutePath;
}

export interface CwmHandoffPath {
  readonly relativePath: string;
  readonly absolutePath: string;
}

/** Consolidation artifacts have one fixed directory and accept only a plain Markdown basename. */
export function resolveCwmHandoffPath(filesRoot: string, fileName: string): CwmHandoffPath {
  if (
    !fileName ||
    fileName !== fileName.trim() ||
    fileName.includes("\0") ||
    fileName.includes("/") ||
    fileName.includes("\\") ||
    fileName === "." ||
    fileName === ".." ||
    !fileName.toLowerCase().endsWith(".md")
  ) {
    throw new CwmInputError("fileName must be a plain .md filename");
  }

  const root = path.resolve(filesRoot);
  const relativePath = path.posix.join("Planning", "cwm-sessions", fileName);
  const absolutePath = path.resolve(root, "Planning", "cwm-sessions", fileName);
  if (!isInsideRoot(root, absolutePath)) {
    throw new CwmInputError("handoff path must stay within Planning/cwm-sessions");
  }
  return { relativePath, absolutePath };
}

export function defaultCwmHandoffFileName(occurredAt: string, eventId: string): string {
  const timestamp = occurredAt.replace(/[:.]/g, "-");
  const safeId = eventId.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 48);
  return `cwm-session-${timestamp}-${safeId}.md`;
}
