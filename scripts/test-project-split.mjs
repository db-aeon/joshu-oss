#!/usr/bin/env npx tsx
/**
 * Unit tests: size check of the project files and the split task (spec project-files,
 * change project-split-rule). A fake Kanban bridge replaces hermes-kanban-bridge.py.
 *
 * Usage: npm run test:project-split
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { queueDueProjectSplits } from "../src/ea/projectSplit.js";

const SECRET = "Confidential candidate note";

/** Fake Kanban bridge. Records each call; `create` returns an open task once per idempotency key. */
function fakeBridge() {
  const calls = [];
  const open = new Map();
  const bridge = async (payload) => {
    calls.push(payload);
    if (payload.action === "ensure_board") return { success: true };
    if (payload.action === "create") {
      if (open.has(payload.idempotency_key)) {
        return { success: true, task_id: open.get(payload.idempotency_key), action_taken: "existing_active" };
      }
      const id = `t_${open.size + 1}`;
      open.set(payload.idempotency_key, id);
      return { success: true, task_id: id, action_taken: "created" };
    }
    throw new Error(`unexpected Kanban bridge action ${payload.action}`);
  };
  return { bridge, calls, creates: () => calls.filter((c) => c.action === "create") };
}

/** Temporary box: a project root for the Joshu state folder and a files root with projects. */
function tempBox(projects) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "project-split-"));
  const filesRoot = path.join(root, "files");
  for (const [slug, files] of Object.entries(projects)) {
    const dir = path.join(filesRoot, "Projects", slug);
    fs.mkdirSync(dir, { recursive: true });
    for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
  }
  return { root, filesRoot };
}

function text(bytes, frontmatter = "status: active") {
  const head = `---\ntitle: "Demo"\n${frontmatter}\n---\n\n${SECRET}\n`;
  return head + "x".repeat(Math.max(0, bytes - head.length));
}

async function run(box, bridge, now = new Date("2026-11-21T10:00:00Z")) {
  return queueDueProjectSplits({ filesRoot: box.filesRoot, projectRoot: box.root, bridge, now });
}

const savedEnv = {
  JOSHU_STATE_DIR: process.env.JOSHU_STATE_DIR,
  JOSHU_PROJECT_SPLIT_MAX_BYTES: process.env.JOSHU_PROJECT_SPLIT_MAX_BYTES,
};
delete process.env.JOSHU_STATE_DIR;
delete process.env.JOSHU_PROJECT_SPLIT_MAX_BYTES;

const logs = [];
const origInfo = console.info;
console.info = (...args) => {
  logs.push(args.join(" "));
};

try {
  // Scenarios "A large about.md", "A large todo.md only", "A small project",
  // "The archive folder", and "A finished project".
  {
    const box = tempBox({
      "hiring-recruiting": { "about.md": text(165_000), "todo.md": text(1_000) },
      "gray-media-work": { "about.md": text(20_000), "todo.md": text(45_000) },
      "mura-unit-lease": { "about.md": text(5_000), "todo.md": text(3_000) },
      _archive: { "about.md": text(50_000) },
      "old-launch": { "about.md": text(60_000, "status: done") },
    });
    const fake = fakeBridge();
    const result = await run(box, fake.bridge);
    const slugs = result.queued.map((q) => q.projectSlug).sort();
    assert.deepEqual(slugs, ["gray-media-work", "hiring-recruiting"]);

    const create = fake.creates().find((c) => c.board === "project-hiring-recruiting");
    assert.ok(create, "split task on the project board");
    assert.match(create.body, /^kind: project_split$/m);
    assert.match(create.body, /^project_slug: hiring-recruiting$/m);
    assert.match(create.body, /^about_md_bytes: 165000$/m);
    assert.match(create.body, /^todo_md_bytes: 1000$/m);
    assert.deepEqual(create.skills, ["ea-project-split"]);
    assert.equal(create.idempotency_key, "project-split:hiring-recruiting");
    assert.equal(create.workspace_path, path.join(box.filesRoot, "Projects", "hiring-recruiting"));
    assert.ok(create.assignee, "assignee set, so the task lands ready");
    assert.notEqual(create.triage, true);

    const splitLogs = logs.filter((l) => l.startsWith("[project-split]"));
    assert.equal(splitLogs.length, 2);
    assert.ok(splitLogs.every((l) => !l.includes(SECRET)), "log has no text from the project files");
    fs.rmSync(box.root, { recursive: true, force: true });
  }

  // Scenario "The limit is changed".
  {
    process.env.JOSHU_PROJECT_SPLIT_MAX_BYTES = "200000";
    const box = tempBox({ "hiring-recruiting": { "about.md": text(165_000) } });
    const fake = fakeBridge();
    const result = await run(box, fake.bridge);
    assert.equal(result.queued.length, 0);
    assert.equal(fake.creates().length, 0);
    delete process.env.JOSHU_PROJECT_SPLIT_MAX_BYTES;
    fs.rmSync(box.root, { recursive: true, force: true });
  }

  // Scenarios "The split task is still open", "The split did not make the project small
  // enough", and "The project grew again later".
  {
    const box = tempBox({ "nova-360": { "about.md": text(910_000) } });
    const fake = fakeBridge();
    const t0 = new Date("2026-11-21T10:00:00Z");
    assert.equal((await run(box, fake.bridge, t0)).queued.length, 1);

    const nextHour = await run(box, fake.bridge, new Date(t0.getTime() + 60 * 60 * 1000));
    assert.equal(nextHour.queued.length, 0);
    assert.deepEqual(nextHour.waiting, ["nova-360"]);

    fs.writeFileSync(path.join(box.filesRoot, "Projects", "nova-360", "about.md"), text(40_000));
    const twoDays = await run(box, fake.bridge, new Date(t0.getTime() + 2 * 24 * 60 * 60 * 1000));
    assert.equal(twoDays.queued.length, 0);
    assert.equal(fake.creates().length, 1);

    fs.writeFileSync(path.join(box.filesRoot, "Projects", "nova-360", "about.md"), text(35_000));
    const eightDays = await run(box, fake.bridge, new Date(t0.getTime() + 8 * 24 * 60 * 60 * 1000));
    assert.equal(eightDays.queued.length, 1);
    assert.equal(fake.creates().length, 2);

    const stateFile = path.join(box.root, ".joshu", "proactive", "project-splits.json");
    const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    assert.ok(state.queuedAt["nova-360"]);
    fs.rmSync(box.root, { recursive: true, force: true });
  }

  // A failed create is reported and does not stop the other projects.
  {
    const box = tempBox({
      alpha: { "about.md": text(40_000) },
      beta: { "about.md": text(40_000) },
    });
    const fake = fakeBridge();
    const failing = async (payload) => {
      if (payload.action === "create" && payload.board === "project-alpha") return { success: false, error: "boom" };
      return fake.bridge(payload);
    };
    const result = await run(box, failing);
    assert.deepEqual(result.errors.map((e) => e.projectSlug), ["alpha"]);
    assert.deepEqual(result.queued.map((q) => q.projectSlug), ["beta"]);
    fs.rmSync(box.root, { recursive: true, force: true });
  }

  // No Projects folder: nothing to do.
  {
    const box = tempBox({});
    const result = await run(box, fakeBridge().bridge);
    assert.deepEqual(result, { queued: [], waiting: [], errors: [] });
    fs.rmSync(box.root, { recursive: true, force: true });
  }
} finally {
  console.info = origInfo;
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

console.log("test-project-split: ok");
