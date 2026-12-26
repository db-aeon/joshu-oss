#!/usr/bin/env node
// Unit tests of change owner-projects, groups 2 and 3: tasks on Kanban, projects, the owner message
// record, and the project block. A fake Kanban bridge keeps the boards in memory.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "owner-tasks-"));
const savedEnv = { ...process.env };
process.env.JOSHU_OWNER_PROJECTS_STATE_DIR = path.join(tmp, "state");

const { OwnerTasksService, nextStepOf } = await import("../src/ownerTasks/service.ts");
const { buildProjectBlock, PROJECT_BLOCK_MAX_CHARS } = await import("../src/ownerTasks/block.ts");
const { OwnerMessageRecord, latestWrittenOwnerChannel } = await import("../src/ownerChannel/messageRecord.ts");
const { TaskFileStore } = await import("../src/ownerTasks/taskFile.ts");
const { finishedTaskEntry } = await import("../src/ownerTasks/finishedTasks.ts");
const { resolveMergedProjectSlugSync } = await import("../src/ownerTasks/projectsStore.ts");

function fakeKanban() {
  const boards = new Map(); // slug -> Map(id -> task)
  const calls = [];
  const subs = [];
  let n = 0;
  let failNext = null;
  const board = (slug) => {
    if (!boards.has(slug)) boards.set(slug, new Map());
    return boards.get(slug);
  };
  const summary = (t) => ({ ...t, recent_comments: t.comments.slice(-5) });
  const bridge = async (p) => {
    calls.push(p);
    if (failNext && failNext === p.action) {
      failNext = null;
      return { success: false, error: `fake ${p.action} failure` };
    }
    // The real bridge answers with this error; only ensure_board makes a board.
    if (p.board && !boards.has(p.board)) return { success: false, error: `kanban board '${p.board}' does not exist` };
    const b = p.board ? board(p.board) : null;
    const task = b && p.task_id ? b.get(p.task_id) : null;
    switch (p.action) {
      case "ensure_board":
        board(p.slug);
        return { success: true };
      case "create": {
        if (p.idempotency_key) {
          for (const t of b.values()) if (t.idempotency_key === p.idempotency_key && t.status !== "archived") return { success: true, task_id: t.task_id, action_taken: "existing_active" };
        }
        const id = `t_${(++n).toString(16).padStart(6, "0")}`;
        b.set(id, {
          task_id: id, title: p.title, body: p.body, status: p.assignee ? "ready" : "todo", assignee: p.assignee ?? null,
          tenant: p.tenant ?? null, created_by: p.created_by ?? null, goal_mode: Boolean(p.goal_mode),
          idempotency_key: p.idempotency_key ?? null, block_kind: null, block_reason: null, comments: [], created_at: Math.floor(Date.now() / 1000) + n,
        });
        return { success: true, task_id: id, action_taken: "created" };
      }
      case "show":
        if (!task) return { success: false, error: `task ${p.task_id} not found` };
        return { success: true, task: summary(task) };
      case "list":
        return { success: true, tasks: [...b.values()].filter((t) => t.status !== "archived" && (!p.tenant || t.tenant === p.tenant)).map(summary) };
      case "list_tenant": {
        const out = [];
        for (const [slug, tasks] of boards) {
          if (p.prefixes?.length && !p.prefixes.some((x) => slug.startsWith(x))) continue;
          for (const t of tasks.values()) if (t.status !== "archived" && t.tenant === p.tenant) out.push({ ...summary(t), board: slug });
        }
        return { success: true, tasks: out };
      }
      case "comment":
        if (!task) return { success: false, error: "not found" };
        task.comments.push({ author: p.author, body: p.body });
        return { success: true };
      case "block":
        task.status = "blocked";
        task.block_kind = p.kind ?? null;
        task.block_reason = p.reason;
        task.block_cause = { source: "worker", reason: p.reason };
        return { success: true };
      case "unblock":
        task.status = "ready";
        task.block_kind = null;
        task.block_cause = null;
        return { success: true };
      case "complete":
        task.status = "done";
        task.completion_summary = p.comment;
        return { success: true };
      case "cancel":
        task.status = "archived";
        return { success: true };
      case "reclaim": {
        const was = task.status === "running";
        if (was) task.status = "ready";
        return { success: true, reclaimed: was };
      }
      case "notify_subscribe":
        subs.push(p);
        return { success: true };
      case "archive_board":
        boards.delete(p.slug);
        return { success: true };
      default:
        throw new Error(`unexpected action ${p.action}`);
    }
  };
  return { bridge, boards, board, calls, subs, failOnce: (a) => { failNext = a; } };
}

function makeService(kanban, extra = {}) {
  const filesRoot = path.join(tmp, "files");
  fs.mkdirSync(filesRoot, { recursive: true });
  return new OwnerTasksService({
    projectRoot: tmp,
    filesRoot: () => filesRoot,
    bridge: kanban.bridge,
    assignee: () => "default",
    boards: () => [...kanban.boards.keys()].sort(),
    ...extra,
  });
}

