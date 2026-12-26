/** Desktop presentation — open ArozOS modules and files from app chat/voice. */

export type DesktopAction = {
  kind: "module" | "file";
  target: string;
};

export type FilesContext = {
  filesRoot: string;
  desktopRoot: string;
  joshuFilesDirName?: string;
  arozPathPrefix?: string;
  linkScheme?: string;
};

type ArozDesktopWindow = Window & {
  openModule?: (name: string) => void;
  newFloatWindow?: (config: {
    url: string;
    width?: number;
    height?: number;
    appicon?: string;
    title?: string;
  }) => void;
  /** ArozOS desktop: raise a float window (a `.floatWindow` element) above the others. */
  MoveFloatWindowToTop?: (floatWindow: Element) => void;
};

/** Canonical module names for openModule() — see docs/arozos-desktop-shortcuts.md */
export const DESKTOP_MODULE_NAMES = new Set([
  "jWeb",
  "jChat",
  "jWhiteboard",
  "Memory",
  "File Brain",
  "jMail",
  "Connectors",
  "Schedules",
  "Welcome",
  "Multiplayer",
  "File Manager",
  "System Setting",
  "Trash Bin",
]);

const MODULE_ALIASES: Record<string, string> = {
  browser: "jWeb",
  web: "jWeb",
  jweb: "jWeb",
  "multiplayer": "Multiplayer",
  "boss mode": "Multiplayer",
  bossmode: "Multiplayer",
  teams: "Multiplayer",
  chat: "jChat",
  jchat: "jChat",
  hermes: "jChat",
  whiteboard: "jWhiteboard",
  excalidraw: "jWhiteboard",
  jwhiteboard: "jWhiteboard",
  memory: "Memory",
  hindsight: "Memory",
  "file brain": "File Brain",
  filebrain: "File Brain",
  mail: "jMail",
  email: "jMail",
  jmail: "jMail",
  inbox: "jMail",
  "mail app": "jMail",
  "email app": "jMail",
  connectors: "Connectors",
  connections: "Connectors",
  oauth: "Connectors",
  schedules: "Schedules",
  cron: "Schedules",
  welcome: "Welcome",
  onboarding: "Welcome",
  files: "File Manager",
  "file manager": "File Manager",
  filemanager: "File Manager",
  settings: "System Setting",
  "system setting": "System Setting",
  trash: "Trash Bin",
  "trash bin": "Trash Bin",
};

export function normalizeModuleAlias(input: string): string | null {
  let trimmed = input.trim();
  if (!trimmed) return null;
  trimmed = trimmed.replace(/\s+app$/i, "").trim();
  if (DESKTOP_MODULE_NAMES.has(trimmed)) return trimmed;
  const key = trimmed.toLowerCase();
  if (MODULE_ALIASES[key]) return MODULE_ALIASES[key];
  for (const name of DESKTOP_MODULE_NAMES) {
    if (name.toLowerCase() === key) return name;
  }
  return null;
}

export function matchQuickDesktopOpen(text: string): DesktopAction | null {
  const trimmed = text.trim();
  const match = trimmed.match(/^open\s+(?:the\s+)?(.+?)\.?$/i);
  if (!match) return null;
  const moduleName = normalizeModuleAlias(match[1] ?? "");
  if (!moduleName) return null;
  return { kind: "module", target: moduleName };
}

export function parseDesktopActionFromToolPayload(raw: unknown): DesktopAction | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;

  const tryValue = (value: unknown): DesktopAction | null => {
    if (value && typeof value === "object") {
      const action = value as DesktopAction;
      if ((action.kind === "module" || action.kind === "file") && typeof action.target === "string") {
        return action;
      }
    }
    if (typeof value !== "string") return null;
    try {
      const parsed = JSON.parse(value) as { action?: DesktopAction };
      if (
        parsed?.action &&
        (parsed.action.kind === "module" || parsed.action.kind === "file") &&
        typeof parsed.action.target === "string"
      ) {
        return parsed.action;
      }
    } catch {
      /* ignore */
    }
    return null;
  };

  for (const key of ["action", "result", "output", "tool_result"]) {
    const action = tryValue(record[key]);
    if (action) return action;
  }
  return null;
}

