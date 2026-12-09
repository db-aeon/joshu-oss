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

/** Target files of each Hermes patch, relative to the Hermes checkout. */
const PATCHES = {
  "patch-hermes-approval-no-permanent.py": ["tools/approval.py"],
  "patch-hermes-approval-transport-all-gates.py": ["tools/approval.py"],
  "patch-hermes-cron-data-collection.py": ["cron/scheduler.py"],
  "patch-hermes-ea-kanban-no-autodecompose.py": ["hermes_cli/kanban_db.py", "gateway/kanban_watchers_dispatcher.py"],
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
  const load = (relative, moduleName) => `
import importlib.util, sys
sys.path.insert(0, ${JSON.stringify(hermesRoot)})
spec = importlib.util.spec_from_file_location(${JSON.stringify(moduleName)}, ${JSON.stringify(path.join(tree, relative))})
m = importlib.util.module_from_spec(spec)
sys.modules[${JSON.stringify(moduleName)}] = m
spec.loader.exec_module(m)
`;
  const py = (code) => {
    const out = spawnSync(python, ["-c", code], { cwd: hermesRoot, encoding: "utf8", env: { ...process.env, HERMES_HOME: tmp } });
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
  assert.match(actionGate.deny[1], /^BLOCKED: User denied this action through the selected approval transport\. The user has NOT consented/);
  assert.deepEqual(actionGate.calls, ["<write to ~/.bashrc>", "<write to ~/.bashrc>"]);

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
