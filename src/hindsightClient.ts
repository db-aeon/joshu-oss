/**
 * Requests from Joshu to the Hindsight server of the box. The address, the bank, and the key come
 * from `HINDSIGHT_API_URL`, `HINDSIGHT_BANK_ID`, and `HINDSIGHT_API_KEY`, the same values that the
 * Hindsight plugin of Hermes gets (`buildHindsightConfig` in src/hermesApi.ts).
 */

export interface HindsightSettings {
  apiUrl: string;
  bankId: string;
  apiKey: string;
}

function envOr(env: NodeJS.ProcessEnv, name: string, fallback: string): string {
  const value = env[name];
  return value && value.length > 0 ? value : fallback;
}

export function hindsightSettings(env: NodeJS.ProcessEnv = process.env): HindsightSettings {
  return {
    apiUrl: envOr(env, "HINDSIGHT_API_URL", "http://127.0.0.1:8888").replace(/\/+$/, ""),
    bankId: envOr(env, "HINDSIGHT_BANK_ID", "joshu"),
    apiKey: envOr(env, "HINDSIGHT_API_KEY", ""),
  };
}

function headers(settings: HindsightSettings): Record<string, string> {
  return settings.apiKey ? { Authorization: `Bearer ${settings.apiKey}` } : {};
}

/** A GET to Hindsight, or a POST when `jsonBody` is given. A failed request returns its status. */
export async function hindsightJson(
  pathname: string,
  query = new URLSearchParams(),
  jsonBody?: unknown,
  settings: HindsightSettings = hindsightSettings(),
): Promise<{ status: number; body: unknown }> {
  const url = new URL(pathname, `${settings.apiUrl}/`);
  for (const [key, value] of query) url.searchParams.set(key, value);

  const response = await fetch(url, {
    ...(jsonBody === undefined
      ? { headers: headers(settings) }
      : {
          method: "POST",
          headers: { ...headers(settings), "Content-Type": "application/json" },
          body: JSON.stringify(jsonBody),
        }),
    signal: AbortSignal.timeout(15_000),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    return { status: response.status, body: { error: "Hindsight request failed", upstreamStatus: response.status, upstreamBody: body } };
  }

  return { status: 200, body: await response.json() };
}

/** One memory item of a save (Hindsight 1.3.1 `MemoryItem`); only `content` is required. */
export interface HindsightMemoryItem {
  content: string;
  document_id?: string;
  timestamp?: string;
  context?: string;
  metadata?: Record<string, string>;
}

/**
 * Saves items to the bank with `POST /v1/default/banks/{bank}/memories` and `async: true`.
 * A save with a document id that the bank already has replaces the memories of that document.
 * Throws when Hindsight does not answer or answers with an error.
 */
export async function saveHindsightMemories(
  items: HindsightMemoryItem[],
  settings: HindsightSettings = hindsightSettings(),
): Promise<void> {
  if (!items.length) return;
  const pathname = `v1/default/banks/${encodeURIComponent(settings.bankId)}/memories`;
  const out = await hindsightJson(pathname, undefined, { items, async: true }, settings);
  if (out.status !== 200) throw new Error(`Hindsight save failed with status ${out.status}`);
}
