#!/usr/bin/env npx tsx
/**
 * Tests: scripts/apply-hermes-patches.sh against the source of the Hermes pin
 * (spec hermes-pin, requirement "A Hermes patch fails the image build when its target is
 * missing"; change hermes-v0234-upgrade).
 *
 * - Every Hermes patch applies to a copy of its target files.
 * - A second run changes nothing.
 * - Each Hermes patch fails when its target text is missing.
 * - The behavior of each patched file, loaded with the Python of the Hermes checkout.
 *
 * Needs a Hermes checkout: HERMES_AGENT_ROOT and HERMES_PYTHON (CI sets both). Without them the
 * test prints SKIP and exits 0.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = process.cwd();
const hermesRoot = process.env.HERMES_AGENT_ROOT?.trim();
const python = process.env.HERMES_PYTHON?.trim();
if (!hermesRoot || !python || !fs.existsSync(path.join(hermesRoot, "tools/approval.py"))) {
  console.log("SKIP test-hermes-patches: set HERMES_AGENT_ROOT and HERMES_PYTHON to a Hermes checkout");
  process.exit(0);
}

/** The package browser-harness in the Python environment of the Hermes checkout. */
const libDir = path.join(hermesRoot, ".venv/lib");
const pythonDir = fs.readdirSync(libDir).find((name) => /^python3\.\d+$/.test(name));
assert.ok(pythonDir, `no Python environment in ${libDir}`);
const HARNESS = `.venv/lib/${pythonDir}/site-packages/browser_harness`;

/** Target files of each Hermes patch, relative to the Hermes checkout. */
const PATCHES = {
  "patch-hermes-approval-no-permanent.py": ["tools/approval.py"],
  "patch-hermes-approval-transport-all-gates.py": ["tools/approval.py"],
  "patch-hermes-approval-reviewer-final.py": ["tools/approval.py"],
  "patch-hermes-browser-upload.py": [`${HARNESS}/helpers.py`, `${HARNESS}/_ipc.py`],
  "patch-hermes-cron-data-collection.py": ["cron/scheduler.py"],
  "patch-hermes-ea-kanban-no-autodecompose.py": ["hermes_cli/kanban_db.py", "gateway/kanban_watchers_dispatcher.py"],
  "patch-hermes-kanban-idle-board-count.py": ["hermes_cli/kanban_db_dispatch.py"],
  "patch-hermes-openrouter-quantizations.py": ["agent/chat_completion_helpers.py"],
  // The behavior of the Slack group DM patch: test:hermes-slack-group-dm.
  "patch-hermes-slack-group-dm.py": ["plugins/platforms/slack/adapter.py"],
};

const listed = fs
  .readFileSync(path.join(root, "scripts/apply-hermes-patches.sh"), "utf8")
  .match(/^  (patch-hermes-[\w-]+\.py)$/gm)
  .map((line) => line.trim());
assert.deepEqual(listed.sort(), Object.keys(PATCHES).sort(), "the test covers every patch of apply-hermes-patches.sh");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "joshu-hermes-patches-"));
const copy = (dir, files) => {
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.copyFileSync(path.join(hermesRoot, file), path.join(dir, file));
  }
};
const read = (dir, files) => files.map((file) => fs.readFileSync(path.join(dir, file), "utf8")).join("\n");
const allFiles = [...new Set(Object.values(PATCHES).flat())];

