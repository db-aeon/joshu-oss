/**
 * The whiteboard view: one whiteboard and its media cards on a phone, with no editing tools
 * (change media-studio-board, D11). The page reads the drawing and the items in one request,
 * draws the media cards and the storyboard rows that have no element in memory, and opens the
 * media viewer on a tap. The page writes nothing: it has no save, no upload, and no transaction.
 */
import "@joshu/design-system/box-ui/tokens.css";
import "./media/mediaViewer.css";
import "./view.css";

import { Excalidraw, restoreElements } from "@excalidraw/excalidraw";
import type { BinaryFileData, BinaryFiles, ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import type { ExcalidrawElement } from "@excalidraw/element/types";
import type { CwmWorkspace } from "@joshu/whiteboard-cwm";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";

import { resolveCwmApiBase } from "./cwm/apiClient";
import { mediaCardAtPoint, mediaCardIdOfLink } from "./cwm/mediaMaterializer";
import {
  browserThumbnailLoader,
  clientToScenePoint,
  drawMediaItems,
  mediaFileUrl,
  resolveMediaApiBase,
} from "./cwm/mediaSync";
import { MediaViewer, type MediaViewerCard } from "./media/MediaViewer";
import { parseViewRequest, viewDataUrl, viewErrorMessage, type ViewData } from "./view/viewModel";

const MEDIA_API = resolveMediaApiBase(resolveCwmApiBase());
/** A touch that moves less than this, in points, and ends in this time is a tap. */
const TAP_MAX_MOVE = 8;
const TAP_MAX_MS = 600;

type LoadState =
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly message: string }
  | {
      readonly kind: "ready";
      readonly name: string;
      readonly workspace: CwmWorkspace;
      readonly elements: readonly ExcalidrawElement[];
      readonly files: readonly BinaryFileData[];
    };

async function loadWhiteboard(boardPath: string, signal: AbortSignal): Promise<LoadState> {
  const response = await fetch(viewDataUrl(MEDIA_API, boardPath), { signal });
  if (!response.ok) return { kind: "error", message: viewErrorMessage(response.status) };
  const data = (await response.json()) as ViewData;
  const scene = (data.scene ?? {}) as { elements?: unknown; files?: BinaryFiles };
  const saved = restoreElements((Array.isArray(scene.elements) ? scene.elements : []) as ExcalidrawElement[], null);
  // The same drawing code as jWhiteboard, in memory: a media card that the companion added with
  // no window open has no element in the whiteboard file yet.
  const drawn = await drawMediaItems({
    getElements: () => saved,
    workspace: data.workspace,
    loadThumbnail: browserThumbnailLoader(MEDIA_API, boardPath),
  });
  return {
    kind: "ready",
    name: data.name,
    workspace: data.workspace,
    elements: drawn.elements,
    files: [...Object.values(scene.files ?? {}), ...(drawn.files as unknown as BinaryFileData[])],
  };
}