export function validateFilePath(relativePath: string): string | null {
  const clean = relativePath.replace(/^\/+/, "").replace(/\\/g, "/");
  if (!clean || clean.includes("..")) return null;
  return clean;
}

function resolveFilesApiBase(): string {
  const fromEnv = (import.meta as ImportMeta & { env?: Record<string, string> }).env?.VITE_JOSHU_FILES_API_BASE?.trim();
  if (fromEnv) return fromEnv.replace(/\/+$/, "");

  const { hostname, protocol, port } = window.location;
  const joshuBasePath = "/joshu";
  const joshuPort = port === "8787" || !port ? "8788" : port;
  if (port === "8788") return `${joshuBasePath}/api/files`;
  return `${protocol}//${hostname}:${joshuPort}${joshuBasePath}/api/files`;
}

function getArozDesktop(): ArozDesktopWindow | null {
  try {
    const topWin = window.top as ArozDesktopWindow | null;
    if (topWin && (typeof topWin.openModule === "function" || typeof topWin.newFloatWindow === "function")) {
      return topWin;
    }
  } catch {
    /* cross-origin */
  }

  let w: Window | null = window;
  for (let depth = 0; depth < 8 && w; depth += 1) {
    const candidate = w as ArozDesktopWindow;
    if (typeof candidate.newFloatWindow === "function" || typeof candidate.openModule === "function") {
      return candidate;
    }
    if (!w.parent || w.parent === w) break;
    w = w.parent;
  }
  return null;
}

async function fetchFilesContext(): Promise<FilesContext | null> {
  try {
    const res = await fetch(`${resolveFilesApiBase()}/context`, { cache: "no-store" });
    if (!res.ok) return null;
    return (await res.json()) as FilesContext;
  } catch {
    return null;
  }
}

export function openDesktopModule(moduleName: string): boolean {
  const resolved = normalizeModuleAlias(moduleName);
  if (!resolved) return false;

  const desktop = getArozDesktop();
  if (typeof desktop?.openModule === "function") {
    desktop.openModule(resolved);
    return true;
  }

  const parent = window.parent as Window & { openModule?: (name: string) => void };
  if (typeof parent.openModule === "function") {
    parent.openModule(resolved);
    return true;
  }

  return false;
}

function decodedSrc(src: string): string {
  try {
    return decodeURIComponent(src);
  } catch {
    return src;
  }
}

/**
 * The open float window whose app page (`appPath`, e.g. `md-editor/index.html`) shows the
 * file `filepath`, or null. ArozOS keeps each window as a `.floatWindow` element with an iframe.
 */
export function findOpenFileWindow(doc: Pick<Document, "querySelectorAll">, appPath: string, filepath: string): Element | null {
  const wanted = JSON.stringify(filepath);
  let found: Element | null = null;
  for (const fw of Array.from(doc.querySelectorAll(".floatWindow"))) {
    const src = decodedSrc(fw.querySelector("iframe")?.getAttribute("src") ?? "");
    if (src.includes(appPath) && src.includes(wanted)) found = fw;
  }
  return found;
}

/**
 * Open a file in its desktop app. When a window already shows that file, show it (also
 * when it is minimized) and raise it, so that each click does not open one more window.
 */
function openFileWindow(
  desktop: ArozDesktopWindow,
  appPath: string,
  filepath: string,
  config: { url: string; width: number; height: number; appicon: string; title: string },
): void {
  try {
    const open = findOpenFileWindow(desktop.document, appPath, filepath);
    if (open && typeof desktop.MoveFloatWindowToTop === "function") {
      (open as HTMLElement).style.display = "";
      desktop.MoveFloatWindowToTop(open);
      return;
    }
  } catch {
    /* cross-origin desktop: open a new window */
  }
  desktop.newFloatWindow?.(config);
}

type OpenFile = { filepath: string; filename: string };

