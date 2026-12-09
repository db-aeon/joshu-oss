import "@joshu/design-system/typography.css";
import "@joshu/design-system/tokens.css";
import "@joshu/design-system/base.css";
import "./styles.css";
import "@joshu/design-system/box-ui/tokens.css";
import "./media/mediaViewer.css";

import { Excalidraw, restoreAppState, restoreElements, serializeAsJSON } from "@excalidraw/excalidraw";
import type { BinaryFiles, ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import type { ExcalidrawElement } from "@excalidraw/element/types";
import {
  JoshuEmbeddedAppAgent,
  useAppAgentChatSession,
  type JoshuProgrammaticPromptRequest,
} from "@joshu/app-agent";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";

import {
  createWhiteboardAgentBridge,
  type WhiteboardGuiAgentApi,
} from "./agent/bridge";
import { createWhiteboardGuiActions } from "./agent/guiActions";
import { WHITEBOARD_MANIFEST } from "./agent/whiteboardAppManifest";
import { cwmApiClient } from "./cwm/apiClient";
import {
  isMarkdownFile,
  isMarkdownPath,
  openMarkdownFile,
  readMarkdownFile,
} from "./markdown/file";
import { loadMarkdownDocument } from "./markdown/loadMarkdownDocument";
import { CwmPanels } from "./cwm/CwmPanels";
import { mediaCardAtPoint, mediaCardIdOfLink } from "./cwm/mediaMaterializer";
import {
  clientToScenePoint,
  isExcalidrawFileName,
  mediaFileUrl,
  uploadMediaFile,
} from "./cwm/mediaSync";
import { MediaViewer, type MediaViewerCard } from "./media/MediaViewer";
import { JoshuPointerOverlay } from "./cwm/JoshuPointerOverlay";
import { newBoardPathFromName } from "./cwm/newBoard";
import {
  reliableCwmBoardPath,
  useCwmWorkspace,
  type CwmWorkspaceController,
} from "./cwm/useCwmWorkspace";
import { useJoshuPointer } from "./cwm/useJoshuPointer";
import {
  fetchWhiteboardVoiceStatus,
  startWhiteboardVoiceSession,
} from "./jWhiteboardVoice";

const STORAGE_KEY = "joshu:excalidraw:scene";

type FilesContext = {
  filesRoot: string;
  desktopRoot: string;
  linkScheme: string;
  joshuFilesDirName?: string;
  arozPathPrefix?: string;
};

type ArozDesktopWindow = Window & {
  newFloatWindow?: (config: {
    url: string;
    width?: number;
    height?: number;
    appicon?: string;
    title?: string;
    parent?: string;
  }) => void;
};

type ExcalidrawFile = {
  type?: string;
  elements?: unknown[];
  appState?: Record<string, unknown>;
  files?: Record<string, unknown>;
};

/** ArozOS desktop open hash entry — same shape as ao_module_loadInputFiles(). */
type ArozOpenFile = {
  filepath: string;
  filename: string;
};

/** Joshu files API — local ArozOS :8787 crosses to :8788; VPS/Caddy serves /joshu on same origin. */
function resolveFilesApiBase(): string {
  const fromEnv = import.meta.env.VITE_JOSHU_FILES_API_BASE?.trim();
  if (fromEnv) return fromEnv.replace(/\/+$/, "");

  const { hostname, protocol, port } = window.location;
  const filesPath = "/joshu/api/files";

  if (port === "8788") {
    return filesPath;
  }

  // Local dev: excalidraw subservice on ArozOS :8787, Joshu API on :8788.
  if (port === "8787") {
    return `${protocol}//${hostname}:8788${filesPath}`;
  }

  // HTTPS / reverse proxy (e.g. <slug>.box.joshu.me) — Joshu at /joshu/*, not :8788.
  return filesPath;
}

const FILES_API = resolveFilesApiBase();
const JOSHU_API = FILES_API.replace(/\/files$/, "");
const VOICE_API = `${JOSHU_API}/voice`;

const START_SESSION_PROMPT = [
  "Start a Curatorial Whiteboard session for the currently eligible board.",
  "First inspect the injected bounded GUI snapshot; do not request or mutate raw Excalidraw scene data.",
  "Before any consequential proposal based on deicticContext, call showFocus so the target is visible.",
  "When deicticContext.groundingRequired is true, showFocus and ask one compact confirmation question before proposing.",
  "If the canvas is insufficient, retrieve only a small, diverse grounding packet using joshu-brain and preserve source links.",
  "Then call stageOpening with what changed, tensions or divergent interpretations, open questions, 2-3 possible starts, and source cards.",
  "Keep every AI synthesis PROPOSED and leave acceptance, commitment, and deletion to the human review UI.",
].join(" ");

function loadInitialData(): unknown | null {
  const raw = window.localStorage.getItem(STORAGE_KEY);
  if (!raw) return null;

  try {
    return JSON.parse(raw);
  } catch (error) {
    console.warn("[joshu-excalidraw] failed to parse saved scene", error);
    return null;
  }
}

function todayPlanRelativePath(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `Planning/time-block-${y}-${m}-${day}.excalidraw`;
}

function filesDirName(ctx: FilesContext | null): string {
  return ctx?.joshuFilesDirName ?? "joshu's files";
}

function relativeFromArozFilepath(filepath: string, dirName: string): string | null {
  const decoded = decodeURIComponent(filepath);
  const prefix = `user:/Desktop/${dirName}/`;
  if (decoded.startsWith(prefix)) return decoded.slice(prefix.length);
  // Avoid matching `joshu's files/` inside ArozOS JSON open hashes ([{filepath,...}]).
  if (decoded.startsWith("[") || decoded.startsWith("{")) return null;
  const marker = `/${dirName}/`;
  const idx = decoded.indexOf(marker);
  if (idx >= 0) return decoded.slice(idx + marker.length);
  // Generic ArozOS user desktop path when dir name is unknown or mismatched.
  const desktopMatch = decoded.match(/^user:\/Desktop\/[^/]+\/(.+)$/);
  if (desktopMatch) return desktopMatch[1];
  return null;
}

/** CWM requires proof that an ArozOS path is specifically under joshu's files. */
function cwmRelativeFromArozFilepath(filepath: string, dirName: string): string | null {
  const decoded = decodeURIComponent(filepath);
  const prefix = `user:/Desktop/${dirName}/`;
  if (!decoded.startsWith(prefix)) return null;
  return reliableCwmBoardPath(decoded.slice(prefix.length));
}

function tryDecodeURIComponent(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

/** ArozOS /media returns HTTP 200 with {"error":"…"} when unauthenticated or denied. */
function mediaResponseError(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed) as { error?: unknown };
    return typeof parsed.error === "string" && parsed.error.length > 0 ? parsed.error : null;
  } catch {
    return null;
  }
}

