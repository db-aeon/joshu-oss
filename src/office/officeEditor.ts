/**
 * Office routes (change office-editor, glossary: Office routes): the editor config that the
 * Office app opens, the signed file link that the office editor downloads the file from, and
 * the save callback that writes the edited file back to the owner Desktop.
 *
 * The office editor is ONLYOFFICE Docs Community on the same box. It downloads the file and
 * posts the save callback on loopback, so both links point at 127.0.0.1. Every token is HS256
 * with the office editor secret (JOSHU_OFFICE_JWT_SECRET), which the start script makes.
 */

import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { jwtVerify, SignJWT } from "jose";

/** File types of the Office app and the ONLYOFFICE document type of each. */
export const OFFICE_FILE_TYPES = {
  docx: "word",
  xlsx: "cell",
  pptx: "slide",
  csv: "cell",
  md: "word",
} as const;
export type OfficeFileType = keyof typeof OFFICE_FILE_TYPES;

/** Loopback addresses of the office editor (scripts/lib/office-editor.sh). */
export const OFFICE_EDITOR_LOCAL = "http://127.0.0.1:8793";
/** The public path that Caddy gives the office editor. */
export const OFFICE_EDITOR_PUBLIC_PREFIX = "/onlyoffice";

/** A file link is valid for 1 hour (spec: "The office editor gets a file only with a signed file link"). */
export const FILE_LINK_SECONDS = 60 * 60;
/** The owner can keep a file open for a long time, so the callback link lives longer. */
export const CALLBACK_LINK_SECONDS = 7 * 24 * 60 * 60;

export type OfficeRoot = "files" | "desktop";
export interface OfficeTarget {
  root: OfficeRoot;
  /** Path under the root, with forward slashes. */
  path: string;
}

export function officeFileType(filePath: string): OfficeFileType | null {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  return ext in OFFICE_FILE_TYPES ? (ext as OfficeFileType) : null;
}

export function officeSecret(env: NodeJS.ProcessEnv = process.env): Uint8Array | null {
  const raw = (env.JOSHU_OFFICE_JWT_SECRET ?? "").trim();
  return raw ? new TextEncoder().encode(raw) : null;
}

/**
 * The document key: ONLYOFFICE keeps one editing session for one key. The key changes when the
 * size or the change time of the file changes, so the next open shows a file that the companion
 * wrote in between.
 */
export function documentKey(target: OfficeTarget, stat: { size: number; mtimeMs: number }): string {
  return createHash("sha256")
    .update(`${target.root}\n${target.path}\n${stat.size}\n${Math.floor(stat.mtimeMs)}`)
    .digest("hex")
    .slice(0, 40);
}

type LinkKind = "file" | "callback";

export async function signLink(secret: Uint8Array, kind: LinkKind, target: OfficeTarget, now = Date.now()): Promise<string> {
  const seconds = kind === "file" ? FILE_LINK_SECONDS : CALLBACK_LINK_SECONDS;
  const iat = Math.floor(now / 1000);
  return new SignJWT({ k: kind, r: target.root, p: target.path })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt(iat)
    .setExpirationTime(iat + seconds)
    .sign(secret);
}

/** The target of a link token, or null when the token is not signed by the secret, is old, or is of another kind. */
export async function verifyLink(secret: Uint8Array, kind: LinkKind, token: string, now = Date.now()): Promise<OfficeTarget | null> {
  try {
    const { payload } = await jwtVerify(token, secret, { algorithms: ["HS256"], currentDate: new Date(now) });
    if (payload.k !== kind || (payload.r !== "files" && payload.r !== "desktop") || typeof payload.p !== "string") return null;
    return { root: payload.r, path: payload.p };
  } catch {
    return null;
  }
}

export interface EditorConfigInput {
  target: OfficeTarget;
  stat: { size: number; mtimeMs: number };
  ownerName: string;
  /** Base URL of the Joshu API on loopback, for example http://127.0.0.1:8788/joshu. */
  localApiBase: string;
  /** "mobile" makes ONLYOFFICE Community open the file for viewing only. */
  type: "desktop" | "mobile";
  now?: number;
}

/** The editor config of ONLYOFFICE, with its token. The token signs every field, so the browser cannot change one. */
export async function buildEditorConfig(secret: Uint8Array, input: EditorConfigInput): Promise<Record<string, unknown>> {
  const fileType = officeFileType(input.target.path);
  if (!fileType) throw new Error("unsupported_file_type");
  const [fileToken, callbackToken] = await Promise.all([
    signLink(secret, "file", input.target, input.now),
    signLink(secret, "callback", input.target, input.now),
  ]);
  const config: Record<string, unknown> = {
    type: input.type,
    documentType: OFFICE_FILE_TYPES[fileType],
    document: {
      fileType,
      key: documentKey(input.target, input.stat),
      title: path.posix.basename(input.target.path),
      url: `${input.localApiBase}/api/office/file?t=${fileToken}`,
      permissions: { edit: true, download: true, print: true, comment: true, review: true },
    },
    editorConfig: {
      mode: "edit",
      lang: "en",
      callbackUrl: `${input.localApiBase}/api/office/callback?t=${callbackToken}`,
      user: { id: "owner", name: input.ownerName },
      customization: { forcesave: true, compactHeader: true },
    },
  };
  config.token = await new SignJWT(config).setProtectedHeader({ alg: "HS256" }).sign(secret);
  return config;
}

