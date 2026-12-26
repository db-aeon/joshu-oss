/**
 * The saved rows of the open chat that the window has loaded (change jchat-fast-open, D2 and D4).
 *
 * The relay gives the rows a page at a time: the newest page first, and an older page for each cursor.
 * The window keeps the loaded rows oldest first and merges each page into them by the row id. Pure
 * functions only, so the tests can run them without a browser.
 */
import type { TranscriptRow } from "./chatStore";

/** One answer of relay operation `open` or `transcript`: rows oldest first. */
export type HistoryPage = {
  rows: TranscriptRow[];
  /** Reads the next older page. Null when the page has the first row of the chat. */
  nextCursor: string | null;
  /** Hermes did not take the cursor, and the page is the newest page of the chat. */
  reset?: boolean;
};

export type ChatHistory = {
  rows: TranscriptRow[];
  olderCursor: string | null;
  /** Changes when the loaded rows start again, so a read of an older page that is on its way is dropped. */
  epoch: number;
};

let epochs = 0;
const nextEpoch = (): number => (epochs += 1);

const idOf = (row: TranscriptRow): number | null => (typeof row.row_id === "number" ? row.row_id : null);

function ids(rows: TranscriptRow[]): Set<number> {
  const known = new Set<number>();
  for (const row of rows) {
    const id = idOf(row);
    if (id !== null) known.add(id);
  }
  return known;
}

const startOver = (page: HistoryPage): ChatHistory => ({ rows: page.rows, olderCursor: page.nextCursor, epoch: nextEpoch() });

/**
 * True when the newest page starts after the last loaded row, so rows between them can be missing. It
 * happens when one request of the owner saved more rows than a page holds.
 */
export function hasGap(loaded: ChatHistory | null, page: HistoryPage): boolean {
  if (!loaded || loaded.rows.length === 0 || page.nextCursor === null) return false;
  const known = ids(loaded.rows);
  const pageIds = [...ids(page.rows)];
  if (known.size === 0 || pageIds.length === 0 || pageIds.some((id) => known.has(id))) return false;
  return Math.min(...pageIds) > Math.max(...known);
}

/** An older page in front of a newer page, as one page. */
export function joinPages(older: HistoryPage, newer: HistoryPage): HistoryPage {
  const known = ids(newer.rows);
  return { rows: [...older.rows.filter((row) => idOf(row) === null || !known.has(idOf(row)!)), ...newer.rows], nextCursor: older.nextCursor };
}

/**
 * The loaded rows after a read of the newest page. The page is the truth from its first row on: the
 * loaded rows before that row stay, and the page takes the place of the rest. So a new answer adds rows,
 * and rows that an edit removed are gone. When the first row of the page is not loaded, the loaded rows
 * start again from the page.
 */
export function mergeNewest(loaded: ChatHistory | null, page: HistoryPage): ChatHistory {
  if (!loaded || loaded.rows.length === 0 || page.nextCursor === null) {
    return { rows: page.rows, olderCursor: page.nextCursor, epoch: loaded && page.nextCursor === loaded.olderCursor ? loaded.epoch : nextEpoch() };
  }
  const first = page.rows.findIndex((row) => idOf(row) !== null);
  if (first < 0) return page.rows.length === 0 ? loaded : startOver(page);
  const firstId = idOf(page.rows[first]);
  const at = loaded.rows.findIndex((row) => idOf(row) === firstId);
  if (at < 0) return startOver(page);
  return { rows: [...loaded.rows.slice(0, at), ...page.rows.slice(first)], olderCursor: loaded.olderCursor, epoch: loaded.epoch };
}

/** The loaded rows after a read of the next older page. */
export function prependOlder(loaded: ChatHistory, page: HistoryPage): ChatHistory {
  if (page.reset) return startOver(page);
  const known = ids(loaded.rows);
  return {
    rows: [...page.rows.filter((row) => idOf(row) === null || !known.has(idOf(row)!)), ...loaded.rows],
    olderCursor: page.nextCursor,
    epoch: loaded.epoch,
  };
}

/**
 * A list from the box, with each item that did not change as the same object as before (design D4). The
 * chat list uses it, so a read of the list changes only the rows that differ.
 */
export function mergeById<T extends { id: string }>(next: T[], before: T[]): T[] {
  const known = new Map(before.map((item) => [item.id, item]));
  let same = next.length === before.length;
  const merged = next.map((item, index) => {
    const old = known.get(item.id);
    const kept = old && JSON.stringify(old) === JSON.stringify(item) ? old : item;
    if (kept !== before[index]) same = false;
    return kept;
  });
  return same ? before : merged;
}

/** The loaded rows before the owner row that an edit sends again. Hermes removes that row and each row after it. */
export function rowsBefore(loaded: ChatHistory | null, rowId: number): ChatHistory | null {
  if (!loaded) return null;
  const at = loaded.rows.findIndex((row) => idOf(row) === rowId);
  return at < 0 ? loaded : { rows: loaded.rows.slice(0, at), olderCursor: loaded.olderCursor, epoch: nextEpoch() };
}
