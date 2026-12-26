# The Hermes Kanban engine and how Joshu changes it

This page covers the Hermes side of the boards and what Joshu adds on top. Joshu runs Hermes at ref `a428f534` (v0.23.5), the Hermes pin in `deploy/RELEASE.json` (`hermesRef`) and `deploy/Dockerfile` (`HERMES_AGENT_REF`).

## Storage

Each board is a folder `/root/.hermes/kanban/boards/<slug>/` in the `joshu-stack` container, with `kanban.db` (SQLite), `board.json` (name, description, default workdir), and `logs/<task_id>.log` (output of every worker run). Joshu always names a board, so its tasks are never on the Hermes `default` board.

Table `tasks` holds one row per task. The columns that matter to Joshu are:

| Column | How Joshu uses it |
|---|---|
| `id` | `t_` plus 8 hex characters, for example `t_5c2e81a0`. |
| `title`, `body` | The body starts with a `kind:` header and instructions. Joshu later appends to it. |
| `assignee` | Always `default` (`JOSHU_HERMES_KANBAN_ASSIGNEE`). |
| `status`, `block_kind` | See below. Joshu reads `block_kind` to find owner questions. |
| `skills` | The preloaded skills of the worker, for example `["ea-mail-track"]`. Hermes puts each whole `SKILL.md` into the system prompt of the worker. |
| `workspace_path` | The folder the worker starts in: `<files>` or `<files>/Projects/<slug>`. |
| `idempotency_key` | Stops the same email or request from making two tasks. |
| `max_runtime_seconds` | 28800 on EA boards; not set on project boards. |

The other tables are `task_events` (one row per change; the block reason lives in the newest `blocked` event), `task_comments`, `task_runs` (one row per worker run, with outcome and summary), and `task_links` (parent and child links from auto-decompose).

## Statuses

Joshu tasks use seven Hermes statuses:

- `ready`: waiting for the dispatcher.
- `running`: a worker owns the task.
- `blocked`: no worker runs until an unblock. The block reason and block kind say why.
- `done`: finished.
- `todo`: waiting for parent tasks (auto-decompose children, and tasks with a dependency block that have an open parent task).
- `triage`: waiting for auto-decompose (only project triage roots).
- `archived`: cancelled.

```mermaid
stateDiagram-v2
  [*] --> ready: create
  [*] --> triage: create with triage (project root)
  triage --> todo: auto-decompose
  todo --> ready: parents done
  ready --> running: dispatcher claims
  running --> done: kanban_complete
  running --> blocked: kanban_block
  running --> todo: kanban_block kind dependency, open parent task
  running --> ready: crash or timeout
  ready --> blocked: 2 failures in a row
  blocked --> ready: unblock
  done --> ready: reopen (realtime goals)
  running --> ready: reclaim (owner detail)
  blocked --> archived: cancel
  running --> archived: cancel
```

For mail tracks and onboarding tasks, Joshu calls `create` and then `block` at once, so the dispatcher never sees them `ready`. The bridge can also complete a task in any open status, for example when the owner says that a task is done.

A task of the owner is a goal-mode Kanban task: one worker session runs until a judge agrees that the work is done, or until the worker blocks it. A detail of the owner reclaims a running task (`running` back to `ready`), because a running worker reads only the title and the body of its task and never a new comment. The next run reads every comment. See [`owner-projects.md`](../technical-reference/owner-projects.md).

## The dispatcher and workers

The dispatcher is a loop inside the Hermes gateway. Joshu turns it on in `ensureJoshuHermesConfig` (`src/hermesApi.ts`) with `kanban.dispatch_in_gateway: true`, `dispatch_interval_seconds: 60`, and `auto_decompose: true`. On each tick it stops workers that crashed or ran too long, promotes `todo` tasks whose parents are done, and claims each `ready` task (oldest first) and starts a worker:

