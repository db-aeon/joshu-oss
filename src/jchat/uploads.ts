/**
 * Files that the owner adds to a jChat message (change jchat-full-chat, D6).
 *
 * The browser uploads each file first. The relay keeps it under `<joshu state>/jchat/uploads/<id>/`.
 * When the message is sent, each file is named in `api_text` with its path, as Hermes itself does for a
 * native image ("[Image attached at: <path>]"). A PDF also gets its text next to it (`pdftotext`), so the
 * companion reads it with one tool call, and an image is read with the vision tool.
 *
 * The relay sends no native attachment: with one, Hermes saves the whole model text (the Joshu context
 * and the file lines) as the owner's message, and jChat would show it (checked on a local box).
 *
 * The saved owner row of Hermes has only the words of the owner, so the manifest of each upload records
 * the owner row that it went with, and the relay puts the files back on that row when it reads the
 * transcript (change jchat-history-attachments, D1, D2).
 */
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const MAX_FILES_PER_MESSAGE = 10;
export const MAX_FILE_BYTES = 25 * 1024 * 1024;

const IMAGE_MIME = /^image\//;
/** The image types that the box checks from the bytes; only these show in the browser. */
const SNIFFED_IMAGE_MIME = /^image\/(png|jpeg|gif|webp)$/;

/** The text of a message with files and no words. Hermes saves it as the words of the owner. */
export const FILES_ONLY_TEXT = "(The owner sent files with no text.)";

/** An upload with a send time goes to the first owner row up to this many seconds later (Hermes can queue the row). */
const SENT_MATCH_SECONDS = 10 * 60;
/** An upload from before change jchat-history-attachments has only the upload time, so the match is tighter. */
const CREATED_MATCH_SECONDS = 2 * 60;
/** The owner row can have a time a little before the time of the upload. */
const MATCH_SLACK_SECONDS = 2;

export interface JChatUpload {
  id: string;
  name: string;
  mime: string;
  size: number;
  path: string;
  /** Text of a PDF, written next to it. */
  textPath?: string;
  /** The jChat session that the upload was sent with. */
  sessionId?: string;
  createdAt: string;
  /** When a message claimed the upload. With no `sentAt`, the send failed. */
  claimedAt?: string;
  /** When the last message with the upload went to Hermes (just before `prompt.submit`). */
  sentAt?: string;
  /** The Hermes owner row of the last message with the upload. */
  rowId?: number;
  /** The place of the upload among the files of that message, so the chips keep the order of the owner. */
  position?: number;
}

/** A file of an owner row, as the jChat window gets it. */
export interface JChatRowAttachment {
  id: string;
  name: string;
  mime: string;
  size: number;
  /** False when the file is no longer on the box. */
  available: boolean;
}

/** An owner row of `session.transcript`, as far as the match needs it. */
export interface TranscriptRowLike {
  role?: unknown;
  row_id?: unknown;
  timestamp?: unknown;
  text?: unknown;
  attachments?: JChatRowAttachment[];
}

/**
 * The owner row of each upload of one chat (design D2): the row in `rowId` when the rows have it, else
 * the first owner row from a little before the time of the upload to a limit after it. An upload of a
 * failed send goes to no row. Returns the upload id and the row id of each match that is new, so the
 * caller can write it into the manifest.
 */
