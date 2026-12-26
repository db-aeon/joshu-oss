#!/usr/bin/env npx tsx
/**
 * Unit tests: the migration of change owner-projects (task 9.2). A state.json of three realtime
 * goals (one open, one blocked with a question, one done) becomes tasks; board realtime-goals is
 * archived; the owner gets no message; a second run does nothing. Fake Kanban bridge, no network.
 *
 * Usage: npx tsx scripts/test-owner-projects-migration.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { migrateRealtimeGoalsToTasks, openQuestionOf, taskChannelOf } from "../src/ownerTasks/migration.js";
import { OwnerTasksService } from "../src/ownerTasks/service.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "owner-projects-migration-"));
const filesRoot = path.join(root, "files");
const goalsDir = path.join(root, "realtime-goals");
const stateDir = path.join(root, "owner-projects");
fs.mkdirSync(filesRoot, { recursive: true });
fs.mkdirSync(goalsDir, { recursive: true });
const saved = { goals: process.env.JOSHU_REALTIME_GOALS_STATE_DIR, state: process.env.JOSHU_OWNER_PROJECTS_STATE_DIR };
process.env.JOSHU_REALTIME_GOALS_STATE_DIR = goalsDir;
process.env.JOSHU_OWNER_PROJECTS_STATE_DIR = stateDir;

function goal(id, status, extra = {}) {
  return {
    id,
    version: 1,
    title: `Goal ${id}`,
    objective: `Objective of ${id}`,
    status,
    origin: { channel: "sms", sessionKey: "sms:+15551230000", replyAddress: "+15551230000" },
    sourceMessageId: `SM${id}`,
    idempotencyKey: `k-${id}`,
    createdAt: "2026-11-28T10:00:00.000Z",
    updatedAt: "2026-11-28T10:00:00.000Z",
    messages: [],
    intakeReply: "On it.",
    delivery: { state: "pending", attempts: 0 },
    kanbanTaskId: `t_old${id}`,
    ...extra,
  };
}

const goals = [
  goal("open1", "running", { title: "Nonstop flight to Chicago next Tuesday" }),
  goal("blocked1", "blocked", { title: "Hotel in Chicago", lastBlockReason: "The Hilton or the Hyatt?", origin: { channel: "slack", sessionKey: "slack:C1", replyAddress: "C1", threadId: "171.1" } }),
  goal("done1", "done", { resultSummary: "Booked." }),
];
fs.writeFileSync(path.join(goalsDir, "state.json"), `${JSON.stringify({ version: 1, goals }, null, 2)}\n`);

// Fake Kanban: tasks in memory, events in order.
const calls = [];
const tasks = [];
const boards = new Set(["realtime-goals"]); // a box of the old path has no project board
let next = 0;
const bridge = async (payload) => {
  calls.push(payload);
  switch (payload.action) {
    case "ensure_board":
      boards.add(payload.slug);
      return { success: true };
    case "create": {
      if (!boards.has(payload.board)) return { success: false, error: `kanban board '${payload.board}' does not exist` };
      const existing = payload.idempotency_key && tasks.find((t) => t.idempotency_key === payload.idempotency_key);
      if (existing) return { success: true, task_id: existing.task_id, action_taken: "existing" };
      const task = { task_id: `t_${(0xb0000000 + next++).toString(16)}`, ...payload, status: payload.assignee ? "ready" : "todo" };
      tasks.push(task);
      return { success: true, task_id: task.task_id };
    }
    case "block": {
      const t = tasks.find((x) => x.task_id === payload.task_id);
      Object.assign(t, { status: "blocked", block_kind: payload.kind, block_reason: payload.reason });
      return { success: true };
    }
    case "show": {
      const t = tasks.find((x) => x.task_id === payload.task_id && x.board === payload.board);
      return t ? { success: true, task: t } : { success: false, error: "not found" };
    }
    default:
      return { success: true };
  }
};

const service = new OwnerTasksService({
  projectRoot: root,
  filesRoot: () => filesRoot,
  bridge,
  assignee: () => "default",
  boards: () => [...boards],
});
const deps = { service, bridge, filesRoot: () => filesRoot, assignee: () => "default" };

let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${name}\n${error?.stack ?? error}`);
  }
}

try {
  await check("channel of a task from the channel of a goal", () => {
    assert.equal(taskChannelOf("sms"), "sms");
    assert.equal(taskChannelOf("agui"), "jchat");
    assert.equal(taskChannelOf("jchat"), "jchat");
    assert.equal(taskChannelOf("pstn_voice"), "voice");
    assert.equal(taskChannelOf("browser_voice"), "jchat_voice");
    assert.equal(taskChannelOf("telegram"), "telegram");
    assert.equal(openQuestionOf(goals[1]), "The Hilton or the Hyatt?");
    assert.equal(openQuestionOf(goals[0]), "");
  });

  await check("three goals: the open goal and the blocked goal become tasks in project other, the done goal does not", async () => {
    const result = await migrateRealtimeGoalsToTasks(root, deps);
    assert.equal(result.ran, true);
    assert.deepEqual(result.failed, []);
    assert.equal(result.skipped, 1);
    assert.equal(result.migrated.length, 2);
    assert.equal(result.boardArchived, true);

    const creates = calls.filter((c) => c.action === "create");
    assert.equal(creates.length, 2);
    for (const c of creates) {
      assert.equal(c.board, "project-other");
      assert.equal(c.tenant, "owner");
      assert.equal(c.created_by, "owner");
      assert.equal(c.goal_mode, true);
      assert.equal(c.assignee, "default");
      assert.match(c.idempotency_key, /^realtime-goal:(open1|blocked1)$/);
    }
    const open = creates.find((c) => c.idempotency_key === "realtime-goal:open1");
    assert.equal(open.title, "Nonstop flight to Chicago next Tuesday");
    assert.match(open.body, /Objective of open1/);
    assert.match(open.body, /The owner asked on sms\./);

    // The blocked goal: a blocked work task with the same question, blocked before it subscribes.
    const blocked = creates.find((c) => c.idempotency_key === "realtime-goal:blocked1");
    const blockedTask = tasks.find((t) => t.idempotency_key === "realtime-goal:blocked1");
    assert.equal(blockedTask.status, "blocked");
    assert.equal(blockedTask.block_kind, "needs_input");
    assert.equal(blockedTask.block_reason, "The Hilton or the Hyatt?");
    const order = calls.filter((c) => c.task_id === blockedTask.task_id).map((c) => c.action);
    assert.ok(order.indexOf("block") < order.indexOf("notify_subscribe"), order.join(","));
    assert.equal(blocked.title, "Hotel in Chicago");

    // Both subscribe to the owner inbox in mode wake.
    const subs = calls.filter((c) => c.action === "notify_subscribe");
    assert.equal(subs.length, 2);
    for (const s of subs) {
      assert.equal(s.platform, "joshu_inbox");
      assert.equal(s.chat_id, "owner");
      assert.equal(s.user_id, "owner");
      assert.equal(s.delivery_mode, "wake");
    }

    // Task files keep the origin of each goal.
    const fileOf = (id) => JSON.parse(fs.readFileSync(path.join(stateDir, "tasks", `${id}.json`), "utf8"));
    assert.deepEqual(fileOf(blockedTask.task_id).origin, { channel: "slack", chatId: "C1", threadId: "171.1", messageId: "SMblocked1" });
    const openTask = tasks.find((t) => t.idempotency_key === "realtime-goal:open1");
    assert.equal(fileOf(openTask.task_id).origin.channel, "sms");

    // Board realtime-goals is archived; nothing is sent to the owner.
    assert.ok(calls.some((c) => c.action === "archive_board" && c.slug === "realtime-goals"));
    assert.ok(!calls.some((c) => ["send", "comment"].includes(c.action)));

    // The moved goals end in the realtime goal state without a delivery; the done goal stays as it was.
    const after = JSON.parse(fs.readFileSync(path.join(goalsDir, "state.json"), "utf8")).goals;
    for (const id of ["open1", "blocked1"]) {
      const g = after.find((x) => x.id === id);
      assert.equal(g.status, "cancelled");
      assert.equal(g.delivery.state, "suppressed");
      assert.ok(g.cancellationReconciledAt);
      assert.match(g.cancelReason, /^moved to task t_/);
    }
    assert.equal(after.find((x) => x.id === "done1").status, "done");
    assert.ok(fs.existsSync(path.join(stateDir, "realtime-goals-migrated.json")));
  });

  await check("the migration runs once", async () => {
    const before = calls.length;
    const again = await migrateRealtimeGoalsToTasks(root, deps);
    assert.equal(again.ran, false);
    assert.equal(again.reason, "already_migrated");
    assert.equal(calls.length, before);
  });

  await check("a failed goal writes no marker and keeps the board; the next run makes no second task", async () => {
    fs.rmSync(path.join(stateDir, "realtime-goals-migrated.json"));
    const g = [goal("open2", "queued"), goal("open3", "ready")];
    fs.writeFileSync(path.join(goalsDir, "state.json"), JSON.stringify({ version: 1, goals: g }));
    let fail = true;
    const flaky = async (payload) => {
      if (fail && payload.action === "create" && payload.idempotency_key === "realtime-goal:open3") return { success: false, error: "kanban down" };
      return bridge(payload);
    };
    const flakyService = new OwnerTasksService({ projectRoot: root, filesRoot: () => filesRoot, bridge: flaky, assignee: () => "default", boards: () => [] });
    const archivesBefore = calls.filter((c) => c.action === "archive_board").length;
    const first = await migrateRealtimeGoalsToTasks(root, { ...deps, bridge: flaky, service: flakyService });
    assert.equal(first.failed.length, 1);
    assert.equal(fs.existsSync(path.join(stateDir, "realtime-goals-migrated.json")), false);
    assert.equal(calls.filter((c) => c.action === "archive_board").length, archivesBefore);
    fail = false;
    // open2 is now cancelled in the state, so only open3 moves; its create is new.
    const second = await migrateRealtimeGoalsToTasks(root, { ...deps, bridge: flaky, service: flakyService });
    assert.deepEqual(second.failed, []);
    assert.deepEqual(second.migrated.map((m) => m.goalId), ["open3"]);
    assert.equal(tasks.filter((t) => t.idempotency_key === "realtime-goal:open2").length, 1);
  });
} finally {
  if (saved.goals === undefined) delete process.env.JOSHU_REALTIME_GOALS_STATE_DIR;
  else process.env.JOSHU_REALTIME_GOALS_STATE_DIR = saved.goals;
  if (saved.state === undefined) delete process.env.JOSHU_OWNER_PROJECTS_STATE_DIR;
  else process.env.JOSHU_OWNER_PROJECTS_STATE_DIR = saved.state;
  fs.rmSync(root, { recursive: true, force: true });
}

if (failed) {
  console.error(`${failed} test(s) failed`);
  process.exit(1);
}
console.log("owner projects migration: all tests passed");
