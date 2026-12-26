#!/usr/bin/env npx tsx
/**
 * Unit tests: HERMES.md tells the agent to keep scratch scripts off the owner's Desktop
 * (Hermes terminal.cwd is the ArozOS Desktop, so files written there show to the owner),
 * and HERMES_WRITE_SAFE_ROOT lets write_file save them in the scratch folder.
 *
 * Usage: npm run test:hermes-context-file
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { parse } from "yaml";

import { buildHermesContextMarkdown } from "../src/hermesContextFile.js";
import { HERMES_SCRATCH_DIR, hermesHomeScratchDir, resolveJoshuHermesWorkspaceScope } from "../src/joshuFilesPaths.js";

test("HERMES.md keeps scratch scripts off the Desktop", () => {
  const md = buildHermesContextMarkdown({ ownerName: "Maya", assistantName: "Mina" });
  assert.match(md, /## Scratch files/);
  assert.match(md, /\/tmp\/joshu-scratch\//);
  assert.match(md, /execute_code/);
  assert.ok(md.indexOf("## Scratch files") < md.indexOf("## Operating rules"));
});

test("HERMES.md tells the companion to report box problems", () => {
  const md = buildHermesContextMarkdown({ ownerName: "Maya", assistantName: "Mina" });
  const start = md.indexOf("## Box problems");
  assert.ok(start > md.indexOf("## Scratch files") && start < md.indexOf("## Operating rules"));
  const section = md.slice(start, md.indexOf("## Operating rules"));
  assert.match(section, /\/opt\/hermes-agent/);
  assert.match(section, /config\.user\.yaml/);
  assert.match(section, /Joshu team fixes box problems/);
  assert.match(section, /`system:`/);
  assert.match(section, /memory entry or a skill that tells how to get around a guard/);
});

test("HERMES.md tells what to do when a step needs the owner's OK (change owner-prompt-store)", () => {
  const md = buildHermesContextMarkdown({ ownerName: "Maya", assistantName: "Mina" });
  const start = md.indexOf("## Steps that need the owner's OK");
  assert.ok(start > md.indexOf("## Box problems") && start < md.indexOf("## Operating rules"));
  const section = md.slice(start, md.indexOf("## Operating rules"));
  assert.match(section, /Email turn[^\n]*denies such a step at once[^\n]*reply email[^\n]*ask you again in jChat/);
  assert.match(section, /timed out[^\n]*did not consent[^\n]*Do not try the step again or another way/);
});

test("HERMES.md tells a worker how to search memory (change kanban-worker-recall)", () => {
  const md = buildHermesContextMarkdown({ ownerName: "Maya", assistantName: "Mina" });
  const start = md.indexOf("## Memory in a Kanban task");
  assert.ok(start > md.indexOf("## What to remember") && start < md.indexOf("## Box problems"));
  const section = md.slice(start, md.indexOf("## Box problems"));
  assert.match(section, /no memories of the owner automatically/);
  assert.match(section, /call `hindsight_recall` before you act/);
  assert.match(section, /words of the task as the query[^\n]*not the text of the skill/);
});

test("syncHermesContextFile rewrites an older managed HERMES.md and keeps a hand-edited one", async () => {
  const { syncHermesContextFile } = await import("../src/hermesContextFile.js");
  const os = await import("node:os");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-context-sync-"));
  const saved = {};
  for (const name of ["AROZ_DATA", "JOSHU_AROZ_USER", "JOSHU_HERMES_TERMINAL_CWD"]) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
  process.env.AROZ_DATA = path.join(root, "arozos-data");
  const desktop = path.join(process.env.AROZ_DATA, "files", "users", "maya", "Desktop");
  fs.mkdirSync(desktop, { recursive: true });
  const file = path.join(desktop, "HERMES.md");
  try {
    // A HERMES.md that an older release wrote: the managed marker, and no section "Memory in a Kanban task".
    fs.writeFileSync(file, "<!-- joshu-managed: hermes-context -->\n\n# Joshu box context\n\n## What to remember\n");
    // The sync can write the file through resolveJoshuIdentity before it compares, so check the
    // file and not the return value.
    syncHermesContextFile(root);
    assert.match(fs.readFileSync(file, "utf8"), /## Memory in a Kanban task/);
    assert.equal(syncHermesContextFile(root), false, "a second sync changes nothing");

    // A HERMES.md without the managed marker belongs to the owner, so the sync keeps it.
    fs.writeFileSync(file, "# My own notes\n");
    assert.equal(syncHermesContextFile(root), false);
    assert.equal(fs.readFileSync(file, "utf8"), "# My own notes\n");
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("HERMES.md tells where the companion saves a lesson", () => {
  const md = buildHermesContextMarkdown({ ownerName: "Maya", assistantName: "Mina" });
  const start = md.indexOf("## What to remember");
  assert.ok(start > md.indexOf("## Scratch files") && start < md.indexOf("## Box problems"));
  assert.ok(start < md.indexOf("## Operating rules"));
  const section = md.slice(start, md.indexOf("## Box problems"));
  assert.match(section, /rule from the owner[^\n]*target `user`/i);
  assert.match(section, /every task of that kind/);
  assert.match(section, /limit of a tool[^\n]*target `memory`/);
  assert.match(section, /skill of that task/);
  assert.match(section, /`patch`[^\n]*changes only `old_text`/);
});

test("default write safe root holds the Desktop, the scratch folders, and the public apps", () => {
  const prev = process.env.JOSHU_HERMES_WRITE_SAFE_ROOT;
  const prevHome = process.env.HERMES_HOME;
  const prevData = process.env.JOSHU_DATA_ROOT;
  const prevApps = process.env.JOSHU_PUBLIC_APPS_ROOT;
  delete process.env.JOSHU_HERMES_WRITE_SAFE_ROOT;
  delete process.env.JOSHU_PUBLIC_APPS_ROOT;
  process.env.HERMES_HOME = "/root/.hermes";
  process.env.JOSHU_DATA_ROOT = "/data";
  try {
    // The Hermes scratch folder that the system prompt of Hermes v0.23.5 names is writable too.
    assert.equal(hermesHomeScratchDir(), "/root/.hermes/cache/scratch");
    const scope = resolveJoshuHermesWorkspaceScope({ desktopRoot: "/data/users/maya/Desktop" });
    assert.equal(
      scope.writeSafeRoot,
      ["/data/users/maya/Desktop", HERMES_SCRATCH_DIR, "/root/.hermes/cache/scratch", "/data/public-apps"].join(path.delimiter),
    );
    assert.equal(scope.terminalCwd, "/data/users/maya/Desktop");

    process.env.JOSHU_HERMES_WRITE_SAFE_ROOT = "/custom/path";
    assert.equal(resolveJoshuHermesWorkspaceScope({ desktopRoot: "/data/users/maya/Desktop" }).writeSafeRoot, "/custom/path");
  } finally {
    if (prev === undefined) delete process.env.JOSHU_HERMES_WRITE_SAFE_ROOT;
    else process.env.JOSHU_HERMES_WRITE_SAFE_ROOT = prev;
    if (prevHome === undefined) delete process.env.HERMES_HOME;
    else process.env.HERMES_HOME = prevHome;
    if (prevData === undefined) delete process.env.JOSHU_DATA_ROOT;
    else process.env.JOSHU_DATA_ROOT = prevData;
    if (prevApps === undefined) delete process.env.JOSHU_PUBLIC_APPS_ROOT;
    else process.env.JOSHU_PUBLIC_APPS_ROOT = prevApps;
  }
});

test("the start script writes the same write safe root as the Joshu API", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "joshu-write-root-"));
  try {
    const desktop = path.join(tmp, "aroz", "files", "users", "maya", "Desktop");
    fs.mkdirSync(desktop, { recursive: true });
    const hermesHome = path.join(tmp, "hermes");
    fs.mkdirSync(hermesHome);
    const env = { ...process.env, AROZ_DATA: path.join(tmp, "aroz"), HERMES_HOME: hermesHome, JOSHU_DATA_ROOT: "/data" };
    delete env.JOSHU_HERMES_WRITE_SAFE_ROOT;
    delete env.JOSHU_PUBLIC_APPS_ROOT;
    execFileSync(process.execPath, [path.join(import.meta.dirname, "ensure-hermes-gbrain-mcp.mjs")], { env, stdio: "pipe" });
    const line = fs
      .readFileSync(path.join(hermesHome, ".env"), "utf8")
      .split("\n")
      .find((l) => l.startsWith("HERMES_WRITE_SAFE_ROOT="));
    assert.equal(
      line,
      `HERMES_WRITE_SAFE_ROOT=${[desktop, HERMES_SCRATCH_DIR, path.join(hermesHome, "cache", "scratch"), "/data/public-apps"].join(path.delimiter)}`,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("HERMES.md names the same scratch folder as the write safe root", () => {
  const md = buildHermesContextMarkdown({ ownerName: "Maya", assistantName: "Mina" });
  assert.ok(md.includes(`${HERMES_SCRATCH_DIR}/`));
});

test("HERMES.md: a short \"done\" after an owner reminder is about the reminder that was sent last", () => {
  const md = buildHermesContextMarkdown({ ownerName: "Maya", assistantName: "Mina" });
  const start = md.indexOf("## Reminders for the owner");
  const section = md.slice(start, md.indexOf("\n## ", start + 5));
  assert.match(section, /`owner_reminder_list`, then `owner_reminder_stop`/);
  assert.match(section, /"done" soon after an owner reminder is about the owner reminder that was sent last, unless a nudge came after it/);
});

test("HERMES.md tells the companion how to change the channel choice", () => {
  const md = buildHermesContextMarkdown({ ownerName: "Maya", assistantName: "Mina" });
  const start = md.indexOf("## How Joshu reaches the owner");
  assert.ok(start > 0);
  const section = md.slice(start, md.indexOf("\n## ", start + 5));
  assert.match(section, /mcp__joshu_connectors__owner_channel_set/);
  assert.match(section, /stop texting/);
  assert.match(section, /Approval requests .* stay on SMS/);
});

test("HERMES.md tells where to look something up (change content-router)", () => {
  const md = buildHermesContextMarkdown({ ownerName: "Maya", assistantName: "Mina" });
  const start = md.indexOf("## Where to look something up");
  assert.ok(start > md.indexOf("**Quick answer or task.**"));
  const section = md.slice(start, md.indexOf("\n## ", start + 5));
  assert.match(section, /people normally pay for, or get from a dedicated tool\?[^\n]*Data Bodega catalog first \(`mcp__joshu_router__catalog_search`\)/);
  assert.match(section, /If not, use web search\. Use the browser when neither has it/);
  assert.match(section, /Before you buy, load skill \*\*joshu-content-router\*\*/);
});

