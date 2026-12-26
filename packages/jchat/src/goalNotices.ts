/**
 * Results of earlier requests that the companion finished in the background (goal notices).
 *
 * Hermes does not save a goal notice in the chat, so the window keeps each notice in the browser
 * (the same key as the first jChat, so old notices carry over). The window confirms a notice to the
 * box only after it is saved here, shows the saved notices again after a reload, and passes each
 * notice once with the next message, so the companion knows what the owner saw.
 */

import type { ChatMessage } from "./chatStore";

export type GoalNotice = {
  id: string;
  text: string;
  told?: boolean;
  /** A question or a nudge of a task. It stays only while the box says that it waits on the owner. */
  question?: boolean;
  /** When the window got the notice, in seconds on the clock of the box. Missing on a notice from before 2026-12-18. */
  at?: number;
};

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
      .map((item) => ({ id: item.id, text: item.text, told: item.told === true, ...(item.question === true ? { question: true } : {}), ...(typeof item.at === "number" ? { at: item.at } : {}) }));
  } catch {
    return [];
  }
}

function save(storage: NoticeStorage, sessionId: string, notices: GoalNotice[]): void {
  storage.setItem(noticeStorageKey(sessionId), JSON.stringify(notices.slice(-NOTICE_KEEP)));
}

/** Saves one notice. Returns false when the browser cannot save it; then the window does not confirm it. */
export function rememberNotice(storage: NoticeStorage | null, sessionId: string, notice: Pick<GoalNotice, "id" | "text" | "question" | "at">): boolean {
  if (!storage) return false;
  try {
    const saved = loadNotices(storage, sessionId);
    // A notice that the box sends again keeps its place in the chat.
    const at = saved.find((item) => item.id === notice.id)?.at ?? notice.at;
    const others = saved.filter((item) => item.id !== notice.id);
    save(storage, sessionId, [...others, { id: notice.id, text: notice.text, told: false, ...(notice.question ? { question: true } : {}), ...(at === undefined ? {} : { at }) }]);
    return true;
  } catch {
    return false;
  }
}

/** Removes the saved questions that do not wait on the owner anymore. `open` has the ids that the box named. */
export function dropSettledQuestions(storage: NoticeStorage | null, sessionId: string, open: string[]): void {
  if (!storage) return;
  try {
    const saved = loadNotices(storage, sessionId);
    const left = saved.filter((item) => !item.question || open.includes(item.id));
    if (left.length < saved.length) save(storage, sessionId, left);
  } catch {
    /* the next poll tries again */
  }
}

/** Gives each saved notice with no time the time `at`, so that the next messages of the owner come under it. */
export function timeOldNotices(storage: NoticeStorage | null, sessionId: string, at: number): GoalNotice[] {
  const saved = loadNotices(storage, sessionId);
  if (!storage || saved.every((item) => item.at !== undefined)) return saved;
  const timed = saved.map((item) => ({ ...item, at: item.at ?? at }));
  try {
    save(storage, sessionId, timed);
  } catch {
    /* the next open of the chat tries again */
  }
  return timed;
}

/** A notice as a message of the chat. */
export function noticeMessage(notice: Pick<GoalNotice, "id" | "text" | "question" | "at">): ChatMessage {
  return { id: notice.id, role: "assistant", parts: [{ type: "text", text: notice.text }], status: "done", notice: true, question: notice.question, createdAt: notice.at };
}

/**
 * The messages of the chat with each notice where it arrived: before the first message that the owner sent after it.
 * So a notice never splits a message of the owner from its answer. A notice with no time stays under the chat.
 */
export function placeNotices(messages: ChatMessage[], notices: ChatMessage[]): ChatMessage[] {
  if (notices.length === 0) return messages;
  const before = new Map<number, ChatMessage[]>();
  for (const notice of notices) {
    const at = notice.createdAt;
    const next = at === undefined ? -1 : messages.findIndex((m) => m.role === "user" && m.createdAt !== undefined && m.createdAt > at);
    const index = next < 0 ? messages.length : next;
    before.set(index, [...(before.get(index) ?? []), notice]);
  }
  return [...messages.flatMap((message, index) => [...(before.get(index) ?? []), message]), ...(before.get(messages.length) ?? [])];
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