/**
 * The body of a save callback, checked: the office editor signs it with the office editor
 * secret, in the Authorization header (payload under `payload`) or in the field `token`.
 */
export async function verifyCallbackBody(
  secret: Uint8Array,
  body: Record<string, unknown>,
  authorization: string | undefined,
): Promise<Record<string, unknown> | null> {
  const header = /^Bearer\s+(.+)$/i.exec(authorization ?? "")?.[1];
  const token = typeof body.token === "string" ? body.token : header;
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, secret, { algorithms: ["HS256"] });
    const inner = (payload as { payload?: unknown }).payload;
    return inner && typeof inner === "object" ? (inner as Record<string, unknown>) : (payload as Record<string, unknown>);
  } catch {
    return null;
  }
}

/**
 * The office editor builds the link of the edited file from the public address of the box
 * (`https://<host>/onlyoffice/cache/...`). The box downloads it on loopback instead. A link that
 * is neither under /onlyoffice/ nor on loopback is refused.
 */
export function localEditorUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.hostname === "127.0.0.1" || url.hostname === "localhost") return url.toString();
  const prefix = `${OFFICE_EDITOR_PUBLIC_PREFIX}/`;
  if (!url.pathname.startsWith(prefix)) return null;
  return `${OFFICE_EDITOR_LOCAL}${url.pathname.slice(OFFICE_EDITOR_PUBLIC_PREFIX.length)}${url.search}`;
}

export interface SaveDeps {
  fetch: typeof fetch;
  secret: Uint8Array;
}

/** Status 2: the owner closed the file and the office editor built it. Status 6: the owner saved while editing. */
export const SAVE_STATUSES = new Set([2, 6]);

/**
 * Converts a file with the Conversion API of the office editor and returns the link of the
 * result. Used for the save of a .csv or .md file, which the office editor may hand back as
 * .xlsx or .docx, and by the office convert command.
 */
export async function convertWithEditor(
  deps: SaveDeps,
  input: { url: string; fileType: string; outputType: string; title: string },
): Promise<string> {
  const body: Record<string, unknown> = {
    async: false,
    filetype: input.fileType,
    outputtype: input.outputType,
    key: randomBytes(12).toString("hex"),
    url: input.url,
    title: input.title,
  };
  const token = await new SignJWT({ payload: body }).setProtectedHeader({ alg: "HS256" }).sign(deps.secret);
  const response = await deps.fetch(`${OFFICE_EDITOR_LOCAL}/converter`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  const result = (await response.json().catch(() => ({}))) as { endConvert?: boolean; fileUrl?: string; error?: number };
  if (!response.ok || result.error || !result.endConvert || !result.fileUrl) {
    throw new Error(`conversion failed (HTTP ${response.status}, error ${result.error ?? "none"})`);
  }
  const local = localEditorUrl(result.fileUrl);
  if (!local) throw new Error("conversion result is not on the office editor");
  return local;
}

async function download(deps: SaveDeps, url: string): Promise<Buffer> {
  const response = await deps.fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`download failed (HTTP ${response.status})`);
  return Buffer.from(await response.arrayBuffer());
}

/** Writes the bytes to a temporary file in the same folder and renames it over the file, so no reader sees a part. */
export function replaceFile(absPath: string, bytes: Buffer): void {
  const tmp = path.join(path.dirname(absPath), `.${path.basename(absPath)}.office-${randomBytes(4).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(tmp, bytes);
    fs.renameSync(tmp, absPath);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * Handles one checked save callback for the file at absPath. Returns true when the file was
 * saved or when the status asks for no save; throws when the save failed, so that the office
 * editor keeps the edits and tries again.
 */
export async function handleSaveCallback(deps: SaveDeps, absPath: string, callback: Record<string, unknown>): Promise<boolean> {
  const status = Number(callback.status);
  if (!SAVE_STATUSES.has(status)) return false;
  const rawUrl = typeof callback.url === "string" ? callback.url : "";
  const editedUrl = localEditorUrl(rawUrl);
  if (!editedUrl) throw new Error("the edited file link is not on the office editor");
  const wanted = officeFileType(absPath);
  if (!wanted) throw new Error("unsupported_file_type");
  const got = typeof callback.filetype === "string" ? callback.filetype.toLowerCase() : wanted;
  const sourceUrl =
    got === wanted
      ? editedUrl
      : await convertWithEditor(deps, { url: editedUrl, fileType: got, outputType: wanted, title: path.basename(absPath) });
  replaceFile(absPath, await download(deps, sourceUrl));
  return true;
}

export type OfficeEditorState = "up" | "down" | "off";

/**
 * State of the office editor for box health. `off` when the box is not in single-container
 * mode or JOSHU_OFFICE_EDITOR=0. The component is informational: it never changes `healthy`.
 */
export async function officeEditorHealth(
  read: (name: string) => string,
  probe: () => Promise<boolean>,
): Promise<{ state: OfficeEditorState }> {
  if (!read("JOSHU_DATA_ROOT") || read("JOSHU_OFFICE_EDITOR") === "0") return { state: "off" };
  return { state: (await probe()) ? "up" : "down" };
}
