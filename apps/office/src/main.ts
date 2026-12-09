/**
 * Office app (change office-editor): opens the file that the owner double-clicked in the office
 * editor. The office routes sign the editor config; this page only loads the editor with it.
 * Opened without a file (from its desktop icon), the app lists the files of the owner Desktop
 * that it opens, newest first, and opens the file that the owner chooses.
 */
import { resolveOpenTargetFromLocation, type OpenTarget } from "../../shared/fileOpen.js";
import {
  configUrl,
  EDITOR_API_SCRIPT,
  errorText,
  filesUrl,
  folderLabel,
  hashForTarget,
  modifiedLabel,
  targetFromListedFile,
  type ListedFile,
} from "./editorRequest.js";

declare global {
  interface Window {
    DocsAPI?: { DocEditor: new (id: string, config: Record<string, unknown>) => unknown };
  }
}

const message = document.getElementById("message") as HTMLElement;
const picker = document.getElementById("picker") as HTMLElement;

function show(text: string): void {
  message.textContent = text;
  message.style.display = "block";
}

function loadScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error("the office editor did not answer"));
    document.head.appendChild(script);
  });
}

async function filesContext(): Promise<{ joshuFilesDirName: string; arozPathPrefix: string } | null> {
  try {
    const res = await fetch("/joshu/api/files/context", { credentials: "same-origin" });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

async function openTarget(target: OpenTarget): Promise<void> {
  picker.style.display = "none";
  show("Opening the file...");
  document.title = target.filename;
  const res = await fetch(configUrl(target, navigator.userAgent), { credentials: "same-origin" });
  const body = (await res.json().catch(() => ({}))) as { config?: Record<string, unknown>; error?: string };
  if (!res.ok || !body.config) {
    show(errorText(res.status, body.error));
    return;
  }
  try {
    // A unique query, so that no browser or edge cache serves an old api.js or an old 404
    // (ONLYOFFICE sends api.js with no-store, so nothing is lost).
    await loadScript(`${EDITOR_API_SCRIPT}?t=${Date.now()}`);
  } catch (err) {
    show(`The file could not be opened: ${(err as Error).message}.`);
    return;
  }
  if (!window.DocsAPI) {
    show("The file could not be opened: the office editor did not load.");
    return;
  }
  message.style.display = "none";
  new window.DocsAPI.DocEditor("editor", body.config);
}

function fileRow(file: ListedFile): HTMLElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "file";
  const name = document.createElement("span");
  name.className = "name";
  name.textContent = file.name;
  const details = document.createElement("span");
  details.className = "details";
  details.textContent = `${folderLabel(file)}, changed ${modifiedLabel(file.modified)}`;
  button.append(name, details);
  button.addEventListener("click", () => {
    const target = targetFromListedFile(file);
    history.replaceState(null, "", hashForTarget(target));
    void openTarget(target);
  });
  return button;
}

async function showFileList(): Promise<void> {
  show("Looking for files on the Desktop...");
  let res: Response;
  try {
    res = await fetch(filesUrl(), { credentials: "same-origin" });
  } catch {
    show("The list of files could not be loaded. Open a file from the desktop instead.");
    return;
  }
  const body = (await res.json().catch(() => ({}))) as { files?: ListedFile[]; truncated?: boolean; error?: string };
  if (!res.ok || !Array.isArray(body.files)) {
    show(errorText(res.status, body.error));
    return;
  }
  if (body.files.length === 0) {
    show("No Word, Excel, PowerPoint, CSV, or Markdown files are on the Desktop.");
    return;
  }
  message.style.display = "none";
  const list = picker.querySelector(".files") as HTMLElement;
  list.replaceChildren(...body.files.map(fileRow));
  const note = picker.querySelector(".note") as HTMLElement;
  note.textContent = body.truncated
    ? "The list does not show every file. To open a file that is not in the list, double-click it on the desktop."
    : "";
  picker.style.display = "block";
}

async function main(): Promise<void> {
  let target: OpenTarget | null = null;
  try {
    target = resolveOpenTargetFromLocation(await filesContext());
  } catch {
    target = null;
  }
  if (!target) {
    await showFileList();
    return;
  }
  await openTarget(target);
}

void main();
