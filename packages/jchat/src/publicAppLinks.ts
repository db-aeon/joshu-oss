/**
 * Links to the public apps of the box (change public-apps). A click on a web link in an answer first
 * asks "Open external link?". A public app is an app of the owner, so its link opens at once.
 */
const PUBLIC_APPS_API = "/joshu/api/public-apps-owner";
/** After this time the question shows, so a slow box does not hold a link back. */
const ANSWER_MS = 2_000;

/** True when `url` goes to one of the public app addresses, for example a preview link. */
export function isPublicAppAddress(url: string, addresses: string[]): boolean {
  try {
    const { origin, protocol } = new URL(url);
    return protocol === "https:" && addresses.includes(origin);
  } catch {
    return false;
  }
}

/** Ask the box whether a link goes to a public app of its own. Without an answer, the question shows. */
export async function opensAtOnce(url: string): Promise<boolean> {
  if (!url.startsWith("https://")) return false;
  try {
    const response = await fetch(PUBLIC_APPS_API, { signal: AbortSignal.timeout(ANSWER_MS) });
    if (!response.ok) return false;
    const { apps } = (await response.json()) as { apps: Array<{ address: string }> };
    return isPublicAppAddress(url, apps.map((app) => app.address));
  } catch {
    return false;
  }
}
