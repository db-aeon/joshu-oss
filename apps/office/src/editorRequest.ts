/**
 * The request of the Office app for an editor config (change office-editor). Kept apart from
 * main.ts so that a unit test can check it without a browser.
 */
import type { OpenTarget } from "../../shared/fileOpen.js";

/** File types that the Office app opens. The office routes check the same list. */
export const OFFICE_APP_EXTENSIONS = ["docx", "xlsx", "pptx", "csv", "md"] as const;

/** A phone gets the mobile editor, which ONLYOFFICE Community opens for viewing only. */
export function isPhone(userAgent: string): boolean {
  return /android|iphone|ipad|ipod|mobile/i.test(userAgent);
}

export function configUrl(target: OpenTarget, userAgent: string, apiBase = "/joshu/api/office"): string {
  const params = new URLSearchParams({
    root: target.root,
    path: target.relativePath,
    type: isPhone(userAgent) ? "mobile" : "desktop",
  });
  return `${apiBase}/config?${params.toString()}`;
}

/** The file list of the office routes, for the Office app opened without a file. */
export function filesUrl(apiBase = "/joshu/api/office"): string {
  return `${apiBase}/files`;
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

/** The change time in the words of the browser locale, for example "Nov 30, 2026, 9:14 AM". */
export function modifiedLabel(iso: string, locale?: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" });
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
