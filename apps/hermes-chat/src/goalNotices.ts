/**
 * Results of earlier requests that the companion finished in the background (goal notices).
 *
 * Hermes does not save a goal notice in the chat, so the window keeps each notice in the browser
 * (the same key as the first jChat, so old notices carry over). The window confirms a notice to the
 * box only after it is saved here, shows the saved notices again after a reload, and passes each
 * notice once with the next message, so the companion knows what the owner saw.
 */

export type GoalNotice = { id: string; text: string; told?: boolean };

export type NoticeStorage = Pick<Storage, "getItem" | "setItem">;

/** At most this many notices are kept for one chat. */
export const NOTICE_KEEP = 50;
/** At most this many notices go with one message, each cut to NOTICE_TEXT_MAX characters. */
export const NOTICE_SEND_MAX = 5;
export const NOTICE_TEXT_MAX = 4000;

export function noticeSessionKey(sessionId: string): string {
  return `joshu-hermes-chat:${sessionId}`;
}

export function noticeStorageKey(sessionId: string): string {
  return `joshu:realtime-goals:${noticeSessionKey(sessionId)}`;
}

/** The saved notices of a chat; an empty list when the storage is missing or broken. */
export function loadNotices(storage: NoticeStorage | null, sessionId: string): GoalNotice[] {
  if (!storage) return [];
  try {
    const raw = JSON.parse(storage.getItem(noticeStorageKey(sessionId)) ?? "[]") as unknown;
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((item): item is GoalNotice => Boolean(item && typeof item.id === "string" && item.id && typeof item.text === "string" && item.text))
      .map((item) => ({ id: item.id, text: item.text, told: item.told === true }));
  } catch {
    return [];
  }
}

function save(storage: NoticeStorage, sessionId: string, notices: GoalNotice[]): void {
  storage.setItem(noticeStorageKey(sessionId), JSON.stringify(notices.slice(-NOTICE_KEEP)));
}

/** Saves one notice. Returns false when the browser cannot save it; then the window does not confirm it. */
export function rememberNotice(storage: NoticeStorage | null, sessionId: string, notice: { id: string; text: string }): boolean {
  if (!storage) return false;
  try {
    const current = loadNotices(storage, sessionId).filter((item) => item.id !== notice.id);
    save(storage, sessionId, [...current, { id: notice.id, text: notice.text, told: false }]);
    return true;
  } catch {
    return false;
  }
}

/** The notices that the companion has not seen yet, for the next message. */
export function untoldNotices(storage: NoticeStorage | null, sessionId: string): GoalNotice[] {
  return loadNotices(storage, sessionId)
    .filter((item) => !item.told)
    .slice(-NOTICE_SEND_MAX)
    .map((item) => ({ ...item, text: item.text.slice(0, NOTICE_TEXT_MAX) }));
}

/** Marks notices as passed to the companion, after the message that carried them was accepted. */
export function markNoticesTold(storage: NoticeStorage | null, sessionId: string, ids: string[]): void {
  if (!storage || ids.length === 0) return;
  try {
    const told = new Set(ids);
    save(storage, sessionId, loadNotices(storage, sessionId).map((item) => (told.has(item.id) ? { ...item, told: true } : item)));
  } catch {
    /* the notice goes with the next message again */
  }
}

/** The browser storage, or null when the browser refuses it (private mode, blocked site data). */
export function browserNoticeStorage(): NoticeStorage | null {
  try {
    return typeof window !== "undefined" && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}
