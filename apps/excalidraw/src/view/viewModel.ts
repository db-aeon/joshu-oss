/**
 * The parts of the whiteboard view that need no browser: the request of the page, the address of
 * its data, and the messages for the owner. The tests run in Node.
 */
import type { CwmWorkspace } from "@joshu/whiteboard-cwm";

/** The answer of `GET /api/excalidraw/view`. */
export interface ViewData {
  readonly path: string;
  readonly name: string;
  readonly scene: unknown;
  readonly workspace: CwmWorkspace;
}

export interface ViewRequest {
  /** The whiteboard of the link, or null when the link names none. */
  readonly path: string | null;
  /** The media card that the link opens, or null. */
  readonly open: string | null;
}

const MEDIA_CARD_ID = /^obj-\d{4,}$/;

/** Read the whiteboard and the media card from the query of a whiteboard link. */
export function parseViewRequest(search: string): ViewRequest {
  const params = new URLSearchParams(search);
  const path = (params.get("path") ?? "").trim();
  const open = (params.get("open") ?? "").trim();
  return { path: path || null, open: MEDIA_CARD_ID.test(open) ? open : null };
}

export function viewDataUrl(mediaApiBase: string, boardPath: string): string {
  return `${mediaApiBase}/view?${new URLSearchParams({ path: boardPath }).toString()}`;
}

/** What the page tells the owner when it cannot show the whiteboard. Status 0 stands for no answer. */
export function viewErrorMessage(status: number): string {
  if (status === 404 || status === 400) {
    return "This whiteboard does not exist. It was deleted, renamed, or moved. Ask your companion for a new link.";
  }
  if (status === 401 || status === 403) {
    return "Sign in to the desktop of your box, and then open the link again.";
  }
  if (status === 0) return "The box did not answer. Check the connection and open the link again.";
  return "The box could not open this whiteboard. Try again in a minute.";
}