/** Parse ArozOS #[{filepath, filename}] — mirrors ao_module_loadInputFiles(). */
function loadArozInputFiles(): ArozOpenFile[] | null {
  try {
    if (window.location.hash.length === 0) return null;
    const inputFileInfo = window.location.hash.substring(1);
    const parsed = JSON.parse(decodeURIComponent(inputFileInfo)) as Array<Partial<ArozOpenFile>>;
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    const files = parsed.filter(
      (entry): entry is ArozOpenFile =>
        typeof entry.filepath === "string" && typeof entry.filename === "string",
    );
    return files.length > 0 ? files : null;
  } catch {
    return null;
  }
}

/** True when the URL hash indicates ArozOS opened a specific file in this window. */
function hasFileOpenHash(): boolean {
  if (loadArozInputFiles()) return true;

  const hash = window.location.hash.replace(/^#/, "");
  if (!hash) return false;
  if (hash.startsWith("file=")) return true;

  const candidates = [hash, tryDecodeURIComponent(hash), tryDecodeURIComponent(tryDecodeURIComponent(hash) ?? "")].filter(
    (value): value is string => Boolean(value),
  );
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as Array<{ filepath?: string }>;
      if (Array.isArray(parsed) && parsed[0]?.filepath) return true;
    } catch {
      /* try next candidate */
    }
  }

  return hash.includes("filepath") && hash.includes("user:/");
}

/** Walk up iframes to the ArozOS desktop (newFloatWindow). */
function getArozDesktop(): ArozDesktopWindow | null {
  let w: Window | null = window;
  for (let depth = 0; depth < 8 && w; depth += 1) {
    const candidate = w as ArozDesktopWindow;
    if (typeof candidate.newFloatWindow === "function") return candidate;
    if (!w.parent || w.parent === w) break;
    w = w.parent;
  }
  return null;
}