try {
  const k = fakeKanban();
  const svc = makeService(k);

  // A box that never had a board for project other: the first task without a project makes it.
  {
    const fresh = fakeKanban();
    const freshSvc = makeService(fresh);
    const first = await freshSvc.startTask({ title: "Find a plumber", createdBy: "owner" });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.value.board, "project-other");
    // A project that is only a folder gets its board the same way, also as the target of a merge.
    fs.mkdirSync(path.join(tmp, "files", "Projects", "garden"), { recursive: true });
    const inFolder = await freshSvc.startTask({ title: "Order seeds", project: "garden", createdBy: "owner" });
    assert.equal(inFolder.ok, true, JSON.stringify(inFolder));
    assert.equal(fresh.calls.filter((c) => c.action === "ensure_board").length, 2, "one board call for each new board");
    fs.rmSync(path.join(tmp, "files", "Projects"), { recursive: true });
  }

  // 2.1 + A2: a request for something new makes a project with a folder and a board, named in the result.
  const started = await svc.startTask({
    title: "Three quotes from contractors",
    objective: "Get three quotes for the kitchen renovation",
    newProjectName: "Kitchen renovation",
    origin: { channel: "sms", chatId: "+15550000000", messageId: "SM1" },
    createdBy: "owner",
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  const t1 = started.value;
  assert.equal(t1.project, "kitchen-renovation");
  assert.equal(t1.projectName, "Kitchen renovation");
  assert.equal(t1.projectIsNew, true);
  assert.equal(t1.board, "project-kitchen-renovation");
  assert.ok(fs.existsSync(path.join(tmp, "files", "Projects", "kitchen-renovation")), "project folder");
  const create = k.calls.find((c) => c.action === "create");
  assert.equal(create.tenant, "owner");
  // Change finished-task-lessons: the opening post of a work task asks for the task lesson.
  assert.match(create.body.replace(/\s+/g, " "), /put key lesson in the metadata of the completion/);
  assert.equal(create.goal_mode, true);
  assert.equal(create.assignee, "default");
  assert.equal(create.created_by, "owner");
  assert.equal(t1.nextStep, "companion");
  assert.equal(t1.origin.channel, "sms");

  // 2.3: the task is subscribed to the owner inbox in mode wake.
  assert.deepEqual(
    { platform: k.subs[0].platform, chat: k.subs[0].chat_id, user: k.subs[0].user_id, mode: k.subs[0].delivery_mode, task: k.subs[0].task_id },
    { platform: "joshu_inbox", chat: "owner", user: "owner", mode: "wake", task: t1.taskId },
  );

  // The same request again (same message id) does not make a second task.
  const again = await svc.startTask({ title: "Three quotes from contractors", project: "kitchen-renovation", origin: { channel: "sms", messageId: "SM1" } });
  assert.equal(again.value.taskId, t1.taskId);

  // 2.1: a task with no assignee is refused.
  const noAssignee = makeService(k, { assignee: () => "" });
  const refused = await noAssignee.startTask({ title: "Find a hotel", project: "other" });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /assignee/);

  // A request that fits no project goes into project other.
  const other = await svc.startTask({ title: "Post office hours on Saturday" });
  assert.equal(other.value.project, "other");
  assert.equal(other.value.board, "project-other");

  // 2.1: a task without a task file works with the defaults.
  const { task_id: bare } = await k.bridge({ action: "create", board: "project-other", title: "Bare", tenant: "owner", assignee: "default" });
  const bareTask = await svc.getTask(bare);
  assert.equal(bareTask.ok, true);
  assert.equal(bareTask.value.held, false);
  assert.equal(bareTask.value.origin, null);
  // A Kanban task without the owner-task mark (a track) is not a task.
  await k.bridge({ action: "create", board: "project-other", title: "Track of a mail thread", assignee: "default" });
  const listed = await svc.listTasks();
  assert.ok(!listed.value.some((t) => t.title === "Track of a mail thread"), "a track is not a task");

  // 2.1 + next step: a task that waits on another person names that person.
  const waits = await svc.waitOn(t1.taskId, "Sam", "price list");
  assert.equal(waits.value.nextStep, "other_person");
  assert.equal(waits.value.waitsOn, "Sam");
  const cleared = await svc.waitOn(t1.taskId, "", "");
  assert.equal(cleared.value.nextStep, "companion");

  // Change meeting-one-worker-all-guests: a detail of the owner restarts the work of a task that
  // waits on another person, so the work can act on a correction (a wrong address).
  await svc.waitOn(t1.taskId, "Sam", "price list");
  assert.equal(k.board(t1.board).get(t1.taskId).status, "blocked");
  const corrected = await svc.addDetail(t1.taskId, "The address is wrong, it is sam@client.example", "jchat");
  assert.equal(corrected.ok, true, JSON.stringify(corrected));
  assert.equal(corrected.value.restarted, true);
  assert.equal(corrected.value.nextStep, "companion", "the task no longer waits on Sam");
  assert.equal(corrected.value.waitsOn || "", "");
  assert.notEqual(k.board(t1.board).get(t1.taskId).status, "blocked");
  assert.ok(k.board(t1.board).get(t1.taskId).comments.some((c) => c.body === "Owner detail: The address is wrong, it is sam@client.example"));

  // A question of the work: next step the owner, with the question.
  k.board(t1.board).get(t1.taskId).status = "blocked";
  k.board(t1.board).get(t1.taskId).block_kind = "needs_input";
  k.board(t1.board).get(t1.taskId).block_cause = { source: "worker", reason: "Which of two contractors?" };
  const asked = await svc.getTask(t1.taskId);
  assert.equal(asked.value.nextStep, "owner");
  assert.equal(asked.value.question, "Which of two contractors?");

  // A8: the answer is a comment, the task continues, and it no longer waits on the owner.
  const answered = await svc.answer(t1.taskId, "the second one", "email");
  assert.equal(answered.ok, true);
  assert.equal(answered.value.nextStep, "companion");
  assert.ok(k.board(t1.board).get(t1.taskId).comments.some((c) => c.body === "Owner answer: the second one"));

  // 2.4: a detail while the worker runs is a comment and a restart of the worker.
  k.board(t1.board).get(t1.taskId).status = "running";
  const detail = await svc.addDetail(t1.taskId, "nonstop only", "sms");
  assert.equal(detail.value.restarted, true);
  assert.ok(k.calls.some((c) => c.action === "reclaim" && c.task_id === t1.taskId));
  assert.ok(k.board(t1.board).get(t1.taskId).comments.some((c) => c.body === "Owner detail: nonstop only"));

  // 8.4: a question task linked to a scheduling Kanban task: the answer reaches the linked task.
  k.board("ea-scheduling");
  const { task_id: schedId } = await k.bridge({ action: "create", board: "ea-scheduling", title: "Meet Alex", assignee: "default" });
  await k.bridge({ action: "block", board: "ea-scheduling", task_id: schedId, reason: "Tuesday or Wednesday?", kind: "needs_input" });
  const q = await svc.startTask({ title: "Meeting time with Alex", kind: "question", question: "Tuesday at 3 or Wednesday at 10?", linked: { board: "ea-scheduling", taskId: schedId }, createdBy: "worker:ea-scheduling" });
  assert.equal(q.ok, true, JSON.stringify(q));
  assert.equal(q.value.nextStep, "owner");
  assert.ok(!/key lesson/.test(k.calls.filter((c) => c.action === "create").at(-1).body), "a question task does not ask for a task lesson");
  const qa = await svc.answer(q.value.taskId, "Tuesday at 3", "slack");
  assert.equal(qa.value.nextStep, "closed");
  assert.equal(k.board("ea-scheduling").get(schedId).status, "ready", "linked Kanban task unblocked");
  assert.ok(k.board("ea-scheduling").get(schedId).comments.some((c) => c.body === "Owner answer: Tuesday at 3"));

  // 2.2: a failed Kanban call returns an error and changes nothing.
  k.failOnce("complete");
  const failed = await svc.complete(t1.taskId, "", "sms");
  assert.equal(failed.ok, false);
  assert.notEqual(k.board(t1.board).get(t1.taskId).status, "done");
  const done = await svc.complete(t1.taskId, "", "sms");
  assert.equal(done.value.nextStep, "closed");

  // A9 skip: held, still listed.
  const priceList = await svc.startTask({ title: "Price list", project: "other" });
  const held = await svc.hold(priceList.value.taskId, true, "sms");
  assert.equal(held.value.held, true);
  assert.ok((await svc.listTasks()).value.some((t) => t.taskId === priceList.value.taskId));

  // 2.5: delete stops the task, takes it off the list, and tells the team.
  const notices = [];
  const teamSvc = makeService(k, { teamNotice: async (n) => { notices.push(n); } });
  const teamTask = await teamSvc.startTask({ title: "Draft the launch post", board: "team-studio", createdBy: "team:studio" });
  assert.equal(teamTask.ok, true, JSON.stringify(teamTask));
  assert.equal(teamTask.value.board, "team-studio");
  const deleted = await teamSvc.remove(teamTask.value.taskId, "", "sms");
  assert.equal(deleted.value.status, "archived");
  assert.equal(notices.length, 1);
  assert.equal(notices[0].teamSlug, "studio");
  assert.ok(!(await teamSvc.listTasks()).value.some((t) => t.taskId === teamTask.value.taskId), "deleted task is not listed");

  // 2.6: the morning cleanup removes the file of a Kanban task that is gone.
  const files = new TaskFileStore(path.join(tmp, "state", "tasks"));
  k.board("project-other").delete(priceList.value.taskId);
  const cleanup = await svc.cleanupTaskFiles();
  assert.ok(cleanup.removed.includes(priceList.value.taskId));
  assert.equal(await files.read(priceList.value.taskId), null);

  // 3.1 rename: a new project, the open tasks move, the old project is archived.
  const hotel = await svc.startTask({ title: "Hotel near the conference", newProjectName: "Chicago" });
  const renamed = await svc.renameProject("chicago", "Board meeting trip");
  assert.equal(renamed.ok, true, JSON.stringify(renamed));
  assert.equal(renamed.value.slug, "board-meeting-trip");
  const afterRename = (await svc.listTasks({ project: "board-meeting-trip" })).value;
  assert.equal(afterRename.length, 1);
  assert.equal(afterRename[0].title, "Hotel near the conference");
  assert.notEqual(afterRename[0].taskId, hotel.value.taskId);
  assert.ok(!k.boards.has("project-chicago"), "old board archived");
  assert.ok((await svc.findProject("chicago")).slug === "board-meeting-trip", "old slug follows the merge");

  // 3.1 merge.
  await svc.startTask({ title: "Book the hotel", newProjectName: "Hotel" });
  const merged = await svc.mergeProject("hotel", "board-meeting-trip");
  assert.equal(merged.ok, true);
  assert.equal((await svc.listTasks({ project: "board-meeting-trip" })).value.length, 2);
  assert.ok(!(await svc.listProjects()).some((p) => p.slug === "hotel"));
  // Mail ingress of a thread of a merged project files into the new project.
  assert.equal(resolveMergedProjectSlugSync(path.join(tmp, "state", "projects.json"), "hotel"), "board-meeting-trip");
  assert.equal(resolveMergedProjectSlugSync(path.join(tmp, "state", "projects.json"), "chicago"), "board-meeting-trip");
  assert.equal(resolveMergedProjectSlugSync(path.join(tmp, "state", "projects.json"), "unknown"), "unknown");

  // 3.2: the owner message record keeps messages of each channel in order.
  const record = new OwnerMessageRecord(path.join(tmp, "record.jsonl"));
  await record.append({ channel: "sms", direction: "in", text: "first", at: "2026-11-30T10:00:00Z" });
  await record.append({ channel: "slack", direction: "in", text: "second", at: "2026-11-30T10:01:00Z" });
  await record.append({ channel: "email", direction: "in", text: "third", at: "2026-11-30T10:02:00Z" });
  await record.append({ channel: "sms", direction: "out", text: "reply", outboxItemId: "ob_1" });
  await record.markDelivered("ob_1", false);
  const recent = await record.recent();
  assert.deepEqual(recent.map((m) => m.channel), ["sms", "slack", "email", "sms"]);
  assert.equal(recent[3].delivered, false);
  assert.equal(latestWrittenOwnerChannel(recent, Date.parse("2026-11-30T11:00:00Z")).channel, "email");

  // 3.3: 60 projects stay under 4,000 characters and keep the most recent ones.
  const now = Date.parse("2026-11-30T12:00:00Z");
  const projects = Array.from({ length: 60 }, (_, i) => ({
    slug: `project-number-${i}`, name: `Project number ${i} with a long name`, board: `project-project-number-${i}`,
    archived: false, mergedInto: null, createdAt: new Date(now - (60 - i) * 3600_000).toISOString(),
  }));
  const tasks = projects.map((p, i) => ({
    taskId: `t_${i}`, board: p.board, project: p.slug, projectName: p.name, title: `A task with a fairly long title number ${i}`,
    kind: "work", status: "ready", nextStep: i % 3 === 0 ? "owner" : "companion", waitsOn: "", held: false, namedChannel: null,
    question: i % 3 === 0 ? `Question ${i}?` : null, result: null, createdBy: "owner", origin: null, linked: null, createdAt: p.createdAt,
  }));
  const messages = [{ at: new Date(now - 60_000).toISOString(), channel: "sms", chat: "", thread: "", direction: "in", text: "x", project: "project-number-59", taskId: "", delivered: null, outboxItemId: "" }];
  const block = buildProjectBlock({ projects, tasks, messages, now });
  assert.ok(block.length <= PROJECT_BLOCK_MAX_CHARS, `block is ${block.length} characters`);
  assert.ok(block.includes("Project number 59 with a long name"), "most recent project kept");
  assert.ok(!block.includes("Project number 0 with a long name"), "oldest project left out");
  assert.match(block, /talked last about project Project number 59/);
  assert.match(block, /text message/);

  // A project whose files changed recently (mail ingress) is active even without a task.
  const mailOnly = buildProjectBlock({
    projects: [{ slug: "acme-deal", name: "Acme deal", board: "project-acme-deal", archived: false, mergedInto: null, createdAt: null, updatedAt: new Date(now - 3600_000).toISOString() }],
    tasks: [], messages: [], now,
  });
  assert.match(mailOnly, /Acme deal/);

  // A task done in the last 24 hours shows with its result; an older one does not.
  const doneBlock = buildProjectBlock({
    projects: [{ slug: "chicago", name: "Chicago trip", board: "project-chicago", archived: false, mergedInto: null, createdAt: null }],
    tasks: [
      { taskId: "t_d1", board: "project-chicago", project: "chicago", projectName: "Chicago trip", title: "Nonstop flight", kind: "work", status: "done", nextStep: "closed", waitsOn: "", held: false, namedChannel: null, question: null, result: "United 7:10, $214", createdBy: "owner", origin: null, linked: null, createdAt: null, completedAt: new Date(now - 3600_000).toISOString() },
      { taskId: "t_d2", board: "project-chicago", project: "chicago", projectName: "Chicago trip", title: "Old hotel search", kind: "work", status: "done", nextStep: "closed", waitsOn: "", held: false, namedChannel: null, question: null, result: "Hotel X", createdBy: "owner", origin: null, linked: null, createdAt: null, completedAt: new Date(now - 3 * 86400_000).toISOString() },
    ],
    messages: [], now,
  });
  assert.match(doneBlock, /Done in the last 24 hours:\n- Chicago trip: Nonstop flight\. Result: United 7:10, \$214/);
  assert.ok(!doneBlock.includes("Old hotel search"));

  // Owner reminders: a turn sees which one went out last, and that a later task message came after it.
  {
    const ago = (minutes) => new Date(now - minutes * 60_000).toISOString();
    const reminder = (id, title, minutes, extra = {}) => ({
      id, title, text: `Text of ${title}`, schedule: "0 9 * * *", kind: "recurring", createdAt: ago(9000), scriptName: "", status: "active",
      runs: [{ at: ago(minutes), result: "delivered", channel: "sms" }], ...extra,
    });
    const reminders = [
      reminder("r_old", "Vitamins", 30),
      reminder("r_new", "Plants", 5),
      reminder("r_stopped", "Gutters", 2, { status: "retired", retiredReason: "owner_done" }),
      reminder("r_once", "Passport", 60, { kind: "one_time", status: "retired", retiredReason: "one_time" }),
      reminder("r_yesterday", "Tires", 26 * 60),
      reminder("r_failed", "Dentist", 1, { runs: [{ at: ago(1), result: "failed", error: "x" }] }),
    ];
    const withReminders = buildProjectBlock({ projects: [], tasks: [], messages: [], reminders, now });
    assert.match(withReminders, /newest first:\n- \[r_new\] Plants, sent by text message at .*\n- \[r_old\] Vitamins.*\n- \[r_once\] Passport.*nothing to stop.*\nA short "done" now is about the first one/);
    assert.ok(!/Gutters|Tires|Dentist/.test(withReminders), withReminders);
    const out = (minutes, delivered) => ({ at: ago(minutes), channel: "sms", chat: "", thread: "", direction: "out", text: "x", project: "p", taskId: "t_q", delivered, outboxItemId: "" });
    const nudged = buildProjectBlock({ projects: [], tasks: [], messages: [out(1, true)], reminders, now });
    assert.match(nudged, /message about task \[t_q\], so a short "done" is about that task and stops no reminder/);
    for (const m of [out(1, false), out(10, true)]) {
      assert.match(buildProjectBlock({ projects: [], tasks: [], messages: [m], reminders, now }), /is about the first one/);
    }
    assert.ok(!buildProjectBlock({ projects: [], tasks: [], messages: [], now }).includes("Owner reminders"));
  }

  // nextStepOf: a system stop is the companion's next step, not a question.
  assert.equal(nextStepOf({ status: "blocked", block_kind: null, block_cause: { source: "system" } }, null), "companion");

  // Change owner-email-companion-turn, group 2: a to-do has no assignee and no next step, the block
  // counts it apart, task_begin starts a work task and closes the to-do.
  {
    const kt = fakeKanban();
    const st = makeService(kt);
    const todo = await st.startTask({
      title: "Blog posts for March",
      objective: "Write the blog posts for March",
      newProjectName: "Marketing",
      kind: "todo",
      origin: { channel: "email", threadId: "thr-1", messageId: "msg-1" },
      createdBy: "owner",
    });
    assert.equal(todo.ok, true, JSON.stringify(todo));
    const made = kt.calls.find((c) => c.action === "create");
    assert.equal(made.assignee, undefined, "a to-do has no assignee, so no worker runs it");
    assert.equal(made.goal_mode, false);
    assert.equal(kt.subs.length, 0, "a to-do is not subscribed to the owner inbox");
    assert.match(made.body, /No worker runs it/);
    assert.ok(!/key lesson/.test(made.body), "a to-do does not ask for a task lesson");
    assert.equal(todo.value.kind, "todo");
    assert.equal(todo.value.nextStep, "none", "a to-do has no next step");
    assert.equal(nextStepOf({ status: "todo" }, { kind: "todo" }), "none");
    assert.equal(nextStepOf({ status: "done" }, { kind: "todo" }), "closed");

    const work = await st.startTask({ title: "Hotel near the venue", project: "marketing", createdBy: "owner" });
    assert.match(kt.calls.filter((c) => c.action === "create").at(-1).body, /pass kanbanTaskId/, "a work task tells its worker to pass its id on a send");
    const listed = await st.listTasks();
    const block = buildProjectBlock({
      projects: [{ slug: "marketing", name: "Marketing", board: "project-marketing", archived: false, mergedInto: null, createdAt: new Date().toISOString() }],
      tasks: listed.value,
      messages: [],
      now: Date.now(),
    });
    assert.match(block, /Marketing \(slug marketing\): 1 in work, 1 to-do\./, block);
    assert.match(block, /Blog posts for March \[t_[0-9a-f]+, to-do\]/);
    assert.ok(!/Open questions to the owner/.test(block), "a to-do is no question to the owner");

    // A failed start leaves the to-do open.
    kt.failOnce("create");
    const failed = await st.beginTodo(todo.value.taskId, "go ahead", "sms");
    assert.equal(failed.ok, false);
    assert.equal((await st.getTask(todo.value.taskId)).value.nextStep, "none");

    const begun = await st.beginTodo(todo.value.taskId, "go ahead, keep them short", "sms", { channel: "sms", chatId: "+15550000000" });
    assert.equal(begun.ok, true, JSON.stringify(begun));
    assert.equal(begun.value.kind, "work");
    assert.equal(begun.value.project, "marketing");
    assert.equal(begun.value.nextStep, "companion");
    assert.equal(begun.value.todoTaskId, todo.value.taskId);
    const begunCreate = kt.calls.filter((c) => c.action === "create").at(-1);
    assert.equal(begunCreate.assignee, "default");
    assert.match(begunCreate.body, /Write the blog posts for March/);
    assert.match(begunCreate.body, /keep them short/);
    assert.equal((await st.getTask(todo.value.taskId)).value.nextStep, "closed", "the to-do is closed after its start");
    const { isNudgeableOwnerTask, sweepOwnerTaskCandidates } = await import("../src/proactive/sweep.ts");
    const { factoryProactiveState } = await import("../src/proactive/state.ts");
    assert.equal(isNudgeableOwnerTask({ nextStep: "none", held: false, waitsOn: "" }), false, "no nudge about a to-do");

    // Change owner-projects-always-on: an old blocked Kanban task that is not a task of the owner gets no
    // nudge, also with block kind needs_input: a track, a setup step, and an owner-reply card.
    const kn = fakeKanban();
    const sn = makeService(kn);
    const sweep = () => sweepOwnerTaskCandidates({ tasks: sn, filesRoot: path.join(tmp, "files"), state: factoryProactiveState("2026-12-12") });
    for (const board of ["project-harbor", "ea-onboarding", "ea-owner-reply", "ea-scheduling"]) {
      kn.board(board);
      const made = await kn.bridge({ action: "create", board, title: `Old card on ${board}`, body: "x", assignee: "default" });
      await kn.bridge({ action: "block", board, task_id: made.task_id, kind: "needs_input", reason: "awaiting owner" });
    }
    assert.deepEqual(await sweep(), []);
    const asked = await sn.startTask({ title: "Pick a hotel", kind: "question", question: "The Hilton or the Hyatt?", project: "other" });
    assert.equal(asked.ok, true, JSON.stringify(asked));
    assert.deepEqual((await sweep()).map((c) => c.taskId), [asked.value.taskId], "the question of a task of the owner does");
    const notTodo = await st.beginTodo(work.value.taskId, "", "sms");
    assert.equal(notTodo.ok, false);
    assert.match(notTodo.error, /not a to-do/);
  }

  // 2.2: each MCP tool calls its route; a failed call returns an error (the HTTP helper throws).
  // 3.2: the reply of an outsider reaches the task that wrote to the outsider.
  {
    const { waitsOnSender } = await import("../src/ownerTasks/service.ts");
    assert.equal(waitsOnSender("Sam", "Sam Lee <sam@supplier.example>"), true);
    assert.equal(waitsOnSender("sam@supplier.example", "sam@supplier.example"), true);
    assert.equal(waitsOnSender("Dana", "Sam Lee <sam@supplier.example>"), false);
    assert.equal(waitsOnSender("", "Sam Lee <sam@supplier.example>"), false);

    const priced = await svc.startTask({ title: "Price list from Sam", project: "other", origin: { channel: "email", chatId: "t-1", messageId: "m-1" } });
    await svc.waitOn(priced.value.taskId, "Sam", "price list");
    const reply = await svc.outsiderReply(priced.value.taskId, "Sam Lee <sam@supplier.example>", "Here is the price list.");
    assert.equal(reply.ok, true);
    assert.equal(reply.value.unblocked, true, "the task waited on Sam and continues");
    assert.equal(reply.value.waitsOn, "", "the task no longer waits on Sam");
    const comments = k.board(priced.value.board).get(priced.value.taskId).comments;
    assert.match(comments.at(-1).body, /^## Reply from Sam Lee <sam@supplier\.example>\n\nHere is the price list\./);

    const other = await svc.startTask({ title: "Hotel in Lisbon", project: "other" });
    await svc.waitOn(other.value.taskId, "Dana", "dates");
    const notWaiting = await svc.outsiderReply(other.value.taskId, "Sam <sam@supplier.example>", "Hi");
    assert.equal(notWaiting.value.unblocked, false, "a task that waits on somebody else stays blocked");
    assert.equal(notWaiting.value.waitsOn, "Dana");

    await svc.complete(priced.value.taskId, "done", "sms");
    const closed = await svc.outsiderReply(priced.value.taskId, "Sam <sam@supplier.example>", "One more thing");
    assert.equal(closed.ok, false, "a closed task gets no handoff");
    assert.equal(closed.status, 409);
  }

  const { OWNER_PROJECTS_TOOLS, handleOwnerProjectsTool } = await import("./lib/owner-projects-mcp.mjs");
  const seen = [];
  const http = {
    post: async (p, b) => { seen.push(["POST", p, b]); return { ok: true }; },
    get: async (p) => { seen.push(["GET", p]); return { ok: true }; },
  };
  const toolArgs = {
    task_start: { title: "x" }, task_list: { project: "other" }, task_answer: { taskId: "t_1", answer: "yes" },
    task_channel_set: { taskId: "t_1", channel: "sms" },
    task_add_detail: { taskId: "t_1", detail: "nonstop" }, task_wait_on: { taskId: "t_1", person: "Sam" },
    task_complete: { taskId: "t_1" }, task_delete: { taskId: "t_1" }, task_hold: { taskId: "t_1" }, task_begin: { taskId: "t_1", words: "go" },
    project_list: {}, project_create: { name: "A" }, project_rename: { project: "a", name: "B" }, project_merge: { project: "a", into: "b" },
    nudge_settings: { nudges: "fewer" },
  };
  for (const tool of OWNER_PROJECTS_TOOLS) {
    assert.ok(toolArgs[tool.name], `test args for ${tool.name}`);
    await handleOwnerProjectsTool(tool.name, toolArgs[tool.name], http);
  }
  assert.deepEqual(seen.map((c) => `${c[0]} ${c[1]}`), [
    "POST /api/owner-projects/tasks", "POST /api/owner-projects/tasks/t_1/channel", "GET /api/owner-projects/tasks?project=other", "POST /api/owner-projects/tasks/t_1/answer",
    "POST /api/owner-projects/tasks/t_1/detail", "POST /api/owner-projects/tasks/t_1/wait-on", "POST /api/owner-projects/tasks/t_1/complete",
    "POST /api/owner-projects/tasks/t_1/delete", "POST /api/owner-projects/tasks/t_1/hold", "POST /api/owner-projects/tasks/t_1/begin",
    "GET /api/owner-projects/projects",
    "POST /api/owner-projects/projects", "POST /api/owner-projects/projects/a/rename", "POST /api/owner-projects/projects/a/merge",
    "POST /api/proactive/settings",
  ]);
  await assert.rejects(handleOwnerProjectsTool("task_complete", {}, http), /taskId required/);
  // 1.3: task_start passes the named channel, and task_channel_set needs a task and a channel.
  seen.length = 0;
  await handleOwnerProjectsTool("task_start", { title: "Hotels in Austin", namedChannel: "sms" }, http);
  assert.equal(seen[0][2].namedChannel, "sms");
  await handleOwnerProjectsTool("task_channel_set", { taskId: "t_9", channel: "none" }, http);
  assert.deepEqual(seen[1], ["POST", "/api/owner-projects/tasks/t_9/channel", { channel: "none" }]);
  await assert.rejects(handleOwnerProjectsTool("task_channel_set", { taskId: "t_9" }, http), /channel required/);
  const channelTool = OWNER_PROJECTS_TOOLS.find((t) => t.name === "task_channel_set");
  assert.match(channelTool.description, /text me when it's done/);
  assert.deepEqual(channelTool.inputSchema.required, ["taskId", "channel"]);
  await assert.rejects(handleOwnerProjectsTool("task_complete", { taskId: "t_1" }, { post: async () => { throw new Error("HTTP 502"); } }), /502/);

  // The task list of all projects comes from one bridge call (the project block reads it on each turn).
  const before = k.calls.length;
  await svc.listTasks();
  const listCalls = k.calls.slice(before).filter((c) => c.action === "list" || c.action === "list_tenant");
  assert.deepEqual(listCalls.map((c) => c.action), ["list_tenant"]);

  // The warm snapshot answers without the bridge until a change makes it old.
  await svc.refreshTaskSnapshot();
  const callsBefore = k.calls.length;
  const snap = await svc.allTasksSnapshot();
  assert.equal(k.calls.length, callsBefore, "snapshot read needs no bridge call");
  assert.ok(snap.some((t) => t.status === "done"), "closed tasks are in the snapshot");
  svc.invalidateTaskSnapshot();
  await svc.allTasksSnapshot();
  assert.ok(k.calls.length > callsBefore, "after a change the snapshot is read again");

  // Change owner-direct-channels, tasks 1.1 and 1.2: the named channel of a task.
  {
    const { normalizeTaskFile } = await import("../src/ownerTasks/taskFile.ts");
    const { onTaskChannelChanged } = await import("../src/ownerTasks/service.ts");
    const { registerOwnerProjectsRoutes } = await import("../src/ownerTasks/routes.ts");

    // 1.1: an old file with the callback yes reads as named channel call, and the old field goes.
    const old = normalizeTaskFile({ taskId: "t_old", board: "project-other", project: "other", callbackYes: true }, "t_old");
    assert.equal(old.namedChannel, "call");
    assert.equal("callbackYes" in old, false, "the old field is not kept");
    assert.equal(normalizeTaskFile({ callbackYes: false }, "t_x").namedChannel, null);
    assert.equal(normalizeTaskFile({}, "t_x").namedChannel, null);
    for (const channel of ["sms", "email", "call", "slack", "telegram"]) {
      assert.equal(normalizeTaskFile({ namedChannel: channel }, "t_x").namedChannel, channel, channel);
      assert.equal(normalizeTaskFile({ namedChannel: channel, callbackYes: true }, "t_x").namedChannel, channel, `${channel} wins over the old yes`);
    }
    assert.equal(normalizeTaskFile({ namedChannel: "jchat" }, "t_x").namedChannel, null, "jChat is not a direct channel");
    assert.equal(normalizeTaskFile({ namedChannel: null, callbackYes: true }, "t_x").namedChannel, null, "a cleared channel stays cleared");

    // The task store reads an old file the same way, and the next write drops callbackYes.
    const kc = fakeKanban();
    const notTelegram = (channel) => channel !== "telegram";
    const sc = makeService(kc, { channelSetUp: notTelegram });
    const t = await sc.startTask({ title: "Hotels in Austin", project: "other" });
    assert.equal(t.value.namedChannel, null);
    const { taskFilesDir } = await import("../src/ownerTasks/paths.ts");
    const filePath = path.join(taskFilesDir(tmp), `${t.value.taskId}.json`);
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    delete raw.namedChannel;
    raw.callbackYes = true;
    fs.writeFileSync(filePath, JSON.stringify(raw));
    assert.equal((await sc.getTask(t.value.taskId)).value.namedChannel, "call", "an old file on disk reads as call");

    // 1.1: setNamedChannel sets, changes, and clears; a channel that is not set up is refused.
    const changed = [];
    const off = onTaskChannelChanged((taskId, channel) => changed.push([taskId, channel]));
    for (const channel of ["sms", "email", "call", "slack"]) {
      const set = await sc.setNamedChannel(t.value.taskId, channel);
      assert.equal(set.ok, true, JSON.stringify(set));
      assert.equal(set.value.namedChannel, channel);
    }
    const written = JSON.parse(fs.readFileSync(filePath, "utf8"));
    assert.equal(written.namedChannel, "slack");
    assert.equal("callbackYes" in written, false, "the write dropped the old field");
    const refused = await sc.setNamedChannel(t.value.taskId, "telegram");
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 409);
    assert.match(refused.error, /Telegram is not set up on this box/);
    assert.equal((await sc.getTask(t.value.taskId)).value.namedChannel, "slack", "the task keeps its earlier channel");
    const clearedChannel = await sc.setNamedChannel(t.value.taskId, null);
    assert.equal(clearedChannel.value.namedChannel, null);
    assert.equal((await sc.setNamedChannel("t_missing", "sms")).status, 404);
    assert.deepEqual(changed.map((c) => c[1]), ["sms", "email", "call", "slack", null], "each write tells the listeners, a refused one does not");
    assert.ok(changed.every((c) => c[0] === t.value.taskId));

    // The old callback route writes the named channel call (yes) or null (no).
    assert.equal((await sc.setCallback(t.value.taskId, true)).value.namedChannel, "call");
    assert.equal((await sc.setCallback(t.value.taskId, false)).value.namedChannel, null);

    // 1.3: task_start saves a named channel that is set up, and starts without one that is not.
    const texted = await sc.startTask({ title: "Find three hotels in Austin", project: "other", namedChannel: "sms", origin: { channel: "email", messageId: "m-austin" } });
    assert.equal(texted.ok, true);
    assert.equal(texted.value.namedChannel, "sms");
    assert.equal(texted.value.namedChannelWarning, undefined);
    const noTelegram = await sc.startTask({ title: "Send it on Telegram", project: "other", namedChannel: "telegram" });
    assert.equal(noTelegram.ok, true, "the start does not fail");
    assert.equal(noTelegram.value.namedChannel, null);
    assert.match(noTelegram.value.namedChannelWarning, /Telegram is not set up on this box/);

    // 1.2: the route sets, clears, refuses a channel that is not set up, and refuses an unknown value.
    const express = (await import("express")).default;
    const app = express();
    app.use(express.json());
    const router = express.Router();
    registerOwnerProjectsRoutes(router, () => sc);
    app.use(router);
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = async (p, b) => {
      const res = await fetch(`${base}${p}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) });
      return { status: res.status, json: await res.json() };
    };
    try {
      // A value of the old switch in the box environment changes nothing, and the status route still
      // answers the services that run the code of release 0.1.70.
      process.env.JOSHU_OWNER_PROJECTS = "false";
      assert.deepEqual(await (await fetch(`${base}/api/owner-projects/status`)).json(), { ok: true, enabled: true });
      assert.equal((await fetch(`${base}/api/owner-projects/block`)).status, 200);
      delete process.env.JOSHU_OWNER_PROJECTS;

      const id = t.value.taskId;
      changed.length = 0;
      const set = await post(`/api/owner-projects/tasks/${id}/channel`, { channel: "sms" });
      assert.equal(set.status, 200);
      assert.equal(set.json.task.namedChannel, "sms");
      const changedLater = await post(`/api/owner-projects/tasks/${id}/channel`, { channel: "email" });
      assert.equal(changedLater.json.task.namedChannel, "email", "scenario Channel changed later");
      const tg = await post(`/api/owner-projects/tasks/${id}/channel`, { channel: "telegram" });
      assert.equal(tg.status, 409);
      assert.equal(tg.json.ok, false);
      assert.match(tg.json.error, /Telegram is not set up on this box, so the task keeps its channel/);
      assert.equal((await sc.getTask(id)).value.namedChannel, "email", "scenario Channel not set up");
      const unknown = await post(`/api/owner-projects/tasks/${id}/channel`, { channel: "pigeon" });
      assert.equal(unknown.status, 400);
      assert.equal((await post(`/api/owner-projects/tasks/${id}/channel`, {})).status, 400, "no channel");
      assert.equal((await post(`/api/owner-projects/tasks/${id}/channel`, { channel: "jchat" })).status, 400, "jChat is not a direct channel");
      const clear = await post(`/api/owner-projects/tasks/${id}/channel`, { channel: "none" });
      assert.equal(clear.status, 200);
      assert.equal(clear.json.task.namedChannel, null);
      const yes = await post(`/api/owner-projects/tasks/${id}/callback`, { yes: true });
      assert.equal(yes.json.task.namedChannel, "call", "the old callback route writes call");
      const no = await post(`/api/owner-projects/tasks/${id}/callback`, { yes: false });
      assert.equal(no.json.task.namedChannel, null);
      assert.deepEqual(changed.map((c) => c[1]), ["sms", "email", null, "call", null], "the outbox hears each change");
      const started = await post("/api/owner-projects/tasks", { title: "Book the dentist", project: "other", namedChannel: "email" });
      assert.equal(started.status, 201);
      assert.equal(started.json.task.namedChannel, "email");
      const startedOdd = await post("/api/owner-projects/tasks", { title: "Book the barber", project: "other", namedChannel: "pigeon" });
      assert.equal(startedOdd.status, 201, "an unknown channel does not stop the start");
      assert.equal(startedOdd.json.task.namedChannel, null);
    } finally {
      off();
      server.close();
    }
  }

  // Change box-history-cleanup: finished task entries in the journal, and the archive of quiet
  // project boards. The fake bridge answers board_activity from a table; the rest is fakeKanban.
  {
    const root = fs.mkdtempSync(path.join(tmp, "history-"));
    const filesRoot = path.join(root, "files");
    for (const slug of ["personal-tesla-tradein", "old-trip", "done-only", "waiting", "recent"]) {
      fs.mkdirSync(path.join(filesRoot, "Projects", slug), { recursive: true });
    }
    const nowMs = Date.parse("2026-12-19T16:00:00Z");
    const sec = (iso) => Date.parse(iso) / 1000;
    const daysAgo = (d) => Math.floor(nowMs / 1000) - d * 86400;
    const research = {
      task_id: "t_res001", title: "Compare trade-in offers", completed_at: sec("2026-12-18T22:00:00Z"),
      summary: "Found three dealers with a trade-in offer",
      metadata: { dealers: 3, lesson: "The site of Dealer A blocks the browser.\nA phone call got the quote. Next time call first." },
      last_comment: "Offers: Dealer A 21k, Dealer B 20.5k, Dealer C 19.8k.",
    };
    const otherTask = { task_id: "t_oth001", title: "Find the octopus story", completed_at: sec("2026-12-18T20:00:00Z"), summary: "It is on the Desktop", metadata: null, last_comment: null };
    const monthsAgo = { task_id: "t_old001", title: "Book the hotel\nin Rome", completed_at: sec("2026-09-01T18:00:00Z"), summary: "Booked", metadata: null, last_comment: "x".repeat(2500) };
    const table = {
      "project-personal-tesla-tradein": { open_tasks: 0, last_change_at: daysAgo(1), finished: [research] },
      "project-other": { open_tasks: 0, last_change_at: daysAgo(40), finished: [otherTask] },
      "project-old-trip": { open_tasks: 0, last_change_at: daysAgo(40), finished: [monthsAgo] },
      "project-done-only": { open_tasks: 0, last_change_at: daysAgo(35), finished: [] },
      "project-waiting": { open_tasks: 1, last_change_at: daysAgo(50), finished: [] },
      "project-recent": { open_tasks: 0, last_change_at: daysAgo(10), finished: [] },
      "team-acme": { open_tasks: 0, last_change_at: daysAgo(90), finished: [] },
    };
    const k = fakeKanban();
    for (const slug of Object.keys(table)) k.board(slug);
    const activityCalls = [];
    const saveCalls = [];
    let saveFails = false;
    const bridge = async (p) => {
      if (p.action !== "board_activity") return k.bridge(p);
      activityCalls.push(p);
      return {
        success: true,
        boards: p.boards.map((board) => {
          const row = table[board];
          if (!row || !k.boards.has(board)) return { board, live: false };
          const finished = row.finished.filter((t) => p.finished_after === undefined || t.completed_at > p.finished_after);
          return { board, live: true, ...row, finished };
        }),
      };
    };
    const svc = new OwnerTasksService({
      projectRoot: tmp, filesRoot: () => filesRoot, bridge, assignee: () => "default",
      boards: () => [...k.boards.keys()].sort(), now: () => nowMs,
      saveMemories: async (items) => {
        saveCalls.push(items);
        if (saveFails) throw new Error("Hindsight save failed with status 503");
      },
    });
    const tz = "America/Los_Angeles";
    const journal = (slug, day) => fs.readFileSync(path.join(filesRoot, "Projects", slug, `journal_${day}.md`), "utf8");

    // Scenario "Research task finished", "Task in project other", "First run on a box".
    const first = await svc.writeFinishedTaskEntries({ since: null, timezone: tz });
    assert.deepEqual(first.failed, []);
    assert.deepEqual(first.written, ["t_old001", "t_oth001", "t_res001"], "oldest first");
    assert.equal(first.through, research.completed_at);
    assert.equal(activityCalls[0].tenant, "owner");
    assert.equal(activityCalls[0].untenanted_without_key, true, "a task with no tenant and no idempotency key counts too");
    assert.ok(!("finished_after" in activityCalls[0]), "the first run asks for every finished task");
    assert.ok(!activityCalls[0].boards.includes("team-acme"), "a team board is not read");
    assert.ok(activityCalls[0].boards.includes("project-other"));
    const tesla = journal("personal-tesla-tradein", "2026-12-18");
    assert.match(tesla, /^## Finished task: Compare trade-in offers \(t_res001\)$/m);
    assert.match(tesla, /^Finished: 2026-12-18 14:00 \(America\/Los_Angeles\)$/m, "the owner-local day and time");
    assert.match(tesla, /^Summary: Found three dealers with a trade-in offer$/m);
    assert.match(tesla, /^- dealers: 3$/m);
    // Change finished-task-lessons: the task lesson has its own line, after the summary and before the details.
    assert.match(tesla, /^Lesson: The site of Dealer A blocks the browser\. A phone call got the quote\. Next time call first\.$/m);
    assert.ok(tesla.indexOf("Lesson:") > tesla.indexOf("Summary:") && tesla.indexOf("Lesson:") < tesla.indexOf("Details:"));
    assert.ok(!/^- lesson:/m.test(tesla), "the task lesson is not repeated under the details");
    assert.ok(!journal("other", "2026-12-18").includes("Lesson:"), "a task without a task lesson has no line Lesson:");
    const listLesson = finishedTaskEntry({ ...research, metadata: { lesson: ["Call first.", "Ask for the VIN."] } }, tz);
    assert.ok(!listLesson.includes("Lesson:") && listLesson.includes('- lesson: ["Call first.","Ask for the VIN."]'), "a lesson that is not text stays in the details");
    assert.match(tesla, /Dealer A 21k/);
    assert.match(journal("other", "2026-12-18"), /## Finished task: Find the octopus story \(t_oth001\)/);
    const rome = journal("old-trip", "2026-09-01");
    assert.match(rome, /## Finished task: Book the hotel in Rome \(t_old001\)/, "the title is one line");
    assert.ok(!rome.includes("x".repeat(2001)), "each part is cut at 2,000 characters");

    // Change finished-task-lessons: the save step sends one memory item for each finished task,
    // oldest first, with the task id as the document id, from the report of the journal step.
    {
      const tzSave = "America/Los_Angeles";
      const saved = await svc.saveFinishedTaskEntries({ boards: first.boards, since: null, timezone: tzSave });
      assert.equal(saved.error, null);
      assert.deepEqual(saved.saved, ["t_old001", "t_oth001", "t_res001"], "oldest first");
      assert.equal(saved.through, research.completed_at);
      assert.equal(saveCalls.length, 1, "one save call for the run");
      const item = saveCalls[0].find((i) => i.document_id === "t_res001");
      assert.equal(item.context, "Finished task of project personal-tesla-tradein");
      assert.deepEqual(item.metadata, { project: "personal-tesla-tradein", task_id: "t_res001" });
      assert.equal(item.timestamp, "2026-12-18T22:00:00.000Z");
      assert.match(item.content, /^## Finished task: Compare trade-in offers \(t_res001\)/);
      assert.match(item.content, /^Lesson: /m, "the memory item holds the task lesson");
      // A second run with the stored time sends nothing.
      const again = await svc.saveFinishedTaskEntries({ boards: first.boards, since: saved.through, timezone: tzSave });
      assert.deepEqual(again, { saved: [], error: null, through: saved.through });
      assert.equal(saveCalls.length, 1);
      // A failed save keeps the old time, and the next run sends the same items.
      saveFails = true;
      const failed = await svc.saveFinishedTaskEntries({ boards: first.boards, since: otherTask.completed_at, timezone: tzSave });
      assert.equal(failed.through, otherTask.completed_at);
      assert.match(failed.error, /503/);
      saveFails = false;
      const retried = await svc.saveFinishedTaskEntries({ boards: first.boards, since: failed.through, timezone: tzSave });
      assert.deepEqual(retried.saved, ["t_res001"]);
      assert.deepEqual(saveCalls[1].map((i) => i.document_id), saveCalls[2].map((i) => i.document_id), "the same items again");
      // A team board or a board that is no project gets no save.
      const none = await svc.saveFinishedTaskEntries({
        boards: [{ board: "team-acme", live: true, finished: [research] }], since: null, timezone: tzSave,
      });
      assert.deepEqual(none.saved, []);

      // At most 50 in a run, and a run does not end inside a group with the same finish time.
      const { nextFinishedTasksToSave } = await import("../src/ownerTasks/finishedTasks.ts");
      const many = Array.from({ length: 60 }, (_, i) => ({ task: { task_id: `t_${String(i).padStart(3, "0")}`, completed_at: 1000 + i } }));
      const batch = nextFinishedTasksToSave(many, null);
      assert.equal(batch.length, 50);
      assert.equal(batch.at(-1).task.completed_at, 1049);
      assert.deepEqual(nextFinishedTasksToSave(many, 1049).map((x) => x.task.completed_at), many.slice(50).map((x) => x.task.completed_at));
      const tied = many.map((x, i) => ({ task: { ...x.task, completed_at: 1000 + Math.min(i, 48) } }));
      const tiedBatch = nextFinishedTasksToSave(tied, null);
      assert.equal(tiedBatch.length, 48, "the group with the same finish time waits for the next run");
      assert.equal(nextFinishedTasksToSave(tied, null, 2).length, 2);
    }

    // Scenario "The companion finds old work": the skill that the companion uses to search the
    // files names the heading that the box writes.
    const { FINISHED_TASK_HEADING } = await import("../src/ownerTasks/finishedTasks.ts");
    const brainSkill = fs.readFileSync(path.join(import.meta.dirname, "..", "integrations", "hermes", "skills", "brain", "joshu-brain", "SKILL.md"), "utf8");
    assert.ok(brainSkill.includes(`\`${FINISHED_TASK_HEADING}\``), "skill joshu-brain names the heading of a finished task entry");
    assert.match(brainSkill, /finished task entry in the journal of the project/);

    // Scenario "Run again after a failure": a second run writes nothing twice.
    fs.appendFileSync(path.join(filesRoot, "Projects", "other", "journal_2026-12-18.md"), "A note of the voice agent.");
    const again = await svc.writeFinishedTaskEntries({ since: null, timezone: tz });
    assert.deepEqual(again.written, []);
    assert.equal(journal("personal-tesla-tradein", "2026-12-18").split("(t_res001)").length, 2, "one entry");
    // A later run asks only for the tasks after the stored time.
    const later = await svc.writeFinishedTaskEntries({ since: first.through, timezone: tz });
    assert.equal(activityCalls.at(-1).finished_after, first.through);
    assert.deepEqual(later.written, []);
    assert.equal(later.through, first.through);

    // A write that fails keeps the old time, so the next run tries again.
    fs.rmSync(path.join(filesRoot, "Projects", "personal-tesla-tradein"), { recursive: true });
    fs.writeFileSync(path.join(filesRoot, "Projects", "personal-tesla-tradein"), "not a folder");
    const broken = await svc.writeFinishedTaskEntries({ since: 1000, timezone: tz });
    assert.deepEqual(broken.failed, ["t_res001"]);
    assert.equal(broken.through, 1000);
    fs.rmSync(path.join(filesRoot, "Projects", "personal-tesla-tradein"));
    fs.mkdirSync(path.join(filesRoot, "Projects", "personal-tesla-tradein"));

    // Scenario "Finished task without an entry": a quiet board with a finished task after the
    // stored time stays.
    const kept = await svc.archiveQuietProjectBoards({ boards: first.boards, through: monthsAgo.completed_at - 1 });
    assert.ok(!kept.archived.includes("project-old-trip"), "the board waits for its finished task entry");

    // JOSHU_PROJECT_BOARD_ARCHIVE_DAYS=0 turns the archive off.
    process.env.JOSHU_PROJECT_BOARD_ARCHIVE_DAYS = "0";
    assert.deepEqual((await svc.archiveQuietProjectBoards({ boards: first.boards, through: first.through })).archived, []);
    delete process.env.JOSHU_PROJECT_BOARD_ARCHIVE_DAYS;

    // The archive of quiet project boards.
    const out = await svc.archiveQuietProjectBoards({ boards: first.boards, through: first.through });
    // project-old-trip: 40 quiet days, its finished task has its entry; project-done-only: 35 quiet days.
    assert.deepEqual(out.archived.sort(), ["project-done-only", "project-old-trip"]);
    assert.deepEqual(out.failed, []);
    for (const board of ["project-waiting", "project-recent", "project-other", "team-acme", "project-personal-tesla-tradein"]) {
      assert.ok(k.boards.has(board), `${board} stays`);
    }
    const projects = (await svc.listProjects()).map((p) => p.slug);
    assert.ok(projects.includes("old-trip") && projects.includes("done-only"), "the projects stay");

    // A new task in a project with an archived project board gets a new project board.
    const ensures = k.calls.filter((c) => c.action === "ensure_board").length;
    const started = await svc.startTask({ title: "Plan the next trip", project: "old-trip", createdBy: "owner" });
    assert.equal(started.ok, true, JSON.stringify(started));
    assert.equal(started.value.board, "project-old-trip");
    assert.equal(k.calls.filter((c) => c.action === "ensure_board").length, ensures + 1, "ensure_board made the board again");
    assert.ok(k.boards.get("project-old-trip").has(started.value.taskId));
  }

  console.log("test-owner-tasks: ok");
} finally {
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  fs.rmSync(tmp, { recursive: true, force: true });
}
