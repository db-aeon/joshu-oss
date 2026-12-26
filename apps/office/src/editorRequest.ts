/**
 * The requests of the Office app to the office routes, and the words for their answers (changes
 * office-editor and office-new-files). Kept apart from main.ts and startPage.ts so that a unit test
 * can check them without a browser.
 */
import type { OpenTarget } from "../../shared/fileOpen.js";

/** File types that the Office app opens. The office routes check the same list. */
export const OFFICE_APP_EXTENSIONS = ["docx", "xlsx", "pptx", "csv", "md"] as const;

/** A phone gets the mobile editor, which ONLYOFFICE Community opens for viewing only. */
export function isPhone(userAgent: string): boolean {
  return /android|iphone|ipad|ipod|mobile/i.test(userAgent);
}

/** `outdated` is the document key that the office editor refused, so that the box gives a new one. */
export function configUrl(target: OpenTarget, userAgent: string, outdated: string | null = null, apiBase = "/joshu/api/office"): string {
  const params = new URLSearchParams({
    root: target.root,
    path: target.relativePath,
    type: isPhone(userAgent) ? "mobile" : "desktop",
    ...(outdated ? { outdated } : {}),
  });
  return `${apiBase}/config?${params.toString()}`;
}

/** The kinds of a new file. The office routes check the same list (src/office/newFiles.ts). */
export const NEW_FILES = [
  { kind: "document", label: "Document" },
  { kind: "spreadsheet", label: "Spreadsheet" },
  { kind: "presentation", label: "Presentation" },
] as const;
export type NewFileKind = (typeof NEW_FILES)[number]["kind"];
/** The icon of a file. */
export type FileLook = NewFileKind;

/** The kinds above the file list; "" for all files (src/office/fileList.ts). */
export const FILE_KINDS = [
  { kind: "", label: "All", one: "file" },
  { kind: "documents", label: "Documents", one: "document" },
  { kind: "spreadsheets", label: "Spreadsheets", one: "spreadsheet" },
  { kind: "presentations", label: "Presentations", one: "presentation" },
] as const;
export type FileKind = (typeof FILE_KINDS)[number]["kind"];

/** The kind of a file by its type: the icon, and what **Create New** makes from this file. */
export function fileLook(filename: string): FileLook {
  const ext = filename.split(".").pop()!.toLowerCase();
  if (ext === "xlsx" || ext === "csv") return "spreadsheet";
  return ext === "pptx" ? "presentation" : "document";
}

/** The file list of the office routes: the files with this text in their name, newest first. */
export function filesUrl({ search, kind, offset }: { search: string; kind: FileKind; offset: number }, apiBase = "/joshu/api/office"): string {
  const params = new URLSearchParams({ ...(search ? { q: search } : {}), ...(kind ? { kind } : {}), ...(offset ? { offset: String(offset) } : {}) });
  return `${apiBase}/files${params.size ? `?${params.toString()}` : ""}`;
}

async function post(route: string, body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`/joshu/api/office/${route}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

/** The target of a path that the office routes answered. */
export function targetOf(root: OpenTarget["root"], path: string): OpenTarget {
  return { root, relativePath: path, filename: path.split("/").pop()! };
}

/** The box makes a new file on the Desktop. Gives its target, or why it did not work. */
export async function makeNewFile(kind: NewFileKind): Promise<{ target: OpenTarget; error?: undefined } | { target?: undefined; error: string }> {
  const answer = await post("new", { kind }).catch(() => null);
  if (answer?.status === 200) return { target: targetOf("desktop", String(answer.body.path)) };
  if (answer?.body.error === "office_editor_off") return { error: "The office editor is off on this box, so no file was made." };
  if (answer?.body.error === "desktop_session_required") return { error: "Sign in to the desktop again, then start the file." };
  return { error: "The file could not be made. Try again." };
}

/** Gives the open file a new name. `title` is false when the office editor still shows the old name. */
export async function renameFile(target: OpenTarget, key: string, name: string): Promise<{ target: OpenTarget; title: boolean } | { target?: undefined; error: string }> {
  const answer = await post("rename", { root: target.root, path: target.relativePath, key, name }).catch(() => null);
  if (answer?.status === 200) return { target: targetOf(target.root, String(answer.body.path)), title: answer.body.title === true };
  const error = answer?.body.error;
  if (error === "invalid_name") return { error: "A file needs a name with at least one letter or number. The file keeps its name." };
  if (error === "not_found") return { error: "The file is not in its folder any more, so it did not get a new name." };
  if (error === "desktop_session_required") return { error: "Sign in to the desktop again, then rename the file." };
  return { error: "The file could not be renamed. It keeps its name. Try again." };
}

/** One file of the file list, as `GET /api/office/files` sends it (src/office/fileList.ts). */
export interface ListedFile {
  root: "files" | "desktop";
  path: string;
  name: string;
  folder: string;
  size: number;
  modified: string;
}

/** The open target of a file that the owner chose in the file list. */
export function targetFromListedFile(file: ListedFile): OpenTarget {
  return { root: file.root, relativePath: file.path, filename: file.name };
}

/**
 * The location hash that names a chosen file, so that a reload of the Office app opens the
 * same file. resolveOpenTargetFromLocation reads it back and decodes the path once more, so the
 * path is encoded here once more too (a name with "%" would break otherwise).
 */
export function hashForTarget(target: OpenTarget): string {
  return `#${new URLSearchParams({ root: target.root, path: encodeURIComponent(target.relativePath) }).toString()}`;
}

/** The folder of a listed file in words: "Desktop" or "Desktop / Projects / acme". */
export function folderLabel(file: ListedFile): string {
  return ["Desktop", ...file.folder.split("/").filter(Boolean)].join(" / ");
}

/** The change time in words: "Today, 9:14 AM", "Yesterday, 4:02 PM", or "Nov 30, 2026". */
export function modifiedLabel(iso: string, now = new Date(), locale?: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const day = [now, yesterday].findIndex((d) => d.toDateString() === date.toDateString());
  if (day < 0) return date.toLocaleDateString(locale, { dateStyle: "medium" });
  return `${day === 0 ? "Today" : "Yesterday"}, ${date.toLocaleTimeString(locale, { timeStyle: "short" })}`;
}

/** Why the file list is empty. */
export function emptyText(search: string, kind: FileKind): string {
  const { one } = FILE_KINDS.find((k) => k.kind === kind)!;
  if (search) return `No ${one} on your Desktop has "${search}" in its name.`;
  return kind ? `No ${one} is on your Desktop yet.` : "No Word, Excel, PowerPoint, CSV, or Markdown file is on your Desktop yet.";
}

/** The script of the editor, served by the office editor through Caddy. */
export const EDITOR_API_SCRIPT = "/onlyoffice/web-apps/apps/api/documents/api.js";

/** Plain words for the errors of the office routes. */
export function errorText(status: number, error: string | undefined): string {
  if (error === "desktop_session_required") return "Sign in to the desktop again, then open the file.";
  if (error === "unsupported_file_type") return "The Office app opens Word, Excel, PowerPoint, CSV, and Markdown files only.";
  if (error === "not_found") return "The file is not there any more.";
  if (error === "office_editor_off") return "The office editor is off on this box.";
  return `The file could not be opened (error ${status}${error ? `: ${error}` : ""}).`;
}