/** The part of an app address that names the file to open, as `ao_module_loadInputFiles()` of ArozOS reads it. */
function openParamFor(file: OpenFile): string {
  return encodeURIComponent(JSON.stringify([file]));
}

/** Open a whiteboard, a note, or a PDF in the app of the box for it. False for each other file type. */
function openInBoxApp(desktop: ArozDesktopWindow, file: OpenFile): boolean {
  const { filepath, filename } = file;
  const ext = filename.includes(".") ? filename.split(".").pop()?.toLowerCase() : "";
  const openParam = openParamFor(file);

  if (ext === "excalidraw") {
    openFileWindow(desktop, "excalidraw/index.html", filepath, {
      url: `excalidraw/index.html#${openParam}`,
      width: 1280,
      height: 860,
      appicon: "img/joshu/whiteboard.png",
      title: "jWhiteboard",
    });
    return true;
  }

  if (ext === "md" || ext === "markdown" || ext === "mdx" || ext === "txt") {
    openFileWindow(desktop, "md-editor/index.html", filepath, {
      url: `md-editor/index.html#${openParam}`,
      width: 1100,
      height: 820,
      appicon: "img/joshu/notes.png",
      title: `jNotes — ${filename}`,
    });
    return true;
  }

  // A PDF (a Research report, the full update of a recurring report) opens in the ArozOS PDF Viewer.
  if (ext === "pdf") {
    openFileWindow(desktop, "PDF Viewer/viewer.html", filepath, {
      url: `PDF Viewer/viewer.html#${openParam}`,
      width: 1024,
      height: 768,
      appicon: "PDF Viewer/icons/module_icon.png",
      title: `PDF Viewer — ${filename}`,
    });
    return true;
  }
  return false;
}

/** Open a file of `joshu's files` for the companion (`desktop_open`) or an app. */
export async function openDesktopFile(relativePath: string): Promise<boolean> {
  const clean = validateFilePath(relativePath);
  if (!clean) return false;

  const ctx = await fetchFilesContext();
  const desktop = getArozDesktop();
  if (!desktop?.newFloatWindow) return false;

  const dirName = ctx?.joshuFilesDirName ?? "joshu's files";
  const file = { filepath: `${ctx?.arozPathPrefix ?? `user:/Desktop/${dirName}`}/${clean}`, filename: clean.split("/").pop() ?? clean };
  return openInBoxApp(desktop, file) || openDesktopItem({ kind: "file", path: file.filepath });
}

/** A folder, a file, or an app of the owner, as `POST /joshu/api/files/locate` names it. */
export type DesktopItem = {
  /** The ArozOS path, for example `user:/Desktop/joshu's files/Projects`. */
  path: string;
  kind: "folder" | "file" | "app";
  /** The ArozOS module name of an app. */
  app?: string;
};

/** The parts of an ArozOS module that tell how to open it. */
export type ArozModule = {
  Name: string;
  StartDir?: string;
  IconPath?: string;
  SupportFW?: boolean;
  LaunchFWDir?: string;
  SupportEmb?: boolean;
  LaunchEmb?: string;
  InitFWSize?: number[] | null;
  InitEmbSize?: number[] | null;
  SupportedExt?: string[] | null;
};

type WindowConfig = { url: string; width: number; height: number; appicon: string; title: string };

async function fetchAroz<T>(path: string): Promise<T | null> {
  try {
    const res = await fetch(path, { cache: "no-store" });
    return res.ok ? ((await res.json()) as T) : null;
  } catch {
    return null;
  }
}

async function desktopApps(): Promise<ArozModule[]> {
  const apps = await fetchAroz<ArozModule[]>("/system/modules/list");
  return Array.isArray(apps) ? apps : [];
}

function extensionOf(filename: string): string {
  return /\.[^.]+$/.exec(filename)?.[0].toLowerCase() ?? "";
}

/** The default app of the owner for a file type, or null when the owner and Joshu chose none. */
async function defaultAppFor(filename: string): Promise<ArozModule | null> {
  const ext = extensionOf(filename);
  if (!ext) return null;
  const app = await fetchAroz<ArozModule & { error?: string }>(`/system/modules/getDefault?opr=launch&mode=launch&ext=${encodeURIComponent(ext)}`);
  return app?.Name && !app.error ? app : null;
}

