#!/usr/bin/env node
// Idle tabs of the shared Chromium (browser/chromium/idleTabs.mjs, change browser-idle-tabs).
import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_IDLE_TAB_MINUTES,
  createIdleTabTracker,
  idleTabMinutes,
  mayBlankIdleTabs,
} from "../browser/chromium/idleTabs.mjs";

const MIN = 60_000;

function clock() {
  let at = 0;
  return { now: () => at, advance: (ms) => (at += ms) };
}

const page = (id, url) => ({ id, type: "page", url });

test("a tab whose address stays the same for the idle time is idle", () => {
  const c = clock();
  const tracker = createIdleTabTracker({ idleMs: 30 * MIN, now: c.now });
  assert.deepEqual(tracker.observe([page("a", "https://www.joshu.me/")]), []);
  c.advance(29 * MIN);
  assert.deepEqual(tracker.observe([page("a", "https://www.joshu.me/")]), []);
  c.advance(1 * MIN);
  assert.deepEqual(
    tracker.observe([page("a", "https://www.joshu.me/")]).map((t) => t.id),
    ["a"],
  );
});

test("a new address starts the idle time again", () => {
  const c = clock();
  const tracker = createIdleTabTracker({ idleMs: 30 * MIN, now: c.now });
  tracker.observe([page("a", "https://example.test/1")]);
  c.advance(25 * MIN);
  tracker.observe([page("a", "https://example.test/2")]);
  c.advance(25 * MIN);
  assert.deepEqual(tracker.observe([page("a", "https://example.test/2")]), []);
  c.advance(5 * MIN);
  assert.equal(tracker.observe([page("a", "https://example.test/2")]).length, 1);
});

test("blank, internal, and error pages are never idle, and other targets are ignored", () => {
  const c = clock();
  const tracker = createIdleTabTracker({ idleMs: MIN, now: c.now });
  const targets = [
    page("blank", "about:blank"),
    page("settings", "chrome://settings/"),
    page("error", "chrome-error://chromewebdata/"),
    { id: "worker", type: "service_worker", url: "https://example.test/sw.js" },
  ];
  tracker.observe(targets);
  c.advance(10 * MIN);
  assert.deepEqual(tracker.observe(targets), []);
});

test("a closed tab is forgotten, and a tab with the same id later starts again", () => {
  const c = clock();
  const tracker = createIdleTabTracker({ idleMs: 30 * MIN, now: c.now });
  tracker.observe([page("a", "https://example.test/")]);
  c.advance(40 * MIN);
  tracker.observe([]);
  assert.deepEqual(tracker.observe([page("a", "https://example.test/")]), []);
});

test("idle time 0 turns the check off", () => {
  const c = clock();
  const tracker = createIdleTabTracker({ idleMs: 0, now: c.now });
  tracker.observe([page("a", "https://example.test/")]);
  c.advance(1000 * MIN);
  assert.deepEqual(tracker.observe([page("a", "https://example.test/")]), []);
});

test("BROWSER_IDLE_TAB_MINUTES: default, 0, and bad values", () => {
  assert.equal(idleTabMinutes(undefined), DEFAULT_IDLE_TAB_MINUTES);
  assert.equal(idleTabMinutes(""), DEFAULT_IDLE_TAB_MINUTES);
  assert.equal(idleTabMinutes("0"), 0);
  assert.equal(idleTabMinutes("10"), 10);
  assert.equal(idleTabMinutes("soon"), DEFAULT_IDLE_TAB_MINUTES);
  assert.equal(idleTabMinutes("-5"), DEFAULT_IDLE_TAB_MINUTES);
});

test("a handoff or a busy browser agent keeps every tab", async () => {
  const unlocked = async () => ({ ok: true, locked: false });
  assert.equal(await mayBlankIdleTabs({ readHandoffLock: unlocked, readAgentPhase: async () => "idle" }), true);
  assert.equal(await mayBlankIdleTabs({ readHandoffLock: unlocked, readAgentPhase: async () => "" }), true);
  assert.equal(await mayBlankIdleTabs({ readHandoffLock: unlocked, readAgentPhase: async () => "running" }), false);
  assert.equal(await mayBlankIdleTabs({ readHandoffLock: unlocked, readAgentPhase: async () => "paused" }), false);
  assert.equal(
    await mayBlankIdleTabs({
      readHandoffLock: async () => ({ ok: true, locked: true }),
      readAgentPhase: async () => "idle",
    }),
    false,
  );
});

test("a handoff lock that cannot be read keeps every tab", async () => {
  const agentIdle = async () => "idle";
  assert.equal(
    await mayBlankIdleTabs({
      readHandoffLock: async () => {
        throw new Error("connection refused");
      },
      readAgentPhase: agentIdle,
    }),
    false,
  );
  assert.equal(await mayBlankIdleTabs({ readHandoffLock: async () => ({ error: "x" }), readAgentPhase: agentIdle }), false);
});

test("a browser agent that does not answer is not running", async () => {
  assert.equal(
    await mayBlankIdleTabs({
      readHandoffLock: async () => ({ ok: true, locked: false }),
      readAgentPhase: async () => {
        throw new Error("connection refused");
      },
    }),
    true,
  );
});