```
hermes -p default --cli --accept-hooks --skills ea-mail-track chat -q "work kanban task t_9d41b7e2"
```

The worker starts in the task's workspace with `HERMES_KANBAN_TASK=<id>` and `HERMES_KANBAN_BOARD=<slug>` set. Its only prompt is `work kanban task <id>`. It learns the rest from the skills on the task, from Hermes' worker guidance in the system prompt, and from `kanban_show`, which returns the body, comments, events, and earlier runs.

A worker can change only its own task, with `kanban_complete`, `kanban_block`, `kanban_comment`, and `kanban_heartbeat`. Joshu also gives the `kanban` tools to chat sessions (jChat, SMS, voice), so the companion can read and close tasks when the owner asks.

Hermes has three limits:

- A run that exceeds `max_runtime_seconds` is stopped.
- After 2 crashes or timeouts in a row, the task is blocked with event `gave_up`.
- After the same block kind twice in a row, stock Hermes moves the task to `triage` (the unblock-loop breaker). A Joshu patch keeps EA, project, and team board tasks `blocked` instead. The patch also writes a `blocked` event, so that the dispatcher (`recompute_ready`) does not move the task back to `ready`. The task stays blocked until the next handoff unblocks it. The rule holds for a block by a Kanban worker and for a block through the Kanban bridge, for example when the companion records with `task_wait_on` that a task of the owner waits on another person a second time (see [The Kanban bridge](#the-kanban-bridge)).

Hermes also has a cap on the running workers of the whole box, the worker cap (`kanban.max_in_progress`). Joshu sets no value, so Hermes derives the cap from the memory of the box: one worker for each 512 MB, at least 2 and at most 8. The cap counts the workers of all boards. Before the tick of one board starts a worker, it counts the running tasks of every other board, and for that it opens the Kanban database of each other board. A Joshu patch skips this count on a board that has no task to start (see [Joshu patches to Hermes](#joshu-patches-to-hermes)).

**Auto-decompose** sends `triage` tasks to an LLM, which splits them into child tasks. In Joshu only project triage roots start in `triage`, and the Hermes patch below turns auto-decompose off for EA boards and team boards. Auto-decompose also writes a new title and a new body for a `triage` task. A task of the owner never reaches `triage`, because the unblock-loop breaker keeps it `blocked`, so Hermes never splits it and never rewrites the words of its request. Auto-decompose stays on for project boards because the project kickoff uses it: a check of the live boxes on 2026-12-10 found four project triage roots that auto-decompose had split. Turning auto-decompose off for every board would remove the project kickoff, which is a product decision and not part of the repair.

### Dependency blocks

A worker can call `kanban_block` with block kind `dependency`. When the task has an open parent task (a parent task whose status is not `done` and not `archived`), Hermes sets status `todo`, not `blocked`, and the dispatcher (`recompute_ready`) moves the task to `ready` when all its parent tasks are `done` or `archived`. Workers also choose `dependency` for a track that waits on an outside person, because the description of `kanban_block` says that `dependency` "resumes automatically", and most mail tracks have no parent task. Hermes v0.23 blocks such a task with block kind `needs_input`, and tool `kanban_block` tells the worker that the block is "sticky until a human unblocks". On a Joshu box, block kind `needs_input` marks an owner question, which is wrong for a track that waits on another person, and the worker cannot undo the block in the same run: one worker spent 20 model calls trying. So Joshu removes the block kind first, and the task is blocked without a block kind: it gets status `blocked` and a `blocked` event, it stays blocked until a handoff unblocks it, and it is not an owner question.

Before Hermes v0.23, Hermes ran the worker of such a task again on the next tick, within a minute, with nothing new to do, so a Joshu patch of `block_task` cleared the block kind. Hermes v0.23 fixed the loop itself with block kind `needs_input`, so the patch is gone, and a `pre_tool_call` hook now clears the block kind.

Decisions:

- **A `pre_tool_call` hook removes the block kind.** `block_guard.py` of plugin `joshu-owner-projects` sees each `kanban_block` call with block kind `dependency`. When the task has no open parent task, the hook answers `{"action": "modify", "args": {"kind": null}}`, and Hermes runs the call without a block kind. The worker gets the normal result of `kanban_block`. Rejected: refuse the call and tell the worker to block again without a block kind, because each refusal costs a model call and the worker can try another wrong block kind. Rejected: a patch of `block_task`, because a hook needs no change at each Hermes upgrade.
- **The hook asks the Kanban modules of Hermes.** It calls `unsatisfied_parents` and `get_task` of `hermes_cli/kanban_db.py`, so the hook and `block_task` agree on which task has an open parent task.
- **Goal-mode tasks keep the Hermes behavior.** Hermes allows only block kinds `dependency` and `needs_input` on a goal-mode task, so a block without a block kind would fail there.
- **The hook fails open.** When it cannot read the board, Hermes handles the call as before. The worst case is block kind `needs_input`.
- **The rule holds on every board.** On board `ea-mail-ingress`, the ingress sweep archives a blocked task with no block kind after 48 hours and keeps a task with block kind `needs_input`. A dependency block with no open parent task is not an owner question, so the ingress sweep now archives such a task when it is stale.

Test: `npm run test:block-guard-hermes` calls the real `kanban_block` of the pinned Hermes with and without the plugin. It fails when a Hermes upgrade renames a function that the hook calls, or changes the rule of Hermes.

## Joshu patches to Hermes

The image build applies the Hermes patches with `scripts/apply-hermes-patches.sh`, the one list of Hermes patches (see [`hermes-integration.md`](../hermes-integration.md#what-joshu-owns)). Each patch fails the build when its target is missing. Three of them touch Kanban:

| Script | When | Effect |
|---|---|---|
| `patch-hermes-ea-kanban-no-autodecompose.py` | Image build | Auto-decompose (`auto_decompose_tick` in `gateway/kanban_watchers_dispatcher.py`) skips the EA boards and the Multiplayer team boards `team-<slug>`. When the block loop limit is reached on an EA, project, or team board, `_route_block` in `hermes_cli/kanban_db.py` keeps the task `blocked` instead of moving it to `triage`, and writes a `blocked` event, so the dispatcher does not promote it to `ready`. |
| `patch-hermes-kanban-idle-board-count.py` | Image build | The tick of a board that has no task to start does not count the running tasks of the other boards (`_tick_spawn_budget` in `hermes_cli/kanban_db_dispatch.py`), so it does not open their Kanban databases. |
| `apply-hermes-kanban-ws-base-path-patch.sh` | Box start, only when Hermes Admin is served under a path prefix | Fixes the dashboard's live updates when it is served under `/joshu/hermes-admin`. The fleet serves Hermes Admin directly, so the patch does not run there. |

Auto-decompose must not split a task on an EA board, because one meeting card has one worker, and a child task could send a second mail to a person outside the box. The block loop rule keeps a track blocked between handoffs, because each handoff unblocks the track and the worker blocks it again with the same block kind. Test: `npm run test:hermes-patches`.

The count of the other boards is the one Hermes patch that is not a safety rail. It repairs a defect of Hermes that costs CPU on every box. Stock Hermes makes the count for each board on each tick, also for a board with no task to start. A box has one board for each project, so one tick opens boards x (boards - 1) databases: 3,192 each minute with 57 boards, and 13,572 with 117 boards. On a box with 57 boards and no work, the gateway used 27 to 41% of one CPU core, and stack samples put about 15 points of that in this count (measured on 2026-12-18). With the patch, the tick asks first whether its board has a task with status `ready` or `review` and no claim. These are the only tasks that a tick starts a worker for. When the board has none, the tick skips the count and gets a spawn budget of 0, so it starts nothing. A task that arrives on the board during that tick waits for the next tick, which makes the full count; with no budget, the tick would start that worker with no count. When the board has one, the tick counts as stock Hermes does. A box with no work then opens no other board, and a busy box opens the other boards only for the boards that have a task to start. The cap of the box holds as before, because a tick starts a worker only after the full count. The test counts the databases that one pass over 8 boards opens: 64 with stock Hermes, and 8 with the patch.

Two other repairs were rejected. The first counts the running tasks of all boards once for each pass over the boards and reuses the result for each board. It still opens each board a second time, and a worker that another process starts during the pass, for example `hermes kanban dispatch`, is missing from the count, so the cap can be exceeded. The second removes or raises the cap, which protects the memory of the box. Hermes has no hook or setting for the count. Hermes v1.0.7 has the same code, and the upstream issue NousResearch/hermes-agent#150278 is open. Remove the patch when a Hermes pin has the repair.

Hermes v0.23 does these Kanban things itself, so Joshu removed its patches for them:

- The worker stop on complete and the orphan reaper of the Joshu API. See [Stopping the worker of a task](#stopping-the-worker-of-a-task).
- The Kanban guidance gate. Hermes puts the worker guidance into the system prompt only when the session owns a Kanban task.
- The rerun loop of a dependency block without an open parent task. See [Dependency blocks](#dependency-blocks).

### Stopping the worker of a task

When a task leaves status `running` because some process other than its worker closed it, the worker process must stop, or it keeps running with no task and can still send mail (upstream Hermes issue 61923). Hermes v0.23 stops it: at each tick, the dispatcher (`reap_terminal_workers` in `hermes_cli/kanban_db_dispatch.py`) ends each worker whose run ended more than 120 seconds ago. A close sends no signal, so a worker that closes its own task, with `kanban_complete` or with `hermes kanban complete` through its terminal tool, is never stopped by the close. A close from outside, for example by the owner in the Hermes dashboard, stops the worker within 3 minutes.

Hermes v0.23 also refuses to close a task with a live worker unless the caller passes `force`, and refuses a completion with no summary. The Kanban bridge closes a task on purpose (an owner decision or a handoff), so it passes `force` and uses its audit comment as the summary. Test: `npm run test:kanban-bridge-complete-live`.

Before Hermes v0.23, a Joshu patch sent SIGTERM to the worker at once when another process completed or blocked its task, and the Joshu API ran an orphan reaper every 60 seconds. The patch had to skip the signal when the caller belonged to the worker, or a worker that closed its own task with the CLI killed itself. The reap of Hermes v0.23 ends a worker that hangs after its run ended, which is the case that the orphan reaper was for (upstream issue 111791). Joshu accepted a delay of up to 3 minutes after a close from outside instead of a rewrite of the patch for v0.23, because the rule only needs the worker to stop, and Hermes now stops it.

## The Kanban bridge

The Joshu API does all board work through `callKanbanBridge` (`src/hermesKanbanBridge.ts`), which runs `scripts/hermes-kanban-bridge.py` with one JSON request and reads one JSON response. The bridge imports `hermes_cli.kanban_db`, so it uses the same code and files as Hermes.

On create, the bridge adds two rules. On EA boards, a task must have an assignee and cannot start in `triage`. When a task with the same idempotency key exists, the bridge does not make a second one: it unblocks a blocked match, returns an open match, and for a `done` match creates a new task with key `<key>-wave-<unix time>`. Realtime goals use a strict mode that returns any existing task, archived ones included. Create also passes `tenant`, `created_by`, and `goal_mode` when the caller gives them, and `list` filters by `tenant`; tasks of owner projects use tenant `owner`.

The main actions are `ensure_board`, `create`, `list`, `show`, `block`, `unblock`, `update_block_reason`, `comment`, `append_body`, `complete`, `reopen`, `cancel`, `archive_stale_blocked`, and `find_open_by_text`. `find_open_by_text` searches the task bodies on many boards in one process and returns each task with the given statuses whose body contains the text, with its full body and its board (used for owner Gmail replies, see [Mail and project boards](mail-and-project-boards.md#tracks)). It skips archived boards: an archived board keeps its folder, and Hermes refuses to open it. With `include_activity`, `list` and `show` add the block reason, the last comments, and `block_cause`, which says whether the worker blocked with a question (`source: worker`) or the system stopped the task (`source: system`). `cancel` stops the worker, comments, archives the task, and cancels its browser handoffs. Four actions serve owner projects: `notify_subscribe` subscribes a Kanban task to a platform chat (the owner inbox, chat `owner` of `joshu_inbox`, in delivery mode `wake`), `reclaim` stops the worker of a running task and puts the task back to `ready`, `archive_board` archives the board of a merged project or a quiet project board, and `board_activity` reads many project boards in one process for the morning cleanup: the number of open tasks, the time of the last change, and the finished tasks of tenant `owner` after a given time (see [Owner projects](../technical-reference/owner-projects.md#the-morning-cleanup)). `archive_stale_blocked` works on board `ea-mail-ingress` only: it comments on and archives each stale ingress task and returns task ids, never titles (see [Mail and project boards](mail-and-project-boards.md#an-ingress-task-that-cannot-finish)).

### The bridge names the board of each action

Hermes code that does not get the board as an argument reads the current board with `get_current_board()`: a board that the caller pinned with `scoped_current_board`, then environment variable `HERMES_KANBAN_BOARD`, then the file `kanban/current`, then board `default`. The unblock-loop breaker (`_route_block`) and the Kanban hook events read the board in that way. The Hermes command line, the Hermes dashboard, and the dispatcher pin the board, and a Kanban worker has `HERMES_KANBAN_BOARD` in its environment.

The bridge therefore runs each action inside `scoped_current_board` with the board of the request (`_dispatch` in `scripts/hermes-kanban-bridge.py`). Before 2026-12, the bridge opened the database of the right board and did not pin the board, so Hermes saw board `default` during each bridge action. The patch for the block loop limit checks the board name, so it did not apply to a block through the bridge. A task of the owner that waited on another person a second time moved to `triage`, and auto-decompose split it into child tasks and rewrote its title and its body. The child tasks then asked the owner a question that the task had already settled and sent a second email to one of the people.

Two other repairs were possible. The patch could keep a task blocked on every board, without a look at the board name. That repairs one reader of the current board and leaves the bridge wrong for every other reader, and the test of the patch keeps the outcome of stock Hermes on other boards on purpose. The patch could also read the board from the path of the open database. That adds code inside Hermes that each Hermes update must carry, and the bridge is code of Joshu. Test: `npm run test:hermes-patches` runs action `block` of the bridge three times in a row against the patched Hermes source on a project board, and two times on board `default`.

One caller still does not name the board. The Hermes tool `kanban_block` takes a `board` argument, opens the database of that board, and does not pin the board (`_board` in Hermes `tools/kanban_tools.py`). A Kanban worker is not affected, because it has `HERMES_KANBAN_BOARD`. A companion turn has no `HERMES_KANBAN_BOARD`, so two such blocks in a row on one task of a project board still move the task to `triage`. The companion blocks a task with the task tools, which use the bridge, so the path is narrow. If it happens on a box, the repair is the first of the two alternatives above.

## The dashboard

The Kanban tab of the Hermes dashboard runs on `127.0.0.1:9119`. On a Compose host, Caddy publishes it at `hermes-admin.<customer domain>` with basic auth (`deploy/scripts/render-caddyfile.sh`). In single-container mode the box has no such host, and with `JOSHU_HERMES_DASHBOARD_DIRECT=false` the Joshu API serves it at `<customer domain>/joshu/hermes-admin/`. From it the owner can view any board and also create, edit, comment on, move, and archive tasks. Those changes go straight into the same SQLite file.
