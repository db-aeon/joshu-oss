/**
 * Reconnect of the jWeb live view without a button.
 *
 * After the connection drops, jWeb tries again after 1 second, then 2, 4, 8, and then each
 * 10 seconds. It tries only while the jWeb pane is visible, and starts again when the pane
 * becomes visible. The timers are arguments, so `scripts/test-jweb-controls.mjs` runs the
 * schedule without waiting.
 */

export const RECONNECT_MAX_WAIT_MS = 10_000;

/** The wait before try number `attempt` (0 for the first try). */
export function reconnectWaitMs(attempt) {
  const n = Math.max(0, Math.floor(attempt));
  return Math.min(1000 * 2 ** Math.min(n, 10), RECONNECT_MAX_WAIT_MS);
}

export function createReconnector({
  connect,
  isVisible = () => true,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
}) {
  let attempt = 0;
  let timer = null;
  let lost = false;

  function schedule() {
    if (!lost || timer !== null || !isVisible()) return;
    timer = setTimer(() => {
      timer = null;
      attempt += 1;
      connect();
    }, reconnectWaitMs(attempt));
  }

  function cancel() {
    if (timer === null) return;
    clearTimer(timer);
    timer = null;
  }

  return {
    /** The connection dropped, or a try failed. */
    lost() {
      lost = true;
      schedule();
    },
    /** The live view is connected. */
    connected() {
      lost = false;
      attempt = 0;
      cancel();
    },
    /** The jWeb pane became visible. */
    visible() {
      schedule();
    },
    stop() {
      lost = false;
      cancel();
    },
    waiting: () => lost,
  };
}