function WhiteboardView() {
  const request = useMemo(() => parseViewRequest(window.location.search), []);
  const [state, setState] = useState<LoadState>({ kind: "loading" });
  const [api, setApi] = useState<ExcalidrawImperativeAPI | null>(null);
  const [openMediaId, setOpenMediaId] = useState<string | null>(request.open);
  const touchRef = useRef<{ x: number; y: number; at: number } | null>(null);

  useEffect(() => {
    if (!request.path) {
      setState({ kind: "error", message: viewErrorMessage(404) });
      return;
    }
    const controller = new AbortController();
    loadWhiteboard(request.path, controller.signal)
      .then((next) => {
        if (controller.signal.aborted) return;
        setState(next);
        if (next.kind === "ready") document.title = next.name;
      })
      .catch(() => {
        if (!controller.signal.aborted) setState({ kind: "error", message: viewErrorMessage(0) });
      });
    return () => controller.abort();
  }, [request.path]);

  // Show the whole whiteboard at the size of the screen, at the first look and after a turn of the phone.
  useEffect(() => {
    if (!api || state.kind !== "ready") return;
    const fit = () => {
      const live = api.getSceneElements();
      if (live.length > 0) api.scrollToContent(live, { fitToViewport: true, viewportZoomFactor: 0.94, animate: false });
    };
    api.addFiles([...state.files]);
    const frame = requestAnimationFrame(fit);
    window.addEventListener("resize", fit);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", fit);
    };
  }, [api, state]);

  const onPointerDownCapture = useCallback((event: React.PointerEvent<HTMLElement>) => {
    touchRef.current = event.isPrimary ? { x: event.clientX, y: event.clientY, at: Date.now() } : null;
  }, []);

  // A tap on a media card opens the media viewer. A drag moves the view, and a pinch zooms.
  const onPointerUpCapture = useCallback(
    (event: React.PointerEvent<HTMLElement>) => {
      const start = touchRef.current;
      touchRef.current = null;
      if (!api || !start || !event.isPrimary) return;
      const moved = Math.hypot(event.clientX - start.x, event.clientY - start.y);
      if (moved > TAP_MAX_MOVE || Date.now() - start.at > TAP_MAX_MS) return;
      const mediaId = mediaCardAtPoint(api.getSceneElements(), clientToScenePoint(event, api.getAppState()));
      if (mediaId) setOpenMediaId(mediaId);
    },
    [api],
  );

  // Excalidraw follows the link of an element in view mode. The link of a media card is not an
  // address of a page, so the page takes it and opens the media viewer.
  const onLinkOpen = useCallback(
    (element: { link?: string | null }, event: { preventDefault?: () => void }) => {
      const mediaId = mediaCardIdOfLink(element.link);
      if (!mediaId) return;
      event.preventDefault?.();
      setOpenMediaId(mediaId);
    },
    [],
  );

  const openMedia = useMemo(() => {
    if (!openMediaId || !request.path || state.kind !== "ready") return null;
    const item = state.workspace.objects[openMediaId];
    const card: MediaViewerCard = {
      id: openMediaId,
      mediaKind: item?.media?.mediaKind ?? "picture",
      description: item?.body || item?.title || "",
      fileName: item?.media?.file ?? openMediaId,
      ...(item?.media?.durationSeconds === undefined ? {} : { durationSeconds: item.media.durationSeconds }),
    };
    return {
      card,
      fileUrl: mediaFileUrl(MEDIA_API, request.path, openMediaId),
      downloadUrl: mediaFileUrl(MEDIA_API, request.path, openMediaId, true),
    };
  }, [openMediaId, request.path, state]);

  if (state.kind !== "ready") {
    return (
      <main className="whiteboard-view">
        <p className={`whiteboard-view-note${state.kind === "error" ? " is-error" : ""}`} role={state.kind === "error" ? "alert" : "status"}>
          {state.kind === "error" ? state.message : "Opening the whiteboard…"}
        </p>
      </main>
    );
  }

  return (
    <main className="whiteboard-view">
      <header className="whiteboard-view-header">
        <h1>{state.name}</h1>
      </header>
      <section
        className="whiteboard-view-canvas"
        aria-label="Whiteboard"
        onPointerDownCapture={onPointerDownCapture}
        onPointerUpCapture={onPointerUpCapture}
      >
        <Excalidraw
          onExcalidrawAPI={setApi}
          initialData={{ elements: state.elements, appState: { viewBackgroundColor: "#ffffff" }, scrollToContent: true }}
          viewModeEnabled
          zenModeEnabled
          onLinkOpen={onLinkOpen}
          UIOptions={{ canvasActions: { loadScene: false, saveToActiveFile: false, export: false, saveAsImage: false, clearCanvas: false, changeViewBackgroundColor: false, toggleTheme: false } }}
        />
      </section>
      {openMedia && (
        <MediaViewer
          card={openMedia.card}
          fileUrl={openMedia.fileUrl}
          downloadUrl={openMedia.downloadUrl}
          onClose={() => setOpenMediaId(null)}
        />
      )}
    </main>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <WhiteboardView />
  </React.StrictMode>,
);
