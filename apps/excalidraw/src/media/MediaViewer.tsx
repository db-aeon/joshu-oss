/**
 * The media viewer: the window that opens a media card. It shows a picture at full size, plays a
 * video or an audio file, and has the description, the id, and the download button. jWhiteboard
 * and the whiteboard view use this one component (change media-studio-board, D11).
 *
 * The styles are in mediaViewer.css. The page that uses the component imports the styles, so
 * that the component also loads in a Node test.
 */
import type { CwmMediaKind } from "@joshu/whiteboard-cwm";
import React, { useEffect, useRef, useState } from "react";

export interface MediaViewerCard {
  readonly id: string;
  readonly mediaKind: CwmMediaKind;
  readonly description: string;
  /** The name of the media file in the media folder. */
  readonly fileName: string;
  readonly durationSeconds?: number;
}

export type MediaFileState =
  | { readonly kind: "checking" }
  | { readonly kind: "ready" }
  /** The media file is not in the media folder. */
  | { readonly kind: "missing"; readonly file: string; readonly folder: string }
  | { readonly kind: "error"; readonly message: string };

/** Asks the box whether the media file of a media card is in the media folder. */
export type MediaFileCheck = (fileUrl: string, signal: AbortSignal) => Promise<MediaFileState>;

const KIND_LABEL: Readonly<Record<CwmMediaKind, string>> = {
  picture: "Picture",
  video: "Video",
  audio: "Audio",
};

/**
 * The check of a browser: ask for the first byte of the media file. The box answers HTTP 404
 * with the code MEDIA_FILE_MISSING, the file name, and the folder when the file is gone.
 */
export const checkMediaFile: MediaFileCheck = async (fileUrl, signal) => {
  try {
    const response = await fetch(fileUrl, { headers: { Range: "bytes=0-0" }, signal });
    if (response.ok) return { kind: "ready" };
    const body = (await response.json().catch(() => ({}))) as {
      code?: string;
      details?: { file?: string; folder?: string };
    };
    if (response.status === 404 && body.code === "MEDIA_FILE_MISSING") {
      return { kind: "missing", file: body.details?.file ?? "", folder: body.details?.folder ?? "" };
    }
    if (response.status === 404) {
      return { kind: "error", message: "This media card is no longer on the whiteboard." };
    }
    if (response.status === 401) {
      return { kind: "error", message: "Sign in to the desktop again to open this file." };
    }
    return { kind: "error", message: "The box could not open this file. Close this window and try again." };
  } catch (error) {
    if (signal.aborted) return { kind: "checking" };
    return { kind: "error", message: "The box did not answer. Check the connection and try again." };
  }
};

export interface MediaViewerViewProps {
  readonly card: MediaViewerCard;
  readonly fileUrl: string;
  readonly downloadUrl: string;
  readonly fileState: MediaFileState;
  readonly onClose: () => void;
}

function MediaBody({ card, fileUrl, fileState }: Pick<MediaViewerViewProps, "card" | "fileUrl" | "fileState">) {
  if (fileState.kind === "checking") {
    return (
      <p className="media-viewer-note" role="status">
        Opening the file…
      </p>
    );
  }
  if (fileState.kind === "missing") {
    return (
      <div className="media-viewer-note is-error" role="alert">
        <p>
          The media file <code>{fileState.file || card.fileName}</code> is not in the folder{" "}
          <code>{fileState.folder}</code>.
        </p>
        <p>Put the file back into the folder to open it here.</p>
      </div>
    );
  }
  if (fileState.kind === "error") {
    return (
      <p className="media-viewer-note is-error" role="alert">
        {fileState.message}
      </p>
    );
  }
  if (card.mediaKind === "picture") {
    return <img className="media-viewer-picture" src={fileUrl} alt={card.description} />;
  }
  if (card.mediaKind === "video") {
    return <video className="media-viewer-video" src={fileUrl} controls playsInline preload="metadata" />;
  }
  return <audio className="media-viewer-audio" src={fileUrl} controls preload="metadata" />;
}

/** The media viewer for a known state of the media file. It has no effects, so a test can render it. */
export function MediaViewerView({ card, fileUrl, downloadUrl, fileState, onClose }: MediaViewerViewProps) {
  const titleId = `media-viewer-title-${card.id}`;
  return (
    <div className="media-viewer-backdrop" data-media-viewer onClick={onClose}>
      <section
        className={`media-viewer is-${card.mediaKind}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(event) => event.stopPropagation()}
      >
        <header className="media-viewer-header">
          <h2 id={titleId}>
            {KIND_LABEL[card.mediaKind]} <code>{card.id}</code>
          </h2>
          <button type="button" className="media-viewer-close" onClick={onClose} autoFocus>
            Close
          </button>
        </header>
        <div className="media-viewer-stage">
          <MediaBody card={card} fileUrl={fileUrl} fileState={fileState} />
        </div>
        <footer className="media-viewer-footer">
          <p className="media-viewer-description">{card.description}</p>
          {fileState.kind === "ready" && (
            <a className="media-viewer-download" href={downloadUrl} download={card.fileName}>
              Download
            </a>
          )}
        </footer>
      </section>
    </div>
  );
}

export interface MediaViewerProps {
  readonly card: MediaViewerCard;
  readonly fileUrl: string;
  readonly downloadUrl: string;
  readonly onClose: () => void;
  readonly checkFile?: MediaFileCheck;
}

/** The media viewer of a page: it asks the box for the media file, and the Escape key closes it. */
export function MediaViewer({ card, fileUrl, downloadUrl, onClose, checkFile = checkMediaFile }: MediaViewerProps) {
  const [fileState, setFileState] = useState<MediaFileState>({ kind: "checking" });
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const controller = new AbortController();
    setFileState({ kind: "checking" });
    void checkFile(fileUrl, controller.signal).then((state) => {
      if (!controller.signal.aborted) setFileState(state);
    });
    return () => controller.abort();
  }, [checkFile, fileUrl]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      onCloseRef.current();
    };
    // In the capture phase, so that the canvas below does not take the key.
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  return (
    <MediaViewerView card={card} fileUrl={fileUrl} downloadUrl={downloadUrl} fileState={fileState} onClose={onClose} />
  );
}
