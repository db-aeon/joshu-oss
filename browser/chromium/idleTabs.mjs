/**
 * Idle tabs of the shared Chromium.
 *
 * Chromium on Xvfb has no GPU, so it draws each visible page in software. An animated page that
 * an agent left open keeps the GPU process busy for as long as the tab stays (about 25% of a core
 * for www.joshu.me). Nothing hides the tab under Xvfb, so Chromium never slows it down.
 *
 * The supervisor points a tab at about:blank when its address has not changed for the idle time,
 * no browser handoff holds the browser, and the browser agent is not running. Each other client
 * keeps the tab: the tab stays open with the same target id, so an agent can navigate it again.
 *
 * CDP traffic is no idle signal: the live view of the Joshu API stays attached to the last tab and
 * streams frames even when nobody watches.
 */

export const DEFAULT_IDLE_TAB_MINUTES = 30;

/** Minutes from BROWSER_IDLE_TAB_MINUTES; 0 turns the idle check off. Bad values use the default. */
export function idleTabMinutes(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return DEFAULT_IDLE_TAB_MINUTES;
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0) return DEFAULT_IDLE_TAB_MINUTES;
  return value;
}

/** Pages that cost nothing to keep, or that the supervisor must not touch. */
export function isQuietUrl(url) {
  const value = String(url || "");
  return (
    value === "" ||
    value === "about:blank" ||
    value.startsWith("chrome://") ||
    value.startsWith("chrome-error://") ||
    value.startsWith("devtools://")
  );
}

/**
 * Remembers when the address of each page target last changed.
 * `observe` takes the page targets of /json/list and returns the targets that are idle now.
 */
export function createIdleTabTracker({ idleMs, now = () => Date.now() }) {
  /** @type {Map<string, { url: string, since: number }>} */
  const seen = new Map();

  function observe(targets) {
    const at = now();
    const live = new Set();
    const idle = [];
    for (const target of targets) {
      if (target?.type !== "page") continue;
      const id = String(target.id || "");
      if (!id) continue;
      live.add(id);
      const url = String(target.url || "");
      const prior = seen.get(id);
      if (!prior || prior.url !== url) {
        seen.set(id, { url, since: at });
        continue;
      }
      if (idleMs > 0 && !isQuietUrl(url) && at - prior.since >= idleMs) idle.push(target);
    }
    for (const id of seen.keys()) if (!live.has(id)) seen.delete(id);
    return idle;
  }

  return { observe };
}

/**
 * Whether the supervisor may blank idle tabs now. A handoff lock or a running or paused browser
 * agent keeps every tab. When the handoff lock cannot be read, keep every tab: the owner may be
 * signing in. A browser agent that does not answer is not running.
 */
export async function mayBlankIdleTabs({ readHandoffLock, readAgentPhase }) {
  let lock;
  try {
    lock = await readHandoffLock();
  } catch {
    return false;
  }
  if (!lock || lock.ok !== true || lock.locked) return false;
  let phase = "";
  try {
    phase = String((await readAgentPhase()) || "");
  } catch {
    phase = "";
  }
  return phase !== "running" && phase !== "paused";
}
