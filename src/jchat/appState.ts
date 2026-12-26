/**
 * The app state of a jChat message (change office-companion-edits, design decision 2).
 *
 * The panel of a desktop app uses the chat of jChat. Each of its messages names the app, the open file, and
 * what the owner sees there. The relay gives this state to the companion in `api_text`, and the index of
 * jChat sessions keeps the file, so that the panel finds the last chat of a file.
 */

/** The file of a chat in the panel of a desktop app. */
export interface JChatAppFile {
  /** The id in joshu.app.json, for example "office-app". */
  id: string;
  /** Names the file for the app. The relay only compares it. */
  scope: string;
  /** The name of the file, for the list of past chats. */
  label: string;
}

export interface JChatAppState extends JChatAppFile {
  /** What the owner sees in the app at the moment of the message. */
  state: Record<string, unknown>;
}

const MAX_CHARS = 1_000;

function text(value: unknown): string {
  return typeof value === "string" ? value.trim().slice(0, MAX_CHARS) : "";
}

/** Field `app` of a frame of the browser, or null when the message comes from jChat itself. */
export function appStateOfFrame(frame: Record<string, unknown>): JChatAppState | null {
  const raw = (frame.app && typeof frame.app === "object" ? frame.app : {}) as Record<string, unknown>;
  const id = text(raw.id);
  const scope = text(raw.scope);
  if (!id || !scope) return null;
  const state = raw.state && typeof raw.state === "object" && !Array.isArray(raw.state) ? (raw.state as Record<string, unknown>) : {};
  return { id, scope, label: text(raw.label), state };
}