test("The skill index line of joshu-content-router fits and names Data Bodega", () => {
  const skill = fs.readFileSync(new URL("../integrations/hermes/skills/research/joshu-content-router/SKILL.md", import.meta.url), "utf8");
  const description = parse(skill.split("---")[1]).description;
  assert.match(description, /^Data Bodega: specialized data/);
  // Hermes cuts the index line of a skill after 60 characters.
  assert.ok(description.length <= 60, `${description.length} characters`);
});

test("HERMES.md has the owner projects rules, for every value of the old switch", () => {
  const saved = process.env.JOSHU_OWNER_PROJECTS;
  try {
    process.env.JOSHU_OWNER_PROJECTS = "0";
    const on = buildHermesContextMarkdown({ ownerName: "Maya", assistantName: "Mina" });
    const start = on.indexOf("## Projects and tasks of the owner");
    assert.ok(start > 0);
    const section = on.slice(start, on.indexOf("\n## ", start + 5));
    assert.match(section, /mcp__joshu_connectors__task_start/);
    assert.match(section, /before any other tool/);
    assert.match(section, /flight or hotel search/);
    assert.match(section, /names the project/);
    assert.match(section, /does not need to wait/);
    assert.match(section, /By email, say only that the work goes on/);
    assert.match(section, /ask the owner which one/);
    assert.match(section, /only after the tool returned/);
  } finally {
    if (saved === undefined) delete process.env.JOSHU_OWNER_PROJECTS;
    else process.env.JOSHU_OWNER_PROJECTS = saved;
  }
});

test("HERMES.md tells the companion to pass a correction of an open task to the task (change meeting-one-worker-all-guests)", () => {
  const md = buildHermesContextMarkdown({ ownerName: "Maya", assistantName: "Mina" });
  const line = md.split("\n").find((l) => l.includes("**Owner words about a task.**"));
  assert.ok(line, "the line about owner words is in the context");
  assert.match(line, /corrects or adds to an open task/);
  assert.match(line, /pass the words of the owner with `task_add_detail`/);
  assert.match(line, /do not send the email, book the event, or do another step of that task in this turn/);
});
