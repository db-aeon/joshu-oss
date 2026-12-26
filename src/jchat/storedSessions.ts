/**
 * The stored chats of jChat, read from `GET /api/sessions` of the Hermes API server (change
 * jchat-fast-open, D5). The read is one database query for each page, ordered by the last activity,
 * and each row has `last_active`. It does not depend on whether the Hermes gateway holds the session
 * at the moment, so a chat does not move in or out of this list when the owner opens or closes it.
 */

/**
 * The Hermes sources of the sessions that jChat makes on the gateway socket. Hermes stored the source
 * `gui` of `session.create` as it is in some versions and as `local` in others, and a box can have both.
 */
export const JCHAT_STORED_SOURCES = ["local", "gui"] as const;

const PAGE_ROWS = 200;
const MAX_PAGES = 25;

export type StoredSessionsPage = { data?: unknown; has_more?: unknown };

/** Reads one page: the sessions of one source, from `offset`. */
export type ReadStoredSessionsPage = (source: string, offset: number, limit: number) => Promise<StoredSessionsPage>;

/** Each stored session of the sources of jChat, a page at a time until a page is not full. */
export async function readStoredSessions(
  readPage: ReadStoredSessionsPage,
  sources: readonly string[] = JCHAT_STORED_SOURCES,
): Promise<Array<Record<string, unknown>>> {
  const rows: Array<Record<string, unknown>> = [];
  for (const source of sources) {
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const result = await readPage(source, page * PAGE_ROWS, PAGE_ROWS);
      const data = Array.isArray(result.data) ? (result.data as Array<Record<string, unknown>>) : [];
      rows.push(...data);
      if (data.length < PAGE_ROWS || result.has_more === false) break;
    }
  }
  return rows;
}

/** The page reader on the Hermes API server of the box. */
export function hermesStoredSessionsPage(baseUrl: string, apiKey: string, timeoutMs = 5000): ReadStoredSessionsPage {
  return async (source, offset, limit) => {
    const query = new URLSearchParams({ source, limit: String(limit), offset: String(offset) });
    const res = await fetch(`${baseUrl}/api/sessions?${query}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`Hermes session list failed with status ${res.status}`);
    return (await res.json()) as StoredSessionsPage;
  };
}
