/** Asks the box which names in a chat are folders, files, or apps of the owner (change jchat-desktop-links). */
import type { DesktopItem } from "./desktopActions";

const LOCATE_API = "/joshu/api/files/locate";
/** The limits of the route in `src/filesApi.ts`. */
const MAX_NAMES = 200;
const MAX_LENGTH = 1024;
/** All links of one answer ask at the same moment, so wait for them and send one request. */
const GATHER_MS = 50;

const known = new Map<string, DesktopItem>();
const waiting = new Map<string, Array<(item: DesktopItem | null) => void>>();
let timer: ReturnType<typeof setTimeout> | undefined;

async function ask(names: string[]): Promise<Map<string, DesktopItem>> {
  try {
    const response = await fetch(LOCATE_API, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ names }),
    });
    if (!response.ok) return new Map();
    const { found } = (await response.json()) as { found: Array<{ name: string; item: DesktopItem }> };
    return new Map(found.map(({ name, item }) => [name, item]));
  } catch {
    return new Map();
  }
}

async function flush(): Promise<void> {
  timer = undefined;
  const batch = [...waiting];
  waiting.clear();
  for (let start = 0; start < batch.length; start += MAX_NAMES) {
    const part = batch.slice(start, start + MAX_NAMES);
    const found = await ask(part.map(([name]) => name));
    for (const [name, resolvers] of part) {
      const item = found.get(name) ?? null;
      if (item) known.set(name, item);
      else known.delete(name);
      for (const resolve of resolvers) resolve(item);
    }
  }
}

/** The item of a name that the box found before in this window. */
export function knownDesktopItem(name: string): DesktopItem | null {
  return known.get(name) ?? null;
}

/** What a name means on the disk now, or null. */
export function locateDesktopItem(name: string): Promise<DesktopItem | null> {
  if (!name.trim() || name.length > MAX_LENGTH) return Promise.resolve(null);
  return new Promise((resolve) => {
    waiting.set(name, [...(waiting.get(name) ?? []), resolve]);
    timer ??= setTimeout(() => void flush(), GATHER_MS);
  });
}
