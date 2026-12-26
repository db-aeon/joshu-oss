#!/usr/bin/env npx tsx
/**
 * Unit tests: proactive Joshu (working hours, daily cap, state, stale dates, hygiene). The nudge itself
 * is in scripts/test-owner-nudges.mjs.
 *
 * Usage: npm run test:proactive
 */
import assert from "node:assert/strict";
import { Temporal } from "@js-temporal/polyfill";

import {
  buildComposeUserPrompt,
  proactiveComposeSessionKey,
} from "../src/proactive/composeMessage.js";
import { isWithinProactiveWindow, parseMinutesSinceMidnight } from "../src/proactive/workingHours.js";
import {
  canSendNudge,
  factoryProactiveState,
  isInNudgeWait,
  readProactiveState,
  recordNudgedTask,
  rolloverProactiveState,
  writeProactiveState,
} from "../src/proactive/state.js";
import { applySentNudge, runMorningTaskFileCleanup, runProactiveTick } from "../src/proactive/tick.js";
import { extractHardDates, isDateStaleForNudge } from "../src/proactive/stale.js";
import { rankCandidate, isProjectActiveForNudge } from "../src/proactive/prioritize.js";
import { extractSchedulingTaskIdsFromText } from "../src/proactive/schedulingHandoff.js";
import { proactiveResolveSessionKey, buildProactiveResolveSystemMessage } from "../src/proactive/resolveOwnerReply.js";
import { resolveSmsHermesTimeoutMs, SMS_HERMES_TIMEOUT_MS_DEFAULT } from "../src/twilioSmsConfig.js";
import { normalizeKanbanCreatedAtMs } from "../src/proactive/crossBoardKanban.js";
import { sortHygieneCandidates } from "../src/proactive/hygienePrepare.js";
import { recordHygieneRun } from "../src/proactive/hygieneRecord.js";
import { listKanbanBoardSlugs } from "../src/proactive/boards.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const defaultPrefs = {
  allowMorePerDay: false,
  allowEvenings: false,
  allowWeekends: false,
  offHoursAskedAt: null,
  notes: [],
};

// working hours
{
  assert.equal(parseMinutesSinceMidnight("09:30"), 9 * 60 + 30);
  const prefs = defaultPrefs;
  const weekdayMid = isWithinProactiveWindow(
    { timezone: "America/Los_Angeles", workingHoursStart: "09:00", workingHoursEnd: "17:00" },
    prefs,
    // Tuesday 2026-10-06 12:00 in Los Angeles. A fixed time keeps the test independent of the clock.
    Temporal.Instant.from("2026-10-06T19:00:00Z"),
  );
  assert.equal(weekdayMid.ok, true, "weekday midday should be ok");
}

// daily cap
{
  let state = factoryProactiveState("2026-09-07");
  assert.equal(canSendNudge(state).ok, true);
  state = applySentNudge(state, { taskId: "t_x", sentAt: new Date().toISOString(), channel: "sms" });
  assert.equal(state.sentCount, 1);
  assert.equal(canSendNudge(state).ok, false);
}

// date rollover
{
  const state = factoryProactiveState("2026-09-06");
  state.sentCount = 3;
  const rolled = rolloverProactiveState(state, "2026-09-07");
  assert.equal(rolled.date, "2026-09-07");
  assert.equal(rolled.sentCount, 0);
  assert.equal(rolled.dailyCap, 1);
}

// nudge wait (change nudge-repeat-wait, spec owner-nudge)
{
  // Scenario "The weekend does not make two nudges in a row": nudge on Friday 2026-12-11.
  const friday = recordNudgedTask(factoryProactiveState("2026-12-11"), "t_a");
  const waits = (day) => isInNudgeWait(rolloverProactiveState(friday, day), "t_a");
  assert.equal(isInNudgeWait(friday, "t_a"), true, "the same day");
  assert.equal(waits("2026-12-14"), true, "Monday");
  assert.equal(waits("2026-12-15"), false, "Tuesday");
  assert.equal(isInNudgeWait(friday, "t_b"), false);
  // A reader without a timezone can be one day ahead: the entry of tomorrow still counts.
  assert.equal(isInNudgeWait({ ...friday, date: "2026-12-10" }, "t_a"), true);
  // The state keeps an entry for 30 days.
  assert.ok("t_a" in rolloverProactiveState(friday, "2027-01-09").nudgedOn);
  assert.deepEqual(rolloverProactiveState(friday, "2027-01-10").nudgedOn, {});
}