export function matchUploadsToRows(
  uploads: JChatUpload[],
  rows: TranscriptRowLike[],
  /**
   * False when `rows` is a page that does not start at the first row of the chat (change jchat-fast-open,
   * D2). An upload without a row id is then matched by time only when the page has a row from before the
   * upload: otherwise the message of the upload can be in an older page, and the file would go to a later
   * message.
   */
  fromFirstRow = true,
): {
  byRow: Map<number, JChatUpload[]>;
  newBindings: Array<{ id: string; rowId: number }>;
} {
  const owner = rows
    .filter((row) => row.role === "user" && typeof row.row_id === "number")
    .map((row) => ({ rowId: row.row_id as number, at: typeof row.timestamp === "number" ? row.timestamp : null }));
  const known = new Set(owner.map((row) => row.rowId));
  const times = rows.map((row) => row.timestamp).filter((at): at is number => typeof at === "number");
  const pageStart = times.length > 0 ? Math.min(...times) : null;
  const byRow = new Map<number, JChatUpload[]>();
  const newBindings: Array<{ id: string; rowId: number }> = [];
  const put = (rowId: number, upload: JChatUpload) => byRow.set(rowId, [...(byRow.get(rowId) ?? []), upload]);
  const ordered = [...uploads].sort((a, b) => Date.parse(a.sentAt ?? a.createdAt) - Date.parse(b.sentAt ?? b.createdAt));
  for (const upload of ordered) {
    if (typeof upload.rowId === "number") {
      if (known.has(upload.rowId)) put(upload.rowId, upload);
      continue; // a row that a rewind removed: the file went with it
    }
    if (upload.claimedAt && !upload.sentAt) continue; // the send failed
    const at = Date.parse(upload.sentAt ?? upload.createdAt) / 1000;
    if (!Number.isFinite(at)) continue;
    if (!fromFirstRow && (pageStart === null || pageStart > at - MATCH_SLACK_SECONDS)) continue;
    const limit = at + (upload.sentAt ? SENT_MATCH_SECONDS : CREATED_MATCH_SECONDS);
    const row = owner.find((r) => r.at !== null && r.at >= at - MATCH_SLACK_SECONDS && r.at <= limit);
    if (!row) continue;
    put(row.rowId, upload);
    newBindings.push({ id: upload.id, rowId: row.rowId });
  }
  const place = (upload: JChatUpload) => upload.position ?? Number.MAX_SAFE_INTEGER;
  for (const files of byRow.values()) files.sort((a, b) => place(a) - place(b) || Date.parse(a.createdAt) - Date.parse(b.createdAt));
  return { byRow, newBindings };
}

/**
 * The HTTP headers for the file of an upload (design D3). A checked image and a PDF show in the browser;
 * each other file downloads, so an uploaded HTML or SVG file cannot run a script on the desktop origin.
 */
export function uploadFileHeaders(upload: Pick<JChatUpload, "name" | "mime">): Record<string, string> {
  const inline = SNIFFED_IMAGE_MIME.test(upload.mime) || upload.mime === "application/pdf";
  const ascii = upload.name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return {
    "Content-Type": inline ? upload.mime : "application/octet-stream",
    "Content-Disposition": `${inline ? "inline" : "attachment"}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(upload.name)}`,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "sandbox",
    "Cache-Control": "private, max-age=3600",
  };
}

export class UploadLimitError extends Error {}

/** The image type that the bytes really are, or null. */
export function sniffImageMime(bytes: Buffer): string | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && (bytes.subarray(0, 6).toString("latin1") === "GIF87a" || bytes.subarray(0, 6).toString("latin1") === "GIF89a")) return "image/gif";
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return null;
}

export function safeFileName(name: string): string {
  const base = path.basename(String(name || "file")).replace(/[^\w.\- ()]+/g, "_").replace(/^\.+/, "").trim();
  return (base || "file").slice(0, 120);
}

function runPdfToText(pdf: string, out: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile("pdftotext", ["-layout", pdf, out], { timeout: 30_000 }, (err) => resolve(!err && fs.existsSync(out)));
  });
}

export class JChatUploadStore {
  readonly root: string;

  constructor(stateDir: string) {
    this.root = path.join(stateDir, "jchat", "uploads");
  }

  private manifestPath(id: string): string {
    return path.join(this.root, id, "upload.json");
  }

  private writeManifest(upload: JChatUpload): void {
    fs.writeFileSync(this.manifestPath(upload.id), `${JSON.stringify(upload, null, 2)}\n`, { mode: 0o600 });
  }

  /** Save one uploaded file. Refuses a file over the size limit. */
  async save(input: { name: string; mime?: string; bytes: Buffer }, now = new Date()): Promise<JChatUpload> {
    if (input.bytes.length === 0) throw new UploadLimitError("The file is empty.");
    if (input.bytes.length > MAX_FILE_BYTES) {
      throw new UploadLimitError("Each file can be up to 25 MB.");
    }
    const id = crypto.randomUUID();
    const dir = path.join(this.root, id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const name = safeFileName(input.name);
    const file = path.join(dir, name);
    fs.writeFileSync(file, input.bytes, { mode: 0o600 });
    const sniffed = sniffImageMime(input.bytes);
    const mime = sniffed ?? (String(input.mime || "").trim().toLowerCase() || "application/octet-stream");
    const upload: JChatUpload = { id, name, mime, size: input.bytes.length, path: file, createdAt: now.toISOString() };
    if (mime === "application/pdf" || name.toLowerCase().endsWith(".pdf")) {
      const textPath = `${file}.txt`;
      if (await runPdfToText(file, textPath)) upload.textPath = textPath;
    }
    this.writeManifest(upload);
    return upload;
  }

  get(id: string): JChatUpload | null {
    if (!/^[0-9a-f-]{36}$/.test(id)) return null;
    try {
      return JSON.parse(fs.readFileSync(this.manifestPath(id), "utf8")) as JChatUpload;
    } catch {
      return null;
    }
  }

  /** The upload and the path of its file, when the file is still in the folder of the upload. */
  fileOf(id: string): { upload: JChatUpload; file: string } | null {
    const upload = this.get(id);
    if (!upload) return null;
    const file = path.join(this.root, id, path.basename(upload.path));
    if (path.resolve(upload.path) !== file) return null;
    try {
      return fs.statSync(file).isFile() ? { upload, file } : null;
    } catch {
      return null;
    }
  }

  /** The uploads that a message of one chat claimed. */
  forSession(sessionId: string): JChatUpload[] {
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(this.root);
    } catch {
      return [];
    }
    return entries.map((id) => this.get(id)).filter((upload): upload is JChatUpload => upload?.sessionId === sessionId);
  }