/** ?file=, #file=, or ArozOS desktop open hash [{filepath, filename}]. */
function parseRequestedFilePath(ctx: FilesContext | null): string | null {
  const params = new URLSearchParams(window.location.search);
  const fromQuery = params.get("file") ?? params.get("path");
  if (fromQuery) return decodeURIComponent(fromQuery);

  const hash = window.location.hash.replace(/^#/, "");
  if (!hash) return null;
  if (hash.startsWith("file=")) return decodeURIComponent(hash.slice("file=".length));

  const hashParams = new URLSearchParams(hash);
  const fromHashParams = hashParams.get("file") ?? hashParams.get("path");
  if (fromHashParams) return decodeURIComponent(fromHashParams);

  // ArozOS Files double-click: #[{filepath, filename}] — parse before marker scan on raw hash.
  const hashCandidates = [hash, tryDecodeURIComponent(hash), tryDecodeURIComponent(tryDecodeURIComponent(hash) ?? "")].filter(
    (value): value is string => Boolean(value),
  );
  for (const candidate of hashCandidates) {
    try {
      const parsed = JSON.parse(candidate) as Array<{ filepath?: string }>;
      if (Array.isArray(parsed) && parsed[0]?.filepath) {
        return relativeFromArozFilepath(parsed[0].filepath, filesDirName(ctx));
      }
    } catch {
      /* try next candidate */
    }
  }

  const fromAroz = relativeFromArozFilepath(hash, filesDirName(ctx));
  if (fromAroz) return fromAroz;

  return null;
}

function joshuLinkToRelative(link: string): string | null {
  if (link.startsWith("joshu://")) return decodeURIComponent(link.slice("joshu://".length));
  return null;
}

function openFileInArozDesktop(relativePath: string, ctx: FilesContext | null): boolean {
  const desktop = getArozDesktop();
  if (!desktop?.newFloatWindow) return false;

  const clean = relativePath.replace(/^\/+/, "");
  const filename = clean.split("/").pop() ?? clean;
  const ext = filename.includes(".") ? filename.split(".").pop()?.toLowerCase() : "";
  const dirName = filesDirName(ctx);
  const filepath = `${ctx?.arozPathPrefix ?? `user:/Desktop/${dirName}`}/${clean}`;
  const openParam = encodeURIComponent(JSON.stringify([{ filepath, filename }]));

  if (ext === "excalidraw") {
    desktop.newFloatWindow({
      url: `excalidraw/index.html#${openParam}`,
      width: 1280,
      height: 860,
      appicon: "img/joshu/whiteboard.png",
      title: "jWhiteboard",
    });
    return true;
  }

  // Markdown / plain text → jNotes (Milkdown); stock MDEditor/NotepadA are hidden.
  if (ext === "md" || ext === "markdown" || ext === "mdx" || ext === "txt") {
    desktop.newFloatWindow({
      url: `md-editor/index.html#${openParam}`,
      width: 1100,
      height: 820,
      appicon: "img/joshu/notes.png",
      title: `jNotes — ${filename}`,
    });
    return true;
  }

  return false;
}

function openJoshuTarget(relativePath: string, ctx: FilesContext | null): void {
  if (openFileInArozDesktop(relativePath, ctx)) return;

  const clean = relativePath.replace(/^\/+/, "");
  console.warn("[joshu-excalidraw] ArozOS desktop not found; cannot open", clean);
}

function downloadFile(contents: string, filename: string): void {
  const blob = new Blob([contents], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

type SceneUpdate = Parameters<ExcalidrawImperativeAPI["updateScene"]>[0];

function sceneFromExcalidrawJson(text: string): SceneUpdate {
  const data = JSON.parse(text) as ExcalidrawFile;
  // Hermes/excalidraw-skill files are often incomplete (missing groupIds, seed, …).
  // restoreElements fills required fields so updateScene does not crash on .length.
  const restoredElements = restoreElements(
    (Array.isArray(data.elements) ? data.elements : []) as ExcalidrawElement[],
    null,
  );
  const restoredAppState = restoreAppState(
    {
      viewBackgroundColor: "#ffffff",
      ...(data.appState && typeof data.appState === "object" ? data.appState : {}),
    },
    null,
  );
  return {
    elements: restoredElements,
    appState: {
      viewBackgroundColor: restoredAppState.viewBackgroundColor ?? "#ffffff",
      ...(data.appState ?? {}),
    },
    files: (data.files ?? {}) as BinaryFiles,
  } as unknown as SceneUpdate;
}

/** Wait until Excalidraw has measured the viewport before placing markdown. */
async function waitForExcalidrawLayout(api: ExcalidrawImperativeAPI): Promise<void> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const { width, height } = api.getAppState();
    if (typeof width === "number" && width > 0 && typeof height === "number" && height > 0) {
      return;
    }
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
    });
  }
}