try {
  // 1. Apply all, then again.
  const tree = path.join(tmp, "hermes");
  copy(tree, allFiles);
  const run = (dir) =>
    spawnSync("bash", [path.join(root, "scripts/apply-hermes-patches.sh")], {
      encoding: "utf8",
      env: { ...process.env, HERMES_DIR: dir },
    });
  let r = run(tree);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const once = read(tree, allFiles);
  assert.notEqual(once, read(hermesRoot, allFiles), "the patches change the source");
  r = run(tree);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(read(tree, allFiles), once, "a second run changes nothing");

  // 2. Each patch fails when its target text is missing.
  for (const [patch, files] of Object.entries(PATCHES)) {
    const empty = path.join(tmp, `empty-${patch}`);
    for (const file of files) {
      fs.mkdirSync(path.dirname(path.join(empty, file)), { recursive: true });
      fs.writeFileSync(path.join(empty, file), "# the code moved\n");
    }
    const failed = spawnSync(python, [path.join(root, "scripts", patch)], {
      encoding: "utf8",
      env: { ...process.env, HERMES_DIR: empty },
    });
    assert.notEqual(failed.status, 0, `${patch} fails when its target is missing`);
    assert.equal(fs.readFileSync(path.join(empty, files[0]), "utf8"), "# the code moved\n", `${patch} writes nothing`);
  }

  // 3. Behavior of the patched files.
  const load = (relative, moduleName, base = tree) => `
import importlib.util, sys
sys.path.insert(0, ${JSON.stringify(hermesRoot)})
spec = importlib.util.spec_from_file_location(${JSON.stringify(moduleName)}, ${JSON.stringify(path.join(base, relative))})
m = importlib.util.module_from_spec(spec)
sys.modules[${JSON.stringify(moduleName)}] = m
spec.loader.exec_module(m)
`;
  const py = (code, home = tmp) => {
    fs.mkdirSync(home, { recursive: true });
    const out = spawnSync(python, ["-c", code], { cwd: hermesRoot, encoding: "utf8", env: { ...process.env, HERMES_HOME: home } });
    assert.equal(out.status, 0, out.stdout + out.stderr);
    return JSON.parse(out.stdout.trim().split("\n").pop());
  };

  // Approval: no permanent approvals, "always" lasts for the session, nothing is saved,
  // and no prompt offers Always (spec companion-runtime-guard).
  const approval = py(`${load("tools/approval.py", "tools.approval")}
import json
saved = []
m.load_permanent({"execute_code"})
before = m.is_approved("s1", "execute_code")
m._persist_choice("s1", "always", ["execute_code"])
print(json.dumps({
  "old_allowlist": before,
  "same_session": m.is_approved("s1", "execute_code"),
  "next_session": m.is_approved("s2", "execute_code"),
  "permanent": sorted(m._permanent_set()),
}))
`);
  assert.deepEqual(approval, { old_allowlist: false, same_session: true, next_session: false, permanent: [] });
  const approvalSource = fs.readFileSync(path.join(tree, "tools/approval.py"), "utf8");
  assert.doesNotMatch(approvalSource, /allow_permanent = not one_shot/);
  assert.doesNotMatch(approvalSource, /"allow_permanent": not one_shot/);

  // Approval transport: the action gate (protected writes, computer_use, plugin rules) uses the
  // selected approval transport, as the command gate does (change owner-prompt-store).
  const actionGate = py(`${load("tools/approval.py", "tools.approval")}
import json
from tools import approval_context, approval_prompt
from hermes_cli.plugins import PluginContext, PluginManager, PluginManifest
manager = PluginManager()
seen = []
answer = {"choice": "once"}
def present(request):
    seen.append(request.command)
    return request.respond(answer["choice"])
PluginContext(PluginManifest(name="probe", version="1", description="probe", source="user", key="probe"), manager).register_approval_transport("probe", present)
approval_prompt.get_plugin_manager = lambda: manager
approval_context._get_approval_transport_config = lambda: ("probe", "deny")
m._is_interactive_cli = lambda: False
m._is_gateway_approval_context = lambda: True
m.get_current_session_key = lambda *a, **k: "s1"
m.is_approved = lambda *a: False
out = {}
for choice in ("once", "deny"):
    answer["choice"] = choice
    r = m._run_approval_gate(pattern_key="write:shell_rc", description="Write to a shell startup file",
                             display_target="<write to ~/.bashrc>", autoapprove_log_prefix="probe")
    out[choice] = [r.get("approved"), r.get("message") or ""]
out["calls"] = seen
print(json.dumps(out))
`);
  assert.deepEqual(actionGate.once, [true, ""]);
  assert.equal(actionGate.deny[0], false);
  assert.match(actionGate.deny[1], /^BLOCKED: This action was not approved\. Either the user said no, or this computer refused it/);
  assert.deepEqual(actionGate.calls, ["<write to ~/.bashrc>", "<write to ~/.bashrc>"]);

  // Command reviewer: with a selected approval transport, a refusal is final and never reaches the
  // owner, and an escalation does reach the owner. With the built-in prompts, nothing changes
  // (change plain-approvals).
  const reviewer = py(`${load("tools/approval.py", "tools.approval")}
import json
from tools import approval_context, approval_prompt
from hermes_cli.plugins import PluginContext, PluginManager, PluginManifest
manager = PluginManager()
seen = []
answer = {"choice": "once"}
def present(request):
    seen.append(request.command)
    return request.respond(answer["choice"])
PluginContext(PluginManifest(name="probe", version="1", description="probe", source="user", key="probe"), manager).register_approval_transport("probe", present)
approval_prompt.get_plugin_manager = lambda: manager
approval_context._get_approval_mode = lambda: "smart"
m._presence = lambda cb=None: (cb, False, True, False)
m._unattended_contexts = lambda: []
m._is_local_viewer_turn = lambda: False
m.get_current_session_key = lambda *a, **k: "s1"
command = 'python3 -c "print(1)"'
out = {}
def check(name, transport, verdict, guard, choice="once"):
    seen.clear()
    answer["choice"] = choice
    approval_context._get_approval_transport_config = lambda: (transport, None)
    m._smart_verdict = lambda *a, **k: verdict
    r = guard()
    out[name] = [r.get("approved"), len(seen), r.get("message") or "", bool(r.get("smart_denied"))]
terminal = lambda: m.check_all_command_guards(command, "local")
code = lambda: m.check_execute_code_guard("print(1)", "local")
check("approve", "probe", "approve", terminal)
check("deny", "probe", "deny", terminal)
check("deny_code", "probe", "deny", code)
check("escalate", "probe", "escalate", terminal)
check("escalate_no", "probe", "escalate", terminal, "deny")
check("escalate_no_code", "probe", "escalate", code, "deny")
check("builtin_deny", "builtin", "deny", terminal)
print(json.dumps(out))
`);
  assert.deepEqual(reviewer.approve.slice(0, 2), [true, 0]);
  for (const name of ["deny", "deny_code"]) {
    assert.deepEqual(reviewer[name].slice(0, 2), [false, 0], `${name}: blocked, and no request to the owner`);
    assert.match(reviewer[name][2], /^BLOCKED by smart approval/);
    assert.doesNotMatch(reviewer[name][2], /[Uu]ser denied/);
  }
  assert.deepEqual(reviewer.escalate.slice(0, 2), [true, 1], "the owner decides about an escalation");
  assert.deepEqual(reviewer.escalate_no.slice(0, 2), [false, 1]);
  assert.match(reviewer.escalate_no[2], /^BLOCKED: This command was not approved\. Either the user said no, or this computer refused it/);
  assert.match(reviewer.escalate_no_code[2], /^BLOCKED: This script was not approved\./);
  assert.doesNotMatch(reviewer.builtin_deny[2], /^BLOCKED by smart approval/, "the built-in prompts still ask a person");

  // OpenRouter: main turns, Hermes cron jobs, workers, and subagents send the allowed
  // quantizations of provider_routing (spec model-provider-privacy, change openrouter-exclude-4bit).
  const quantPrefs = (configYaml) => {
    const configPath = path.join(tmp, "config.yaml");
    if (configYaml === null) fs.rmSync(configPath, { force: true });
    else fs.writeFileSync(configPath, configYaml);
    return py(`${load("agent/chat_completion_helpers.py", "agent.chat_completion_helpers")}
import json, types
agent = types.SimpleNamespace(providers_allowed=None, providers_ignored=["novita"], providers_order=None,
    provider_sort=None, provider_require_parameters=False, provider_data_collection="deny",
    model="deepseek/deepseek-v4.1-flash-1214")
print(json.dumps(m._provider_preferences_for_agent(agent)))
`);
  };
  const Q = ["int8", "fp6", "fp8", "mxfp8", "fp16", "bf16", "fp32", "unknown"];
  assert.deepEqual(
    quantPrefs(`provider_routing:\n  data_collection: deny\n  quantizations: [${Q.join(", ")}]\n`),
    { ignore: ["novita"], data_collection: "deny", quantizations: Q },
  );
  assert.deepEqual(quantPrefs("provider_routing:\n  quantizations: [fp4, fp8]\n").quantizations, ["fp4", "fp8"]);
  assert.deepEqual(quantPrefs(null).quantizations, Q, "no config: the copy of the patch");
  fs.rmSync(path.join(tmp, "config.yaml"), { force: true });

  // Cron: the agent of a Hermes cron job gets data_collection from provider_routing, as the
  // gateway does (spec model-provider-privacy).
  const cron = fs.readFileSync(path.join(tree, "cron/scheduler.py"), "utf8");
  assert.match(cron, /provider_sort=pr\.get\("sort"\),\n\s+provider_data_collection=pr\.get\("data_collection"\),/);

  // EA Kanban: at the block loop limit, EA, project, and team boards stay blocked with a
  // "blocked" event; other boards go to triage. EA and team boards get no auto-decompose.
  const kanban = py(`${load("hermes_cli/kanban_db.py", "hermes_cli.kanban_db")}
import json
from hermes_cli.kanban_db_boards import create_board
out = {}
for board in ("ea-scheduling", "project-acme", "team-nova", "default"):
    if board != "default":
        create_board(board)
    with m.scoped_current_board(board):
        status, event, _sql, _params, payload = m._route_block(
            "needs_input", "awaiting reply", "running", prev_kind="needs_input", prev_recurrences=1)
    out[board] = [status, event, bool(payload.get("joshu_ea_keep_blocked"))]
print(json.dumps(out))
`);
  assert.deepEqual(kanban, {
    "ea-scheduling": ["blocked", "blocked", true],
    "project-acme": ["blocked", "blocked", true],
    "team-nova": ["blocked", "blocked", true],
    default: ["triage", "block_loop_detected", false],
  });
  const dispatcher = fs.readFileSync(path.join(tree, "gateway/kanban_watchers_dispatcher.py"), "utf8");
  assert.match(dispatcher, /if slug in \("ea-scheduling",[^\n]*or str\(slug\)\.startswith\("team-"\):\n\s+continue/);

  // Kanban dispatcher: one pass over 8 boards with no task to spawn opens each board once.
  // Stock Hermes opens every other board for each board, so 8 + 8 x 7 = 64 databases. A board
  // with ready tasks still counts the workers of the other boards, so the host cap
  // kanban.max_in_progress holds: with 2 workers on another board and a cap of 3, the board
  // spawns 1 of its 3 ready tasks (docs/kanban/hermes-kanban-engine.md, section "Joshu patches
  // to Hermes").
  const dispatchPass = (base, name) =>
    py(
      `${load("hermes_cli/kanban_db_dispatch.py", "hermes_cli.kanban_db_dispatch", base)}
import contextlib, json
from hermes_cli import kanban_db as kb, kanban_db_connect as kbc, profiles
profiles.profile_exists = lambda name: True
m._system_memory_sample = dict
kb.init_db()
for i in range(7):
    kb.create_board(f"project-{i}")
slugs = [b.get("slug") or kb.DEFAULT_BOARD for b in kb.list_boards(include_archived=False)]
opens = []
connect = kbc.connect
def counted(*args, **kwargs):
    opens.append(kwargs.get("board"))
    return connect(*args, **kwargs)
kbc.connect = counted
def one_pass():
    """One dispatcher pass, as tick_once of the gateway makes it: each board in turn."""
    opens.clear()
    spawned = {}
    for slug in slugs:
        with contextlib.closing(kbc.connect(board=slug)) as conn:
            res = m.dispatch_once(conn, board=slug, max_in_progress=3, reconcile_orphans=False,
                                  spawn_fn=lambda task, workspace, board=None: 42)
        if res.spawned:
            spawned[slug] = len(res.spawned)
    return {"opens": len(opens), "spawned": spawned}
out = {"boards": len(slugs), "idle": one_pass()}
with contextlib.closing(connect(board="project-0")) as conn:
    for title in ("busy-1", "busy-2"):
        assert kb.claim_task(conn, kb.create_task(conn, title=title, assignee="alice")) is not None
with contextlib.closing(connect(board="project-1")) as conn:
    for title in ("a", "b", "c"):
        kb.create_task(conn, title=title, assignee="alice")
out["busy"] = one_pass()
out["cap_full"] = one_pass()
print(json.dumps(out))
`,
      path.join(tmp, `dispatch-home-${name}`),
    );
  const stockPass = dispatchPass(hermesRoot, "stock");
  assert.equal(stockPass.boards, 8);
  assert.equal(stockPass.idle.opens, 8 + 8 * 7, "stock Hermes: each board opens every other board");
  const patchedPass = dispatchPass(tree, "patched");
  assert.deepEqual(patchedPass.idle, { opens: 8, spawned: {} }, "no task to spawn: each board is opened once");
  assert.deepEqual(patchedPass.busy, { opens: 8 + 7, spawned: { "project-1": 1 } }, "only the board with ready tasks counts the other boards");
  assert.deepEqual(patchedPass.cap_full, { opens: 8 + 7, spawned: {} }, "the cap is full: nothing more is spawned");
  assert.deepEqual(
    [stockPass.busy.spawned, stockPass.cap_full.spawned],
    [patchedPass.busy.spawned, patchedPass.cap_full.spawned],
    "the patch spawns the same workers as stock Hermes",
  );

  // Kanban bridge: the bridge names the board of each action as the current board of Hermes,
  // so a block through the Joshu API gets the same outcome as a block by a Kanban worker. A task
  // of the owner that waits a second time stays blocked, with its title and its body, and does
  // not move to triage, where auto-decompose splits and rewrites a task (spec owner-tasks,
  // requirement "A task keeps one worker and the words of its request"; change
  // owner-task-single-worker). Board default keeps the outcome of stock Hermes, which shows
  // that the board decides.
  const bridgeBlocks = py(`${load("hermes_cli/kanban_db.py", "hermes_cli.kanban_db")}
import importlib.util, json
bspec = importlib.util.spec_from_file_location("joshu_kanban_bridge", ${JSON.stringify(path.join(root, "scripts/hermes-kanban-bridge.py"))})
bridge = importlib.util.module_from_spec(bspec)
bspec.loader.exec_module(bridge)
TITLE = "Meeting with Robin"
BODY = "The owner asked: set up a meeting with Robin next week."
out = {}
for board in ("project-bridge", "default"):
    def call(action, **more):
        res = bridge._dispatch({"action": action, "board": board, **more})
        assert res.get("success"), (board, action, res)
        return res
    if board != "default":
        call("ensure_board", slug=board, name="Bridge test")
    task_id = call("create", title=TITLE, body=BODY, assignee="default", tenant="owner",
                   workspace_kind="scratch")["task"]["task_id"]
    call("block", task_id=task_id, reason="Waiting on: Robin", kind="needs_input")
    call("unblock", task_id=task_id)
    call("block", task_id=task_id, reason="Waiting on: Robin and Sam", kind="needs_input")
    if board != "default":
        # A third wait in a row: the task still stays blocked.
        call("unblock", task_id=task_id)
        call("block", task_id=task_id, reason="Waiting on: Sam", kind="needs_input")
    task = call("show", task_id=task_id)["task"]
    rows = bridge._connect_board(board).execute(
        "SELECT kind, payload FROM task_events WHERE task_id = ? ORDER BY id", (task_id,)).fetchall()
    kinds = [row["kind"] for row in rows]
    last = json.loads(rows[-1]["payload"] or "{}")
    out[board] = {
        "status": task["status"],
        "tenant": task["tenant"],
        "last_event": kinds[-1],
        "keep_blocked": bool(last.get("joshu_ea_keep_blocked")),
        "loop_detected": "block_loop_detected" in kinds,
        "same_words": task["title"] == TITLE and task["body"] == BODY,
    }
print(json.dumps(out))
`);
  assert.deepEqual(bridgeBlocks, {
    "project-bridge": {
      status: "blocked",
      tenant: "owner",
      last_event: "blocked",
      keep_blocked: true,
      loop_detected: false,
      same_words: true,
    },
    default: {
      status: "triage",
      tenant: "owner",
      last_event: "block_loop_detected",
      keep_blocked: false,
      loop_detected: true,
      same_words: true,
    },
  });

  // Browser upload: when the browser refuses a file path of the box, upload_file sends the bytes
  // through the page, in parts of 3 MiB, and the socket of the browser harness takes a request of
  // that size (spec shared-browser, change browser-file-upload). The page side ran in Chrome and in
  // Browser Use Cloud: the evidence is in the design of the change.
  const harnessCopy = path.join(tmp, "harness/browser_harness");
  fs.cpSync(path.join(hermesRoot, HARNESS), harnessCopy, { recursive: true });
  const harnessTest = (refusal) =>
    py(`
import sys
sys.path.insert(0, ${JSON.stringify(path.dirname(harnessCopy))})
import asyncio, base64, json, os, tempfile
from pathlib import Path
import browser_harness._ipc as ipc, browser_harness.helpers as h
assert h.__file__.startswith(${JSON.stringify(path.dirname(harnessCopy))}), h.__file__
folder = tempfile.mkdtemp(dir=${JSON.stringify(tmp)})
big, empty = os.path.join(folder, "clip.mp4"), os.path.join(folder, "empty.txt")
data = os.urandom((7 << 20) + 5)
Path(big).write_bytes(data)
Path(empty).write_bytes(b"")
seen, parts, sizes = [], [], []
def cdp(method, session_id=None, _response_timeout=5.0, **params):
    seen.append([method, params.get("nodeId"), params.get("backendNodeId")])
    if method == "DOM.getDocument": return {"root": {"nodeId": 1}}
    if method == "DOM.querySelector": return {"nodeId": 0 if params["selector"] == "#none" else 7}
    if method == "DOM.setFileInputFiles":
        if ${JSON.stringify(refusal)}: raise RuntimeError(${JSON.stringify(refusal)})
        return {}
    if method == "DOM.resolveNode": return {"object": {"objectId": "input"}}
    assert method == "Runtime.callFunctionOn" and params["objectId"] == "input", method
    args = [a["value"] for a in params["arguments"]]
    if "atob" in params["functionDeclaration"]:
        part = base64.b64decode(args[0]); parts.append(part); sizes[-1] += len(part)
    elif len(args) == 2: sizes.append(0)
    elif "DataTransfer" in params["functionDeclaration"]: return {"result": {"value": list(sizes)}}
    return {"result": {}}
h.cdp = cdp
def attempt(*args):
    seen.clear(); parts.clear(); sizes.clear()
    try: h.upload_file(*args); error = ""
    except Exception as e: error = str(e)
    return {"error": error, "path": [c[1:] for c in seen if c[0] == "DOM.setFileInputFiles"],
            "same": b"".join(parts) == data, "largest": max(map(len, parts), default=0), "sizes": list(sizes)}
out = {"selector": attempt("#file", [big, empty]), "node": attempt(42, big), "none": attempt("#none", big)}

async def socket_round_trip():
    ipc._sock_path = lambda name: Path(folder) / "s"
    async def handler(reader, writer):
        try: writer.write((json.dumps({"bytes": len(await reader.readline())}) + "\\n").encode())
        except ValueError as e: writer.write((json.dumps({"error": str(e)}) + "\\n").encode())
        await writer.drain(); writer.close()
    server = asyncio.create_task(ipc.serve("t", handler))
    while not (Path(folder) / "s").exists(): await asyncio.sleep(0.01)
    reader, writer = await asyncio.open_unix_connection(str(Path(folder) / "s"))
    writer.write(b"x" * (5 << 20) + b"\\n")
    answer = json.loads(await reader.readline())
    writer.close(); server.cancel()
    return answer
os.chdir(folder)
out["socket"] = asyncio.run(socket_round_trip())
print(json.dumps(out))
`);
  const REFUSED = "{'code': -32602, 'message': 'Files must exist in the downloads directory'}";
  const stockUpload = harnessTest(REFUSED);
  assert.match(stockUpload.selector.error, /downloads directory/, "stock: a cloud browser gets no file");
  assert.match(stockUpload.socket.error ?? "", /limit/, "stock: the socket refuses a large request");
  for (const file of ["helpers.py", "_ipc.py"]) fs.copyFileSync(path.join(tree, HARNESS, file), path.join(harnessCopy, file));
  const size = (7 << 20) + 5;
  const upload = harnessTest(REFUSED);
  assert.deepEqual(upload.selector, { error: "", path: [[7, null]], same: true, largest: 3 << 20, sizes: [size, 0] });
  assert.deepEqual(upload.node, { error: "", path: [[null, 42]], same: true, largest: 3 << 20, sizes: [size] });
  assert.equal(upload.none.error, "no element for #none");
  assert.deepEqual(upload.socket, { bytes: (5 << 20) + 1 }, "the socket takes a request of 5 MiB");
  const local = harnessTest("");
  assert.deepEqual([local.selector.error, local.selector.largest], ["", 0], "a browser that takes the path gets no bytes");
  assert.match(harnessTest("Node is not a file input element").selector.error, /not a file input/, "another error stays an error");

  // Pairing reply: the Joshu locale overlay replaces the text of Hermes (change slack-connect).
  const { syncHermesLocaleOverlay } = await import(path.join(root, "src/hermesApi.ts"));
  const home = path.join(tmp, "hermes-home");
  assert.equal(await syncHermesLocaleOverlay(home), true);
  assert.equal(await syncHermesLocaleOverlay(home), false, "a second sync changes nothing");
  const pairing = spawnSync(python, ["-c", `
import json
from gateway.run_inbound_unauthorized import pairing_code_reply
print(json.dumps(pairing_code_reply("slack", "AB12CD")))
`], { cwd: hermesRoot, encoding: "utf8", env: { ...process.env, HERMES_HOME: home } });
  assert.equal(pairing.status, 0, pairing.stdout + pairing.stderr);
  const reply = JSON.parse(pairing.stdout.trim().split("\n").pop());
  assert.match(reply, /Your pairing code is `AB12CD` \(valid for 1 hour/);
  assert.match(reply, /Safety app/);
  assert.doesNotMatch(reply, /hermes pairing approve/);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log("test-hermes-patches: ok");