  /** After `prompt.submit` went through: the send time and, when Hermes gave it, the owner row. */
  markSent(uploads: JChatUpload[], sentAt: Date, rowId: number | null): void {
    for (const [position, upload] of uploads.entries()) {
      upload.sentAt = sentAt.toISOString();
      upload.position = position;
      if (rowId !== null) upload.rowId = rowId;
      else delete upload.rowId;
      this.writeManifest(upload);
    }
  }

  /**
   * Put the files of one chat on its owner rows of `session.transcript` (change jchat-history-attachments,
   * D1, D2, D5). `fromFirstRow` is false for a page that does not start at the first row of the chat.
   */
  attachToRows<T extends TranscriptRowLike>(sessionId: string, rows: T[], fromFirstRow = true): T[] {
    const uploads = this.forSession(sessionId);
    if (uploads.length === 0) return rows;
    const { byRow, newBindings } = matchUploadsToRows(uploads, rows, fromFirstRow);
    for (const { id, rowId } of newBindings) {
      const upload = this.get(id);
      if (!upload || typeof upload.rowId === "number") continue;
      upload.rowId = rowId;
      this.writeManifest(upload);
    }
    return rows.map((row) => {
      const files = row.role === "user" && typeof row.row_id === "number" ? byRow.get(row.row_id) : undefined;
      if (!files?.length) return row;
      const attachments = files.map((upload) => ({
        id: upload.id,
        name: upload.name,
        mime: upload.mime,
        size: upload.size,
        available: this.fileOf(upload.id) !== null,
      }));
      return { ...row, ...(row.text === FILES_ONLY_TEXT ? { text: "" } : {}), attachments };
    });
  }

  /** Prepare the uploads of one message: claim them for the session, and write the lines that name them. */
  prepareForMessage(ids: string[], sessionId: string, now = new Date()): { modelLines: string[]; uploads: JChatUpload[] } {
    const unique = [...new Set(ids)];
    if (unique.length > MAX_FILES_PER_MESSAGE) {
      throw new UploadLimitError("One message can have up to 10 files.");
    }
    const uploads = unique.map((id) => {
      const upload = this.get(id);
      if (!upload) throw new UploadLimitError("A file of this message is gone. Add it again.");
      if (upload.sessionId && upload.sessionId !== sessionId) {
        throw new UploadLimitError("A file of this message belongs to another chat.");
      }
      upload.sessionId = sessionId;
      upload.claimedAt = now.toISOString();
      this.writeManifest(upload);
      return upload;
    });
    const modelLines: string[] = [];
    if (uploads.length > 0) {
      modelLines.push(
        `The owner attached ${uploads.length === 1 ? "1 file" : `${uploads.length} files`} to this message. ` +
          "Read the files before you answer.",
      );
      for (const file of uploads) {
        const how = IMAGE_MIME.test(file.mime)
          ? "; it is an image, so look at it with your vision tool"
          : file.textPath
            ? `; its text is in ${file.textPath}`
            : "";
        modelLines.push(`- ${file.name} (${file.mime}, ${file.size} bytes): ${file.path}${how}`);
      }
    }
    return { modelLines, uploads };
  }

  /** Delete the uploads of a deleted chat. */
  removeSession(sessionId: string): number {
    let removed = 0;
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(this.root);
    } catch {
      return 0;
    }
    for (const id of entries) {
      const upload = this.get(id);
      if (upload?.sessionId === sessionId) {
        fs.rmSync(path.join(this.root, id), { recursive: true, force: true });
        removed += 1;
      }
    }
    return removed;
  }
}