// Requirement "The nudge wait survives an update of the box": a state file of an older release.
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "proactive-nudge-update-"));
  const stateDir = process.env.JOSHU_STATE_DIR;
  delete process.env.JOSHU_STATE_DIR;
  const file = path.join(root, ".joshu", "proactive", "state.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const { nudgedOn: _new, ...old } = factoryProactiveState("2026-12-10");
  const now = Temporal.Now.zonedDateTimeISO("America/Los_Angeles").with({ hour: 21 });
  const write = (extra) => fs.writeFileSync(file, JSON.stringify({ ...old, ...extra }));
  try {
    // 21:00 in Los Angeles is the next day in UTC: the owner-local date counts.
    write({ date: now.subtract({ days: 5 }).toPlainDate().toString(), nudgedTaskIds: [], lastNudge: { taskId: "t_a", board: "project-x", sentAt: now.subtract({ days: 1 }).toInstant().toString(), channel: "sms" } });
    const state = readProactiveState(root, "America/Los_Angeles");
    assert.deepEqual(state.nudgedOn, { t_a: now.subtract({ days: 1 }).toPlainDate().toString() });
    assert.equal(isInNudgeWait(state, "t_a"), true);
    const day = now.subtract({ days: 2 }).toPlainDate().toString();
    write({ date: day, nudgedTaskIds: ["t_b"], lastNudge: null });
    assert.deepEqual(readProactiveState(root, "America/Los_Angeles").nudgedOn, { t_b: day });
    // Broken values do not stop the read.
    write({ nudgedOn: { t_c: 7, t_d: "soon" }, dailyCap: 3 });
    const broken = readProactiveState(root, "America/Los_Angeles");
    assert.deepEqual(broken.nudgedOn, {});
    assert.equal(broken.dailyCap, 3);
  } finally {
    if (stateDir !== undefined) process.env.JOSHU_STATE_DIR = stateDir;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// stale date extraction + nudge exclusion
{
  const dates = extractHardDates("Interview Aug 12, 2025 — follow up");
  assert.ok(dates.length >= 1);
  const aug2025 = Date.UTC(2025, 7, 12, 12, 0, 0);
  assert.ok(dates.includes(aug2025));
  const now = Date.UTC(2026, 8, 7, 12, 0, 0);
  assert.equal(isDateStaleForNudge("Interview Aug 12, 2025", now, 14), true);
  assert.equal(isDateStaleForNudge("No dates in title", now, 14), false);
}

// overdue tasks rank lower priority than upcoming (higher score)
{
  const filesRoot = "/tmp/proactive-test-files";
  const now = Date.UTC(2026, 8, 7, 12, 0, 0);
  const overdue = rankCandidate(
    {
      taskId: "t_old",
      board: "project-foo",
      title: "Interview Aug 12, 2025",
      blockReason: "awaiting owner",
      projectSlug: "foo",
    },
    filesRoot,
  );
  const upcoming = rankCandidate(
    {
      taskId: "t_soon",
      board: "project-foo",
      // rankCandidate uses the real clock, so the deadline is 3 days after today.
      title: `Deadline ${new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10)}`,
      blockReason: "awaiting owner",
      projectSlug: "foo",
    },
    filesRoot,
  );
  assert.ok(
    overdue.rankScore > upcoming.rankScore,
    `overdue (${overdue.rankScore}) should rank worse than upcoming (${upcoming.rankScore})`,
  );
}

// scheduling handoff task id extraction
{
  const ids = extractSchedulingTaskIdsFromText(
    "See ea-scheduling t_daa6bce0 and thread_id: abc",
  );
  assert.deepEqual(ids, ["t_daa6bce0"]);
}

// dedicated resolve session keys (not SMS sticky session)
{
  assert.equal(proactiveResolveSessionKey("t_abc"), "proactive:resolve:t_abc");
  assert.equal(proactiveResolveSessionKey(""), "proactive:resolve:unknown");
}

// kanban created_at normalization
{
  assert.equal(normalizeKanbanCreatedAtMs(1_700_000_000), 1_700_000_000_000);
  assert.equal(normalizeKanbanCreatedAtMs(1_700_000_000_000), 1_700_000_000_000);
}

// hygiene sort: date-stale before non-stale
{
  const sorted = sortHygieneCandidates([
    {
      board: "ea-scheduling",
      task_id: "t_new",
      title: "Active follow-up",
      status: "blocked",
      created_at_ms: Date.UTC(2026, 8, 1),
    },
    {
      board: "ea-scheduling",
      task_id: "t_old",
      title: "Interview Aug 12, 2025",
      status: "blocked",
      created_at_ms: Date.UTC(2026, 0, 1),
    },
  ]);
  assert.equal(sorted[0]?.task_id, "t_old");
}

// hygiene record
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "proactive-hygiene-"));
  const state = recordHygieneRun(root, {
    closedTaskIds: ["t_done"],
    ambiguous: [{ taskId: "t_maybe", board: "project-x", title: "Stale?" }],
    skipped: 1,
    active: 2,
  });
  assert.ok(state.hygieneLastRunAt);
  assert.ok(state.hygieneClosedTaskIds?.includes("t_done"));
  assert.equal(state.hygieneAmbiguousQueue?.length, 1);
  fs.rmSync(root, { recursive: true, force: true });
}

