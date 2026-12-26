/**
 * Office app (change office-editor): opens the file that the owner double-clicked in the office
 * editor. The office routes sign the editor config; this page only loads the editor with it.
 * Opened without a file (from its desktop icon), the app shows the Office start page (startPage.ts).
 * In the menu File of an open file, the owner makes another new file or gives the file a new name
 * (change office-new-files).
 *
 * Next to a Word, Excel, or PowerPoint file, the app shows the Office panel with the companion
 * (change office-companion-edits). It also tells the owner when something else changed the file.
 */
import "@joshu/design-system/box-ui/tokens.css";

import { followComputerTheme } from "@joshu/jchat/theme";
import { getArozDesktop } from "../../shared/arozDesktop.js";
import { resolveOpenTargetFromLocation, type OpenTarget } from "../../shared/fileOpen.js";
import {
  configUrl,
  EDITOR_API_SCRIPT,
  errorText,
  fileLook,
  hashForTarget,
  isPhone,
  makeNewFile,
  renameFile,
  targetOf,
} from "./editorRequest.js";
import { showStartPage } from "./startPage.js";

declare global {
  interface Window {
    DocsAPI?: { DocEditor: new (id: string, config: Record<string, unknown>) => DocEditor };
  }
}

interface DocEditor {
  downloadAs: () => void;
}

/** Answer of GET /joshu/api/office/config. */
interface ConfigAnswer {
  config?: Record<string, unknown>;
  key?: string;
  panel?: boolean;
  companionName?: string;
  error?: string;
}

const PANEL_HIDDEN = "joshu-office-panel-hidden";
const OUTDATED_KEY = "joshu-office-outdated-key";
const app = document.getElementById("app") as HTMLElement;
const columns = document.getElementById("columns") as HTMLElement;

const message = document.getElementById("message") as HTMLElement;
const start = document.getElementById("start") as HTMLElement;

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

/** Makes a new file of the same kind as the open one, and shows it in a new window. */
async function createNew(target: OpenTarget): Promise<void> {
  const made = await makeNewFile(fileLook(target.filename));
  if (!made.target) {
    showNotice(made.error);
    return;
  }
  const url = `office-app/index.html${hashForTarget(made.target)}`;
  const desktop = getArozDesktop();
  if (desktop?.newFloatWindow) desktop.newFloatWindow({ url, width: 1200, height: 860, appicon: "img/joshu/office.png", title: "Office" });
  // In a browser tab without the desktop around it. The browser can refuse a tab that opens late.
  else if (!window.open(new URL(`../${url}`, window.location.href))) showNotice(`The new file "${made.target.filename}" is on your Desktop.`);
}