function App() {
  const apiRef = useRef<ExcalidrawImperativeAPI | null>(null);
  const whiteboardGuiRef = useRef<WhiteboardGuiAgentApi | null>(null);
  const cwmRef = useRef<CwmWorkspaceController | null>(null);
  const canvasWrapperRef = useRef<HTMLElement | null>(null);
  const voiceSessionRef = useRef<{
    client: import("@joshu/voice-client").JoshuVoiceClient;
    stop: () => Promise<void>;
  } | null>(null);
  const voiceSyncNowRef = useRef<(() => void) | null>(null);
  const bootReadyRef = useRef(false);
  const filesCtxRef = useRef<FilesContext | null>(null);
  const startupLoadKeyRef = useRef<string | null>(null);
  const attemptStartupLoadRef = useRef<(() => Promise<void>) | undefined>(undefined);

  const [api, setApi] = useState<ExcalidrawImperativeAPI | null>(null);
  const [filesCtx, setFilesCtx] = useState<FilesContext | null>(null);
  const [loadedFile, setLoadedFile] = useState<string | null>(null);
  const [loadedBoardPath, setLoadedBoardPath] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadingFile, setLoadingFile] = useState(false);
  const [creatingBoard, setCreatingBoard] = useState(false);
  const [pendingArozFile, setPendingArozFile] = useState<ArozOpenFile | null>(
    () => loadArozInputFiles()?.[0] ?? null,
  );
  const fileOpenIntent = useMemo(
    () => pendingArozFile !== null || hasFileOpenHash(),
    [pendingArozFile],
  );
  const [pendingFile, setPendingFile] = useState<string | null>(() =>
    pendingArozFile ? null : parseRequestedFilePath(null),
  );
  const [bootReady, setBootReady] = useState(false);
  const [voiceOn, setVoiceOn] = useState(false);
  const [voiceAvailable, setVoiceAvailable] = useState(false);
  const [voiceState, setVoiceState] = useState("idle");
  const [voiceTranscript, setVoiceTranscript] = useState("");
  const [voiceAssistant, setVoiceAssistant] = useState("");
  const [voiceError, setVoiceError] = useState<string | null>(null);
  /** The media card that the media viewer shows, or null while the media viewer is closed. */
  const [openMediaId, setOpenMediaId] = useState<string | null>(null);

  // Always mount an empty canvas; load files via updateScene once the API is ready.
  const initialData = null;

  useEffect(() => {
    const syncHashOpen = () => {
      const fromHash = loadArozInputFiles()?.[0] ?? null;
      if (!fromHash) return;
      setPendingArozFile(fromHash);
      startupLoadKeyRef.current = null;
      void attemptStartupLoadRef.current?.();
    };

    window.addEventListener("hashchange", syncHashOpen);
    requestAnimationFrame(syncHashOpen);
    return () => window.removeEventListener("hashchange", syncHashOpen);
  }, []);

  useEffect(() => {
    fetch(`${FILES_API}/context`)
      .then((r) => {
        if (!r.ok) {
          throw new Error(`files/context HTTP ${r.status}`);
        }
        return r.json();
      })
      .then((data) => {
        if (data?.filesRoot) {
          const ctx = data as FilesContext;
          filesCtxRef.current = ctx;
          setFilesCtx(ctx);
          const fromHash = parseRequestedFilePath(ctx);
          if (fromHash) setPendingFile(fromHash);
        }
      })
      .catch((error) => {
        console.warn("[joshu-excalidraw] files/context unavailable", error);
        if ((fileOpenIntent || pendingFile) && !pendingArozFile) {
          setLoadError("Could not reach Joshu files API. Is Joshu running on port 8788?");
        }
      })
      .finally(() => {
        bootReadyRef.current = true;
        setBootReady(true);
        void attemptStartupLoadRef.current?.();
      });
  }, [fileOpenIntent, pendingArozFile, pendingFile]);

  const applyScene = useCallback((apiInstance: ExcalidrawImperativeAPI, scene: SceneUpdate) => {
    // updateScene takes no pictures. Without this call, each image element of a loaded
    // whiteboard, also the thumbnail of a media card, shows as an empty frame.
    const files = Object.values((scene as { files?: BinaryFiles }).files ?? {});
    if (files.length > 0) apiInstance.addFiles(files);
    apiInstance.updateScene(scene);
    if (scene.elements?.length) {
      apiInstance.scrollToContent(scene.elements, { fitToContent: true });
    }
  }, []);

  const loadMarkdownFromJoshu = useCallback(
    async (apiInstance: ExcalidrawImperativeAPI, relativePath: string) => {
      setLoadError(null);
      setLoadedBoardPath(null);
      try {
        const res = await fetch(`${FILES_API}/read?path=${encodeURIComponent(relativePath)}`);
        if (!res.ok) {
          setLoadError(`Could not load ${relativePath} (${res.status})`);
          return false;
        }
        const markdown = await res.text();
        const name = relativePath.split("/").pop() ?? "Untitled.md";
        await waitForExcalidrawLayout(apiInstance);
        loadMarkdownDocument(apiInstance, { name, markdown, fileHandle: null }, { replace: true });
        setLoadedFile(relativePath);
        return true;
      } catch (error) {
        console.error("[joshu-excalidraw] failed to load markdown", relativePath, error);
        setLoadError(`Failed to load ${relativePath}`);
        return false;
      }
    },
    [],
  );

  const loadFileFromJoshu = useCallback(
    async (apiInstance: ExcalidrawImperativeAPI, relativePath: string) => {
      if (isMarkdownPath(relativePath)) {
        return loadMarkdownFromJoshu(apiInstance, relativePath);
      }
      setLoadError(null);
      setLoadedBoardPath(null);
      try {
        const res = await fetch(`${FILES_API}/read?path=${encodeURIComponent(relativePath)}`);
        if (!res.ok) {
          setLoadError(`Could not load ${relativePath} (${res.status})`);
          return false;
        }
        const text = await res.text();
        const scene = sceneFromExcalidrawJson(text);
        applyScene(apiInstance, scene);
        setLoadedFile(relativePath);
        setLoadedBoardPath(reliableCwmBoardPath(relativePath));
        return true;
      } catch (error) {
        console.error("[joshu-excalidraw] failed to load file", relativePath, error);
        setLoadError(`Failed to load ${relativePath}`);
        return false;
      }
    },
    [applyScene, loadMarkdownFromJoshu],
  );

  const createNewBoard = useCallback(async () => {
    if (!api || creatingBoard) return;
    const requestedName = window.prompt("New board name", "Untitled board");
    if (requestedName === null) return;

    let boardPath: string;
    try {
      boardPath = newBoardPathFromName(requestedName);
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : "Invalid board name");
      return;
    }

    setCreatingBoard(true);
    setLoadError(null);
    try {
      await cwmApiClient.createBoard(boardPath);
      startupLoadKeyRef.current = null;
      const loaded = await loadFileFromJoshu(api, boardPath);
      if (!loaded) throw new Error(`Created ${boardPath}, but could not open it`);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not create board";
      setLoadError(`New board failed — ${message}`);
    } finally {
      setCreatingBoard(false);
    }
  }, [api, creatingBoard, loadFileFromJoshu]);

  /** Load via ArozOS /media — same path MDEditor uses for double-click opens. */
  const loadFileFromArozMedia = useCallback(
    async (apiInstance: ExcalidrawImperativeAPI, arozFile: ArozOpenFile) => {
      setLoadError(null);
      setLoadedBoardPath(null);
      setLoadingFile(true);
      try {
        const url = `/media?file=${encodeURIComponent(arozFile.filepath)}&_=${Date.now()}`;
        const res = await fetch(url, { credentials: "same-origin" });
        if (!res.ok) {
          setLoadError(`Could not load ${arozFile.filename} (HTTP ${res.status})`);
          return false;
        }
        const text = await res.text();
        const mediaError = mediaResponseError(text);
        if (mediaError) {
          setLoadError(`Could not load ${arozFile.filename}: ${mediaError}`);
          return false;
        }
        await waitForExcalidrawLayout(apiInstance);

        const label = arozFile.filename || arozFile.filepath;
        if (isMarkdownPath(label)) {
          loadMarkdownDocument(
            apiInstance,
            { name: arozFile.filename, markdown: text, fileHandle: null },
            { replace: true },
          );
        } else {
          const scene = sceneFromExcalidrawJson(text);
          applyScene(apiInstance, scene);
        }
        setLoadedFile(label);
        if (!isMarkdownPath(label)) {
          setLoadedBoardPath(
            cwmRelativeFromArozFilepath(arozFile.filepath, filesDirName(filesCtxRef.current)),
          );
        }
        return true;
      } catch (error) {
        console.error("[joshu-excalidraw] failed to load from ArozOS media", arozFile, error);
        setLoadError(`Failed to load ${arozFile.filename}`);
        return false;
      } finally {
        setLoadingFile(false);
      }
    },
    [applyScene],
  );

  const attemptStartupLoad = useCallback(async () => {
    const apiInstance = apiRef.current;
    if (!apiInstance) return;

    const arozFile = pendingArozFile ?? loadArozInputFiles()?.[0] ?? null;
    if (arozFile) {
      const loadKey = `aroz:${arozFile.filepath}`;
      if (startupLoadKeyRef.current === loadKey) return;
      startupLoadKeyRef.current = loadKey;
      await loadFileFromArozMedia(apiInstance, arozFile);
      return;
    }

    if (!bootReadyRef.current) return;

    const ctx = filesCtxRef.current;
    const requestedPath = pendingFile ?? parseRequestedFilePath(ctx);
    if (requestedPath) {
      const loadKey = `joshu:${requestedPath}`;
      if (startupLoadKeyRef.current === loadKey) return;
      startupLoadKeyRef.current = loadKey;
      await loadFileFromJoshu(apiInstance, requestedPath);
      return;
    }

    if (fileOpenIntent || hasFileOpenHash()) {
      setLoadError("Could not open the requested file from ArozOS (missing or invalid URL hash).");
      return;
    }

    const today = todayPlanRelativePath();
    const loadKey = `today:${today}`;
    if (startupLoadKeyRef.current === loadKey) return;
    startupLoadKeyRef.current = loadKey;

    const loaded = await loadFileFromJoshu(apiInstance, today);
    if (!loaded) {
      const saved = loadInitialData() as ExcalidrawFile | null;
      if (saved && Array.isArray(saved.elements) && saved.elements.length > 0) {
        applyScene(apiInstance, sceneFromExcalidrawJson(JSON.stringify(saved)));
        setLoadError(null);
      } else {
        setLoadError(`No diagram yet. Ask jChat to build today's time block, or Import a .excalidraw file.`);
      }
    }
  }, [pendingArozFile, pendingFile, fileOpenIntent, loadFileFromArozMedia, loadFileFromJoshu, applyScene]);

  attemptStartupLoadRef.current = attemptStartupLoad;

  useEffect(() => {
    void attemptStartupLoad();
  }, [attemptStartupLoad, bootReady, pendingArozFile, pendingFile]);

  const handleExcalidrawApi = useCallback(
    (nextApi: ExcalidrawImperativeAPI | null) => {
      if (!nextApi) return;
      apiRef.current = nextApi;
      setApi(nextApi);
      void attemptStartupLoad();
    },
    [attemptStartupLoad],
  );

  const saveScene = useCallback(() => {
    if (!api) return;

    const scene = serializeAsJSON(
      api.getSceneElements(),
      api.getAppState(),
      api.getFiles(),
      "local",
    );
    window.localStorage.setItem(STORAGE_KEY, scene);
  }, [api]);

  const exportScene = useCallback(() => {
    if (!api) return;

    const scene = serializeAsJSON(
      api.getSceneElements(),
      api.getAppState(),
      api.getFiles(),
      "local",
    );
    const name = loadedFile?.split("/").pop() ?? "joshu-drawing.excalidraw";
    downloadFile(scene, name);
  }, [api, loadedFile]);

  const handleOpenMarkdownFile = useCallback(async () => {
    if (!api) return;
    try {
      const file = await openMarkdownFile();
      if (file) {
        loadMarkdownDocument(api, file);
        setLoadedFile(file.name);
        setLoadedBoardPath(null);
        setLoadError(null);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to open markdown file";
      if ((error as { name?: string })?.name !== "AbortError") {
        setLoadError(message);
      }
    }
  }, [api]);

  const handleMarkdownDropCapture = useCallback(
    async (event: React.DragEvent<HTMLElement>) => {
      const file = Array.from(event.dataTransfer.files).find(isMarkdownFile);
      if (!file || !api) return;

      event.preventDefault();
      event.stopPropagation();

      try {
        const markdownFile = await readMarkdownFile(file);
        loadMarkdownDocument(api, markdownFile);
        setLoadedFile(markdownFile.name);
        setLoadedBoardPath(null);
        setLoadError(null);
      } catch (error) {
        const message = error instanceof Error ? error.message : "Failed to import markdown file";
        setLoadError(message);
      }
    },
    [api],
  );

  /**
   * A file that the owner drops on the canvas becomes a media card: the box takes the file, and
   * the window draws the new media card at the place of the drop. A whiteboard file and a
   * library stay with Excalidraw. The box says why when it refuses a file.
   */
  const handleMediaDropCapture = useCallback(
    (event: React.DragEvent<HTMLElement>) => {
      const dropped = Array.from(event.dataTransfer.files).filter(
        (file) => !isMarkdownFile(file) && !isExcalidrawFileName(file.name),
      );
      const controller = cwmRef.current;
      // A canvas that is not a whiteboard in the files of the owner has no media folder. There
      // the drop stays with Excalidraw, as before.
      const boardPath = controller?.eligiblePath;
      if (dropped.length === 0 || !api || !controller || !boardPath) return;

      event.preventDefault();
      event.stopPropagation();
      const point = clientToScenePoint(event, api.getAppState());
      void (async () => {
        const refused: string[] = [];
        for (const [index, file] of dropped.entries()) {
          // Files of one drop go next to each other, not on top of each other.
          const place = { x: point.x + index * 280, y: point.y };
          const result = await uploadMediaFile(controller.mediaApiBase, boardPath, file, place);
          if (!result.ok) refused.push(`${file.name}: ${result.reason}`);
        }
        if (refused.length < dropped.length) await controller.refresh().catch(() => undefined);
        if (refused.length > 0) {
          api.setToast({ message: refused.join("\n"), closable: true, duration: 10000 });
        }
      })();
    },
    [api],
  );

  const handleCanvasDropCapture = useCallback(
    (event: React.DragEvent<HTMLElement>) => {
      if (Array.from(event.dataTransfer.files).some(isMarkdownFile)) {
        void handleMarkdownDropCapture(event);
        return;
      }
      handleMediaDropCapture(event);
    },
    [handleMarkdownDropCapture, handleMediaDropCapture],
  );

  /**
   * A double-click on a media card opens the media viewer. The wrapper takes the double-click
   * before Excalidraw, which would start its crop tool on an image. One click stays a selection.
   */
  const handleCanvasDoubleClickCapture = useCallback(
    (event: React.MouseEvent<HTMLElement>) => {
      if (!api) return;
      if ((event.target as HTMLElement).closest?.("[data-media-viewer]")) return;
      const mediaId = mediaCardAtPoint(
        api.getSceneElements(),
        clientToScenePoint(event, api.getAppState()),
      );
      if (!mediaId) return;
      event.preventDefault();
      event.stopPropagation();
      setOpenMediaId(mediaId);
    },
    [api],
  );

  const handleMarkdownDragOverCapture = useCallback((event: React.DragEvent<HTMLElement>) => {
    if (Array.from(event.dataTransfer.items).some((item) => item.kind === "file")) {
      event.preventDefault();
    }
  }, []);

  const importScene = useCallback(
    async (event: React.ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      event.target.value = "";
      if (!file || !api) return;

      try {
        if (isMarkdownFile(file)) {
          const markdownFile = await readMarkdownFile(file);
          loadMarkdownDocument(api, markdownFile);
          setLoadedFile(markdownFile.name);
          setLoadedBoardPath(null);
          setLoadError(null);
          return;
        }

        const text = await file.text();
        const scene = sceneFromExcalidrawJson(text);
        applyScene(api, scene);
        window.localStorage.setItem(STORAGE_KEY, text);
        setLoadedFile(file.name);
        setLoadedBoardPath(null);
        setLoadError(null);
      } catch (error) {
        console.error("[joshu-excalidraw] failed to import scene", error);
        setLoadError("Import failed — invalid .excalidraw file");
      }
    },
    [api, applyScene],
  );

  const openTodayPlan = useCallback(() => {
    const apiInstance = apiRef.current;
    if (!apiInstance) return;
    startupLoadKeyRef.current = null;
    void loadFileFromJoshu(apiInstance, todayPlanRelativePath());
  }, [loadFileFromJoshu]);

  const statusLine = useMemo(() => {
    if (loadedFile) return `Loaded: ${loadedFile}`;
    if (loadingFile) return `Loading ${pendingArozFile?.filename ?? "file"}…`;
    if (loadError) return loadError;
    if (!api) return "Waiting for canvas…";
    if (window.location.hash.length > 1 && !pendingArozFile) {
      return "File open requested — could not parse ArozOS hash.";
    }
    return "Time-block diagrams load from Planning/ automatically.";
  }, [loadedFile, loadingFile, loadError, api, pendingArozFile]);

  const cwm = useCwmWorkspace(api, loadedBoardPath, loadedFile, JOSHU_API);
  cwmRef.current = cwm;
  const pointer = useJoshuPointer({
    api,
    workspace: cwm.workspace,
    onDeicticContext: cwm.setDeicticContext,
  });
  const chatSession = useAppAgentChatSession({
    appId: WHITEBOARD_MANIFEST.id,
    scope: cwm.eligiblePath ?? "no-eligible-board",
    apiBase: JOSHU_API,
  });
  const [sessionPrompt, setSessionPrompt] = useState<{
    scope: string;
    request: JoshuProgrammaticPromptRequest;
  } | null>(null);
  const whiteboardGuiActions = useMemo(
    () => createWhiteboardGuiActions(whiteboardGuiRef),
    [],
  );
  const openBoardForAgent = useCallback(
    async (path: string) => {
      const apiInstance = apiRef.current;
      if (!apiInstance) return false;
      startupLoadKeyRef.current = null;
      return loadFileFromJoshu(apiInstance, path);
    },
    [loadFileFromJoshu],
  );
  whiteboardGuiRef.current = createWhiteboardAgentBridge(cwm, openBoardForAgent);

  const syncVoiceSurface = useCallback(() => {
    voiceSessionRef.current?.client.updateSurface({
      appId: WHITEBOARD_MANIFEST.id,
      threadId: chatSession.threadId,
      guiSnapshot: whiteboardGuiRef.current?.getGuiSnapshot() ?? {},
    });
  }, [chatSession.threadId]);
  voiceSyncNowRef.current = syncVoiceSurface;

  const handleVoiceAppAction = useCallback(
    (event: { appId: string; action: string; args?: Record<string, unknown> }) => {
      if (event.appId !== WHITEBOARD_MANIFEST.id) return;
      const handler = whiteboardGuiActions.find((action) => action.name === event.action);
      if (!handler) return;
      void Promise.resolve(handler.handler(event.args ?? {})).catch((error) => {
        setVoiceError(error instanceof Error ? error.message : "Whiteboard voice action failed");
      });
    },
    [whiteboardGuiActions],
  );

  const handleFinalVoiceTranscript = useCallback(
    (text: string, finalizedAt: number) => {
      const aligned = pointer.alignTranscript(text, finalizedAt);
      if (aligned) voiceSyncNowRef.current?.();
    },
    [pointer.alignTranscript],
  );

  useEffect(() => {
    let cancelled = false;
    void fetchWhiteboardVoiceStatus(VOICE_API).then((status) => {
      if (!cancelled) setVoiceAvailable(Boolean(status.available));
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // When Hermes queues ok:true but browser coercion/apply fails, surface it — silent
  // console.error alone looks like "blank board" to the user.
  useEffect(() => {
    const onGuiActionError = (event: Event) => {
      const detail = (event as CustomEvent<{ action?: string; message?: string }>).detail;
      const action = detail?.action ?? "guiAction";
      const message = detail?.message ?? "unknown error";
      setLoadError(`Board action failed (${action}): ${message}`);
    };
    window.addEventListener("joshu-app-gui-action-error", onGuiActionError);
    return () => window.removeEventListener("joshu-app-gui-action-error", onGuiActionError);
  }, []);

  useEffect(() => {
    if (!voiceOn || !voiceAvailable) {
      void voiceSessionRef.current?.stop();
      voiceSessionRef.current = null;
      if (!voiceOn) setVoiceState("idle");
      return;
    }

    let cancelled = false;
    setVoiceError(null);
    setVoiceTranscript("");
    setVoiceAssistant("");
    setVoiceState("connecting");

    void (async () => {
      try {
        const session = await startWhiteboardVoiceSession({
          voiceApiBase: VOICE_API,
          sessionId: `jwhiteboard:${cwm.eligiblePath ?? "default"}`,
          chatSessionId: chatSession.threadId,
          surface: {
            appId: WHITEBOARD_MANIFEST.id,
            threadId: chatSession.threadId,
            guiSnapshot: whiteboardGuiRef.current?.getGuiSnapshot() ?? {},
          },
          onState: setVoiceState,
          onUserTranscript: (text, partial) => {
            setVoiceTranscript(text);
            if (!partial) handleFinalVoiceTranscript(text, Date.now());
          },
          onAssistantDelta: (delta) => setVoiceAssistant((current) => current + delta),
          onAssistantDone: setVoiceAssistant,
          onThinkJobStart: () => setVoiceAssistant(""),
          onBargeIn: () => setVoiceAssistant(""),
          onAppAction: handleVoiceAppAction,
          onError: setVoiceError,
        });
        if (cancelled) {
          await session.stop();
          return;
        }

        const syncTimer = window.setInterval(syncVoiceSurface, 2_000);
        const stopSession = session.stop.bind(session);
        voiceSessionRef.current = {
          client: session.client,
          stop: async () => {
            window.clearInterval(syncTimer);
            await stopSession();
          },
        };
        syncVoiceSurface();
      } catch (error) {
        if (!cancelled) {
          setVoiceState("error");
          setVoiceError(
            `Voice connection failed: ${error instanceof Error ? error.message : "unknown error"}`,
          );
        }
      }
    })();

    return () => {
      cancelled = true;
      void voiceSessionRef.current?.stop();
      voiceSessionRef.current = null;
    };
  }, [
    chatSession.threadId,
    cwm.eligiblePath,
    handleFinalVoiceTranscript,
    handleVoiceAppAction,
    syncVoiceSurface,
    voiceAvailable,
    voiceOn,
  ]);

  const startSession = useCallback(() => {
    if (cwm.status.kind !== "ready" || !cwm.eligiblePath) return;
    setSessionPrompt({
      scope: cwm.eligiblePath,
      request: {
        id: `whiteboard-start-${crypto.randomUUID()}`,
        text: START_SESSION_PROMPT,
      },
    });
  }, [cwm.eligiblePath, cwm.status.kind]);

  const openMedia = useMemo(() => {
    if (!openMediaId || !cwm.eligiblePath) return null;
    const item = cwm.workspace?.objects[openMediaId];
    // An element can outlive its item, for example after an undo. The media viewer then says
    // that the media card is no longer on the whiteboard.
    const card: MediaViewerCard = {
      id: openMediaId,
      mediaKind: item?.media?.mediaKind ?? "picture",
      description: item?.body || item?.title || "",
      fileName: item?.media?.file ?? openMediaId,
      ...(item?.media?.durationSeconds === undefined ? {} : { durationSeconds: item.media.durationSeconds }),
    };
    return {
      card,
      fileUrl: mediaFileUrl(cwm.mediaApiBase, cwm.eligiblePath, openMediaId),
      downloadUrl: mediaFileUrl(cwm.mediaApiBase, cwm.eligiblePath, openMediaId, true),
    };
  }, [cwm.eligiblePath, cwm.mediaApiBase, cwm.workspace, openMediaId]);

  const onLinkOpen = useCallback(
    (
      element: { link?: string | null },
      event: { preventDefault?: () => void },
    ) => {
      const link = element.link;
      if (!link) return;

      if (link.startsWith("http://") || link.startsWith("https://")) {
        return;
      }

      event.preventDefault?.();
      const mediaId = mediaCardIdOfLink(link);
      if (mediaId) {
        setOpenMediaId(mediaId);
        return;
      }
      const rel = joshuLinkToRelative(link);
      if (rel) {
        openJoshuTarget(rel, filesCtx);
        return;
      }

      console.warn("[joshu-excalidraw] unsupported link", link);
    },
    [filesCtx],
  );

  return (
    <main className="excalidraw-app">
      <header className="excalidraw-toolbar">
        <div>
          <h1>jWhiteboard</h1>
          <p>{statusLine}</p>
          {(voiceOn || pointer.latestResolution) && (
            <div className="whiteboard-live-feedback" aria-live="polite">
              {voiceOn && (
                <span>
                  Voice · {voiceState}
                  {voiceTranscript ? ` · “${voiceTranscript.slice(0, 96)}”` : ""}
                  {!voiceTranscript && voiceAssistant
                    ? ` · ${voiceAssistant.slice(0, 96)}`
                    : ""}
                  {voiceError ? ` · ${voiceError}` : ""}
                </span>
              )}
              {pointer.latestResolution && (
                <span>
                  Pointer · {pointer.latestResolution.method} ·{" "}
                  {pointer.latestResolution.candidateElementIds.length} target
                  {pointer.latestResolution.candidateElementIds.length === 1 ? "" : "s"} ·{" "}
                  {Math.round(pointer.latestResolution.confidence * 100)}%
                  {pointer.latestResolution.groundingRequired ? " · confirm target" : ""}
                </span>
              )}
            </div>
          )}
        </div>
        <div className="excalidraw-actions">
          <button
            type="button"
            className={pointer.enabled ? "is-active" : undefined}
            aria-pressed={pointer.enabled}
            onClick={() => pointer.setEnabled((enabled) => !enabled)}
            disabled={!api}
          >
            Joshu Pointer
          </button>
          <button
            type="button"
            onClick={startSession}
            disabled={cwm.status.kind !== "ready"}
          >
            Start Session
          </button>
          <button type="button" onClick={createNewBoard} disabled={!api || creatingBoard}>
            {creatingBoard ? "Creating…" : "New Board"}
          </button>
          <button type="button" onClick={openTodayPlan} disabled={!api}>
            Open today&apos;s plan
          </button>
          <button type="button" onClick={handleOpenMarkdownFile} disabled={!api}>
            Open Markdown
          </button>
          <button type="button" onClick={saveScene} disabled={!api}>
            Save Local
          </button>
          <button type="button" onClick={exportScene} disabled={!api}>
            Export
          </button>
          <label className="import-button">
            Import
            <input
              type="file"
              accept=".excalidraw,.md,.markdown,.mdown,.mkdn,application/json,text/markdown"
              onChange={importScene}
              disabled={!api}
            />
          </label>
        </div>
      </header>

      <div className="excalidraw-workspace">
        <section
          ref={canvasWrapperRef}
          className="excalidraw-canvas"
          aria-label="Excalidraw canvas"
          onDropCapture={handleCanvasDropCapture}
          onDoubleClickCapture={handleCanvasDoubleClickCapture}
          onDragOverCapture={handleMarkdownDragOverCapture}
          onPointerDownCapture={pointer.handlePointerDownCapture}
          onPointerMoveCapture={pointer.handlePointerMoveCapture}
          onPointerUpCapture={pointer.handlePointerUpCapture}
          onPointerCancelCapture={pointer.handlePointerCancelCapture}
        >
          <Excalidraw
            onExcalidrawAPI={handleExcalidrawApi}
            initialData={initialData}
            onLinkOpen={onLinkOpen}
          />
          <JoshuPointerOverlay
            api={api}
            containerRef={canvasWrapperRef}
            activeTrace={pointer.activeTrace}
            fadingTraces={pointer.fadingTraces}
            resolution={pointer.latestResolution}
            workspace={cwm.workspace ? { ...cwm.workspace, focus: cwm.focus } : null}
          />
        </section>
        <CwmPanels cwm={cwm} />
      </div>
      {openMedia && (
        <MediaViewer
          card={openMedia.card}
          fileUrl={openMedia.fileUrl}
          downloadUrl={openMedia.downloadUrl}
          onClose={() => setOpenMediaId(null)}
        />
      )}
      <JoshuEmbeddedAppAgent
        manifest={WHITEBOARD_MANIFEST}
        threadId={chatSession.threadId}
        apiBase={JOSHU_API}
        guiRef={whiteboardGuiRef}
        guiReadableDescription="Bounded Curatorial Whiteboard snapshot: current viewport, selection (a selected media card has its id, its kind, and its description), semantic focus, pending proposal, opening brief, and a capped scene preview."
        guiActions={whiteboardGuiActions}
        chatTitle="Whiteboard curator"
        chatEmptyText="Start a grounded curatorial session for this board."
        onNewChat={chatSession.startNewChat}
        voice={{
          available: voiceAvailable,
          active: voiceOn,
          onToggle: () => setVoiceOn((enabled) => !enabled),
          title: voiceOn ? `Voice · ${voiceState}` : "Turn voice on",
        }}
        promptRequest={
          sessionPrompt?.scope === cwm.eligiblePath ? sessionPrompt.request : null
        }
      />
    </main>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