/** The app that opens a file type, when only one app of the box does. */
async function onlyAppFor(filename: string): Promise<ArozModule | null> {
  const ext = extensionOf(filename).slice(1);
  if (!ext) return null;
  const apps = (await desktopApps()).filter((app) => app.SupportedExt?.some((listed) => listed.replace(/^\./, "").toLowerCase() === ext));
  return apps.length === 1 ? apps[0] : null;
}

/** The page of an app that opens a file, and its window size, as a double-click on the desktop chooses them. */
function fileWindowOf(app: ArozModule): Pick<WindowConfig, "url" | "width" | "height"> {
  let url = app.StartDir ?? "";
  let size: number[] | null | undefined;
  if (app.SupportFW && app.LaunchFWDir) {
    url = app.LaunchFWDir;
    size = app.InitFWSize;
  }
  if (app.SupportEmb && app.LaunchEmb) {
    url = app.LaunchEmb;
    size = app.InitEmbSize ?? size;
  }
  return { url, width: size?.[0] || 1080, height: size?.[1] || 720 };
}

/** Open a window on the desktop, or a browser tab when the page is not inside the desktop. */
function openWindow(config: WindowConfig): boolean {
  const desktop = getArozDesktop();
  if (desktop?.newFloatWindow) {
    desktop.newFloatWindow(config);
    return true;
  }
  return Boolean(window.open(`/${config.url}`, "_blank"));
}

/**
 * Open what a double-click on the desktop opens: a folder in File Manager, a file in the default app
 * of the owner for its type, and an app in its window. ArozOS has no default for many types (a PDF, a
 * song) until the owner selects one, so such a file opens in the app of the box for it. False when
 * nothing opened.
 */
export async function openDesktopItem(item: DesktopItem): Promise<boolean> {
  const desktop = getArozDesktop();
  if (item.kind === "app") {
    if (!item.app || typeof desktop?.openModule !== "function") return false;
    desktop.openModule(item.app);
    return true;
  }
  if (item.kind === "folder") {
    return openWindow({
      url: `SystemAO/file_system/file_explorer.html#${encodeURIComponent(item.path)}`,
      width: 1080,
      height: 580,
      appicon: "SystemAO/file_system/img/small_icon.png",
      title: "File Manager",
    });
  }

  const file = { filepath: item.path, filename: item.path.split("/").pop() ?? item.path };
  let app = await defaultAppFor(file.filename);
  if (!app && desktop?.newFloatWindow && openInBoxApp(desktop, file)) return true;
  app ??= await onlyAppFor(file.filename);
  if (!app) {
    // ArozOS asks the owner to choose an app. Its page takes one file, not a list.
    return openWindow({
      url: `SystemAO/file_system/defaultOpener.html#${encodeURIComponent(JSON.stringify(file))}`,
      width: 320,
      height: 510,
      appicon: "SystemAO/file_system/img/opener.png",
      title: "Select an app",
    });
  }
  const page = fileWindowOf(app);
  const config = {
    ...page,
    url: `${page.url}#${openParamFor(file)}`,
    appicon: app.IconPath || "img/system/favicon.png",
    title: `${app.Name} — ${file.filename}`,
  };
  if (!desktop?.newFloatWindow) return openWindow(config);
  openFileWindow(desktop, page.url, item.path, config);
  return true;
}

/** The app whose start page a link of the box points at (`/connectors/index.html`), or null. */
export async function appOfPage(pathname: string): Promise<DesktopItem | null> {
  const page = pathname.replace(/^\/+/, "").replace(/(^|\/)$/, "$1index.html");
  const app = (await desktopApps()).find((candidate) => candidate.StartDir === page);
  return app ? { kind: "app", path: page, app: app.Name } : null;
}

export async function executeDesktopAction(action: DesktopAction): Promise<boolean> {
  if (action.kind === "module") {
    return openDesktopModule(action.target);
  }
  return openDesktopFile(action.target);
}