async function openTarget(opened: OpenTarget): Promise<void> {
  /** Changes when the owner renames the file. */
  let target = opened;
  start.style.display = "none";
  show("Opening the file...");
  document.title = target.filename;
  const outdated = sessionStorage.getItem(OUTDATED_KEY);
  sessionStorage.removeItem(OUTDATED_KEY);
  const res = await fetch(configUrl(target, navigator.userAgent, outdated), { credentials: "same-origin" });
  const body = (await res.json().catch(() => ({}))) as ConfigAnswer;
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
  app.style.display = "flex";

  // The editor and the box can send something before the code of the panel is here.
  let session: import("./panel/officePanelSession.js").OfficePanelSession | null = null;
  const early: Array<() => void> = [];
  const whenLoaded = (run: () => void): void => void (session ? run() : early.push(run));

  let gotCopy: (url: string) => void = () => undefined;
  const key = body.key ?? "";
  const phone = isPhone(navigator.userAgent);
  let follow: () => void = () => undefined;
  /** The file has a new name: the address, the requests of the panel, and the event stream use it from now on. */
  const renamed = (next: OpenTarget): void => {
    if (next.relativePath === target.relativePath) return;
    target = next;
    document.title = target.filename;
    history.replaceState(null, "", hashForTarget(target));
    whenLoaded(() => session!.rename(target.relativePath, target.filename));
    follow();
  };
  let creating = false;
  /** The office editor shows **Create New** and **Rename** in the menu File because these two events are here. */
  const fileMenu = {
    onRequestCreateNew: async () => {
      if (creating) return;
      creating = true;
      await createNew(target);
      creating = false;
    },
    onRequestRename: async (event: { data?: string }) => {
      const answer = await renameFile(target, key, event.data ?? "");
      if (!answer.target) {
        showNotice(answer.error);
        return;
      }
      renamed(answer.target);
      // The page joins the same editing session again, with its edits, and shows the new name.
      if (!answer.title) window.location.reload();
    },
  };
  const editor = new window.DocsAPI.DocEditor("editor", {
    ...body.config,
    events: {
      ...(phone ? {} : fileMenu),
      // Each window of the file gets the new title, also a window that did not ask for it.
      onMetaChange: (event: { data?: { title?: string } }) => {
        const title = event.data?.title;
        if (title) renamed(targetOf(target.root, [...target.relativePath.split("/").slice(0, -1), title].join("/")));
      },
      onDocumentReady: () => whenLoaded(() => session!.bridge.markLoaded()),
      onDocumentStateChange: (event: { data?: boolean }) => whenLoaded(() => session!.onDocumentState(event.data === true)),
      onDownloadAs: (event: { data?: { url?: string } }) => gotCopy(event.data?.url ?? ""),
      // The office editor closed or closes this session: the owner opened the file again right after
      // a close, or the computer slept for a long time. Open the file again with a new key.
      onRequestRefreshFile: () => {
        sessionStorage.setItem(OUTDATED_KEY, key);
        window.location.reload();
      },
    },
  });
  if (phone) return;

  const panelId = crypto.randomUUID().replace(/-/g, "");
  let events: EventSource | null = null;
  follow = () => {
    events?.close();
    const query = new URLSearchParams({ root: target.root, path: target.relativePath, panel: panelId, key });
    events = new EventSource(`/joshu/api/office/events?${query.toString()}`);
    events.addEventListener("changed", (event) => showChanged(JSON.parse((event as MessageEvent<string>).data).ownerCopy));
    if (!body.panel) return;
    events.addEventListener("suggestions", (event) => {
      const { suggestions } = JSON.parse((event as MessageEvent<string>).data);
      whenLoaded(() => session!.onSuggestions(suggestions));
    });
    events.addEventListener("setting", (event) => {
      const { changes } = JSON.parse((event as MessageEvent<string>).data);
      whenLoaded(() => session!.onSetting(changes));
    });
    events.addEventListener("ask", (event) => {
      const ask = JSON.parse((event as MessageEvent<string>).data);
      whenLoaded(() => void session!.onAsk(ask));
    });
  };
  follow();
  if (!body.panel) return;

  const { OfficePanelSession } = await import("./panel/officePanelSession.js");
  const { mountOfficePanel } = await import("./panel/OfficePanel.js");
  const panel = new OfficePanelSession({
    root: target.root,
    path: target.relativePath,
    filename: target.filename,
    fileType: target.filename.split(".").pop()!.toLowerCase(),
    panel: panelId,
    companionName: body.companionName ?? "Assistant",
  });
  // One copy at a time: the event of the editor does not say which call it answers.
  let copies: Promise<unknown> = Promise.resolve();
  panel.downloadCopy = () => {
    const copy = copies.then(
      () =>
        new Promise<string>((resolve, reject) => {
          const timer = window.setTimeout(() => reject(new Error("The office editor gave no copy of the file.")), 15_000);
          gotCopy = (url) => {
            window.clearTimeout(timer);
            resolve(url);
          };
          editor.downloadAs();
        }),
    );
    copies = copy.catch(() => undefined);
    return copy;
  };
  const showPanel = (shown: boolean): void => {
    columns.dataset.panel = shown ? "shown" : "hidden";
    if (shown) localStorage.removeItem(PANEL_HIDDEN);
    else localStorage.setItem(PANEL_HIDDEN, "1");
  };
  const button = document.getElementById("show-panel") as HTMLButtonElement;
  button.textContent = `Ask ${panel.file.companionName}`;
  button.addEventListener("click", () => showPanel(true));
  mountOfficePanel(document.getElementById("panel") as HTMLElement, panel, () => showPanel(false));
  showPanel(localStorage.getItem(PANEL_HIDDEN) !== "1");
  session = panel;
  for (const run of early) run();
}

function showNotice(text: string): void {
  const notice = document.getElementById("notice") as HTMLElement;
  (notice.querySelector("p") as HTMLElement).textContent = text;
  notice.style.display = "flex";
  (notice.querySelector("button") as HTMLButtonElement).onclick = () => (notice.style.display = "none");
}

/** Another writer, for example a scheduled job, changed the file on the box. */
function showChanged(ownerCopy: string): void {
  showNotice(`Something else changed this file after you opened it. Your edits go into "${ownerCopy}", next to the file. To see the other version, close this window and open the file again.`);
}

async function main(): Promise<void> {
  let target: OpenTarget | null = null;
  try {
    target = resolveOpenTargetFromLocation(await filesContext());
  } catch {
    target = null;
  }
  if (!target) {
    message.style.display = "none";
    showStartPage(start, {
      phone: isPhone(navigator.userAgent),
      open: (chosen) => {
        // A reload of the window, or of the desktop, then opens the same file.
        history.replaceState(null, "", hashForTarget(chosen));
        void openTarget(chosen);
      },
    });
    return;
  }
  await openTarget(target);
}

followComputerTheme();
void main();