// project about.md status gates hourly nudges
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "joshu-nudge-status-"));
  const filesRoot = path.join(root, "files");
  const proj = path.join(filesRoot, "Projects", "google-labs-gpm");
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, "about.md"), "---\nstatus: done\n---\n");
  assert.equal(isProjectActiveForNudge(filesRoot, "google-labs-gpm"), false);
  fs.writeFileSync(path.join(proj, "about.md"), "|---\n|status: active\n---\n");
  assert.equal(isProjectActiveForNudge(filesRoot, "google-labs-gpm"), true);
  assert.equal(isProjectActiveForNudge(filesRoot, "missing-slug"), true);
  assert.equal(isProjectActiveForNudge(filesRoot, undefined), true);
  fs.rmSync(root, { recursive: true, force: true });
}

// SMS Hermes timeout default bumped from 180s
{
  const prev = process.env.JOSHU_SMS_HERMES_TIMEOUT_MS;
  delete process.env.JOSHU_SMS_HERMES_TIMEOUT_MS;
  assert.equal(resolveSmsHermesTimeoutMs(), SMS_HERMES_TIMEOUT_MS_DEFAULT);
  assert.equal(SMS_HERMES_TIMEOUT_MS_DEFAULT, 300_000);
  if (prev !== undefined) process.env.JOSHU_SMS_HERMES_TIMEOUT_MS = prev;
}

