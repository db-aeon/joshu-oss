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
 */
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const MAX_FILES_PER_MESSAGE = 10;
export const MAX_FILE_BYTES = 25 * 1024 * 1024;

const IMAGE_MIME = /^image\//;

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

  /** Prepare the uploads of one message: claim them for the session, and write the lines that name them. */
  prepareForMessage(ids: string[], sessionId: string): { modelLines: string[]; uploads: JChatUpload[] } {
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
      if (!upload.sessionId) {
        upload.sessionId = sessionId;
        this.writeManifest(upload);
      }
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