// Requirement "No clarify questions" (change proactive-clarify-hardening, spec owner-nudge):
// a proactive state file from an earlier version has a clarify queue entry.
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "proactive-no-clarify-"));
  const user = "owner@example.com";
  const userDir = path.join(root, ".local", "arozos-data", "files", "users", user);
  fs.mkdirSync(path.join(userDir, "Desktop", "joshu's files"), { recursive: true });
  fs.mkdirSync(path.join(userDir, ".joshu", "nylas"), { recursive: true });
  // Working hours cover the whole day, so the test does not depend on the clock.
  fs.writeFileSync(
    path.join(userDir, ".joshu", "nylas", "profile.json"),
    JSON.stringify({ timezone: "America/Los_Angeles", workingHoursStart: "00:00", workingHoursEnd: "23:59" }),
  );
  const stateFile = path.join(root, ".joshu", "proactive", "state.json");
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const oldState = {
    ...factoryProactiveState("2026-10-05"),
    preferences: { allowMorePerDay: false, allowEvenings: true, allowWeekends: true, offHoursAskedAt: null, notes: [] },
    clarifyQueue: [
      {
        taskId: "t_x",
        board: "project-st-mary",
        title: "Owner decision: Grade 5 RE",
        blockReason: "awaiting owner or external party",
        conflict: "New mail filed but card still open — close it?",
        handoffAt: "2026-08-27T17:51:43.042Z",
        queuedAt: "2026-08-27T17:51:44.000Z",
      },
    ],
  };
  fs.writeFileSync(stateFile, JSON.stringify(oldState));
  const env = { AROZ_DATA: process.env.AROZ_DATA, HERMES_HOME: process.env.HERMES_HOME, JOSHU_AROZ_USER: process.env.JOSHU_AROZ_USER };
  delete process.env.AROZ_DATA;
  delete process.env.JOSHU_AROZ_USER;
  process.env.HERMES_HOME = path.join(root, "hermes-empty");
  try {
    // The tick reads only the tasks of the owner. This box has none.
    const ownerTasks = {
      listTasks: async () => ({ ok: true, status: 200, value: [] }),
      cleanupTaskFiles: async () => ({ removed: [] }),
      writeFinishedTaskEntries: async () => ({ written: [], failed: [], through: null, boards: [] }),
      saveFinishedTaskEntries: async () => ({ saved: [], error: null, through: null }),
      archiveQuietProjectBoards: async () => ({ archived: [], failed: [] }),
    };
    const result = await runProactiveTick({ projectRoot: root, ownerTasks });
    assert.equal(result.action, "skipped", JSON.stringify(result));
    assert.equal(result.reason, "no_candidates", JSON.stringify(result));
    const written = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    assert.equal("clarifyQueue" in written, false);
  } finally {
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// proactive resolve asks for project-slug reconcile on project boards
{
  const msg = buildProactiveResolveSystemMessage(
    { taskId: "t_ae1c68af", board: "project-google-labs-gpm", title: "Jaclyn" },
    "they rejected me",
  );
  assert.ok(msg.content.includes("Project reconcile"));
  assert.ok(msg.content.includes("mail_list_track_tasks"));
  const sched = buildProactiveResolveSystemMessage(
    { taskId: "t_meet", board: "ea-scheduling" },
    "ok send it",
  );
  assert.equal(sched.content.includes("Project reconcile"), false);
}

// Change proactive-nudge-channel, spec owner-nudge: the compose names the channel, and each compose gets
// its own Hermes session.
{
  const candidate = {
    taskId: "t_dade00f1",
    board: "project-x",
    title: "Connect your work calendar",
    status: "blocked",
    blockReason: "Which calendar?",
    rankScore: 1,
    rankSignals: {},
  };
  // Scenario "Nudge by email".
  const emailPrompt = buildComposeUserPrompt({ candidate, channel: "email" });
  assert.match(emailPrompt, /^Compose an outbound email to the box owner/);
  assert.match(emailPrompt, /Output ONLY the email body text\.$/);
  assert.doesNotMatch(emailPrompt, /SMS body/);

  // Scenario "Two composes on the same day".
  const first = proactiveComposeSessionKey({ candidate }, new Date("2026-10-14T01:00:00Z"));
  const second = proactiveComposeSessionKey({ candidate }, new Date("2026-10-14T02:00:00Z"));
  assert.notEqual(first, second);
  assert.ok(first.includes("t_dade00f1"));
}

// Spec project-files (change project-split-rule): the size check runs before the gates of
// the owner nudge, and a failure of the size check does not stop the tick.
for (const bridgeKind of ["ok", "throws"]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `proactive-project-split-${bridgeKind}-`));
  const user = "owner@example.com";
  const userDir = path.join(root, ".local", "arozos-data", "files", "users", user);
  const projectDir = path.join(userDir, "Desktop", "joshu's files", "Projects", "nova-360");
  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(path.join(projectDir, "about.md"), `---\nstatus: active\n---\n${"x".repeat(910_000)}`);
  fs.mkdirSync(path.join(userDir, ".joshu", "nylas"), { recursive: true });
  // An empty working day: every time of every day is outside the working hours.
  fs.writeFileSync(
    path.join(userDir, ".joshu", "nylas", "profile.json"),
    JSON.stringify({ timezone: "America/Los_Angeles", workingHoursStart: "00:00", workingHoursEnd: "00:00" }),
  );
  const env = {
    AROZ_DATA: process.env.AROZ_DATA,
    HERMES_HOME: process.env.HERMES_HOME,
    JOSHU_AROZ_USER: process.env.JOSHU_AROZ_USER,
    JOSHU_STATE_DIR: process.env.JOSHU_STATE_DIR,
  };
  delete process.env.AROZ_DATA;
  delete process.env.JOSHU_AROZ_USER;
  delete process.env.JOSHU_STATE_DIR;
  process.env.HERMES_HOME = path.join(root, "hermes-empty");
  const creates = [];
  const kanbanBridge = async (payload) => {
    if (bridgeKind === "throws") throw new Error("bridge down");
    if (payload.action === "create") {
      creates.push(payload);
      return { success: true, task_id: "t_split1", action_taken: "created" };
    }
    return { success: true };
  };
  try {
    const result = await runProactiveTick({ projectRoot: root, kanbanBridge });
    assert.equal(result.action, "skipped", JSON.stringify(result));
    assert.notEqual(result.reason, "files_root_unavailable", JSON.stringify(result));
    if (bridgeKind === "ok") {
      // Scenario "Outside working hours": a split task, and no nudge.
      assert.equal(creates.length, 1);
      assert.equal(creates[0].board, "project-nova-360");
      assert.match(creates[0].body, /^kind: project_split$/m);
    }
  } finally {
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// Change box-history-cleanup: the list of Kanban boards leaves out the archive folder of Hermes
// and each folder that an archived Kanban board leaves at its old slug.
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "joshu-boards-"));
  const saved = process.env.HERMES_HOME;
  process.env.HERMES_HOME = root;
  try {
    const boards = path.join(root, "kanban", "boards");
    for (const name of ["project-live", "project-old", "_archived/project-old-1797000000", "ea-mail"]) {
      fs.mkdirSync(path.join(boards, name), { recursive: true });
    }
    fs.writeFileSync(path.join(boards, "project-live", "board.json"), JSON.stringify({ slug: "project-live" }));
    fs.writeFileSync(
      path.join(boards, "project-old", "board.json"),
      JSON.stringify({ slug: "project-old", archived: true }),
    );
    assert.deepEqual(listKanbanBoardSlugs(), ["ea-mail", "project-live"]);
  } finally {
    if (saved === undefined) delete process.env.HERMES_HOME;
    else process.env.HERMES_HOME = saved;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// Change box-history-cleanup: the time of the last finished task entry survives a write and a read
// of the proactive state, and a state file without it reads as no time.
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "proactive-finished-through-"));
  const stateDir = process.env.JOSHU_STATE_DIR;
  delete process.env.JOSHU_STATE_DIR;
  try {
    const today = Temporal.Now.zonedDateTimeISO("America/Los_Angeles").toPlainDate().toString();
    writeProactiveState(factoryProactiveState(today), root);
    assert.equal(readProactiveState(root, "America/Los_Angeles").finishedTaskEntriesThrough, undefined);
    writeProactiveState({ ...factoryProactiveState(today), finishedTaskEntriesThrough: 1797529367, finishedTaskRetainThrough: 1797500000 }, root);
    const read = readProactiveState(root, "America/Los_Angeles");
    assert.equal(read.finishedTaskEntriesThrough, 1797529367);
    assert.equal(rolloverProactiveState(read, "2099-01-01").finishedTaskEntriesThrough, 1797529367, "a new day keeps it");
    assert.equal(read.finishedTaskRetainThrough, 1797500000, "change finished-task-lessons: the time of the last save is kept");
    assert.equal(rolloverProactiveState(read, "2099-01-01").finishedTaskRetainThrough, 1797500000);
  } finally {
    if (stateDir !== undefined) process.env.JOSHU_STATE_DIR = stateDir;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// Changes box-history-cleanup and finished-task-lessons: the morning cleanup writes the finished
// task entries, saves the new ones to Hindsight memory, stores both times, and then archives the
// quiet project boards up to the older of the two times. A failed journal step keeps the old times
// and stops the save and the archive; a failed save keeps its old time but the archive still runs;
// a failed archive does not stop the cleanup.
{
  const tz = "America/Los_Angeles";
  const morning = (day) => Temporal.Instant.from(`${day}T16:00:00Z`);
  const boards = [{ board: "project-a", live: true }];
  const fake = (opts = {}) => {
    const calls = [];
    return {
      calls,
      cleanupTaskFiles: async () => {
        calls.push("cleanupTaskFiles");
        return { removed: [] };
      },
      writeFinishedTaskEntries: async (args) => {
        calls.push(["writeFinishedTaskEntries", args]);
        if (opts.journalFails) throw new Error("bridge down");
        return { written: ["t_1"], failed: [], through: opts.through ?? 1797529367, boards };
      },
      saveFinishedTaskEntries: async (args) => {
        calls.push(["saveFinishedTaskEntries", args]);
        if (opts.saveThrows) throw new Error("save step broke");
        if (opts.saveFails) return { saved: [], error: "status 503", through: args.since };
        return { saved: ["t_1"], error: null, through: opts.savedThrough ?? opts.through ?? 1797529367 };
      },
      archiveQuietProjectBoards: async (args) => {
        calls.push(["archiveQuietProjectBoards", args]);
        if (opts.archiveFails) throw new Error("archive down");
        return { archived: ["project-a"], failed: [] };
      },
    };
  };
  const names = (f) => f.calls.map((c) => (Array.isArray(c) ? c[0] : c));

  const ok = fake();
  let state = await runMorningTaskFileCleanup(factoryProactiveState("2026-12-18"), ok, tz, "2026-12-18", morning("2026-12-18"));
  assert.deepEqual(names(ok), ["cleanupTaskFiles", "writeFinishedTaskEntries", "saveFinishedTaskEntries", "archiveQuietProjectBoards"]);
  assert.deepEqual(ok.calls[1][1], { since: null, timezone: tz }, "the first run asks for every finished task");
  assert.deepEqual(ok.calls[2][1], { boards, since: null, timezone: tz }, "the save step reads the report of the journal step");
  assert.deepEqual(ok.calls[3][1], { boards, through: 1797529367 });
  assert.equal(state.finishedTaskEntriesThrough, 1797529367);
  assert.equal(state.finishedTaskRetainThrough, 1797529367);
  assert.equal(state.taskFileCleanupDate, "2026-12-18");
  // Once each owner-local day.
  state = await runMorningTaskFileCleanup(state, ok, tz, "2026-12-18", morning("2026-12-18"));
  assert.equal(ok.calls.length, 4, "not twice on one day");
  // The next day starts from the stored times.
  const next = fake({ through: 1797600000 });
  state = await runMorningTaskFileCleanup(state, next, tz, "2026-12-19", morning("2026-12-19"));
  assert.equal(next.calls[1][1].since, 1797529367);
  assert.equal(next.calls[2][1].since, 1797529367);
  assert.equal(state.finishedTaskEntriesThrough, 1797600000);
  assert.equal(state.finishedTaskRetainThrough, 1797600000);

  // A failed save (Hindsight down): its time stays, the archive still runs, but only up to the
  // time of the last save, so a project board with a finished task that is not saved stays.
  const hindsightDown = fake({ through: 1797700000, saveFails: true });
  state = await runMorningTaskFileCleanup(state, hindsightDown, tz, "2026-12-20", morning("2026-12-20"));
  assert.deepEqual(names(hindsightDown).slice(-1), ["archiveQuietProjectBoards"]);
  assert.equal(hindsightDown.calls[3][1].through, 1797600000, "the archive waits for the saves");
  assert.equal(state.finishedTaskEntriesThrough, 1797700000);
  assert.equal(state.finishedTaskRetainThrough, 1797600000);
  // The next day the journal step reads from the older time, so the save step sees the tasks again.
  const back = fake({ through: 1797700000 });
  state = await runMorningTaskFileCleanup(state, back, tz, "2026-12-21", morning("2026-12-21"));
  assert.equal(back.calls[1][1].since, 1797600000, "the journal step reads from the older time");
  assert.equal(back.calls[2][1].since, 1797600000);
  assert.equal(state.finishedTaskRetainThrough, 1797700000);
  // A save step that throws is a failed save too.
  const broken = fake({ through: 1797800000, saveThrows: true });
  state = await runMorningTaskFileCleanup(state, broken, tz, "2026-12-22", morning("2026-12-22"));
  assert.equal(state.finishedTaskRetainThrough, 1797700000);
  assert.ok(names(broken).includes("archiveQuietProjectBoards"));

  // A failed journal step: the old times stay, neither the save nor the archive runs, and the day is done.
  const down = fake({ journalFails: true });
  const after = await runMorningTaskFileCleanup(state, down, tz, "2026-12-23", morning("2026-12-23"));
  assert.equal(after.finishedTaskEntriesThrough, 1797800000);
  assert.equal(after.finishedTaskRetainThrough, 1797700000);
  assert.deepEqual(names(down), ["cleanupTaskFiles", "writeFinishedTaskEntries"], "no save and no archive after a failed journal step");
  assert.equal(after.taskFileCleanupDate, "2026-12-23");

  // A failed archive: the new times are stored, and the day is done.
  const archiveDown = fake({ archiveFails: true, through: 1797900000 });
  const done = await runMorningTaskFileCleanup(after, archiveDown, tz, "2026-12-24", morning("2026-12-24"));
  assert.equal(done.finishedTaskEntriesThrough, 1797900000);
  assert.equal(done.finishedTaskRetainThrough, 1797900000);
  assert.equal(done.taskFileCleanupDate, "2026-12-24");
}

console.log("proactive: all tests passed");
