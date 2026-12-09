#!/usr/bin/env npx tsx
/**
 * Unit tests: HERMES.md tells the agent to keep scratch scripts off the owner's Desktop
 * (Hermes terminal.cwd is the ArozOS Desktop, so files written there show to the owner),
 * and HERMES_WRITE_SAFE_ROOT lets write_file save them in the scratch folder.
 *
 * Usage: npm run test:hermes-context-file
 */
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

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

test("default write safe root holds the Desktop and the scratch folder", () => {
  const prev = process.env.JOSHU_HERMES_WRITE_SAFE_ROOT;
  const prevHome = process.env.HERMES_HOME;
  delete process.env.JOSHU_HERMES_WRITE_SAFE_ROOT;
  process.env.HERMES_HOME = "/root/.hermes";
  try {
    // The Hermes scratch folder that the system prompt of Hermes v0.23.5 names is writable too.
    assert.equal(hermesHomeScratchDir(), "/root/.hermes/cache/scratch");
    const scope = resolveJoshuHermesWorkspaceScope({ desktopRoot: "/data/users/maya/Desktop" });
    assert.equal(
      scope.writeSafeRoot,
      ["/data/users/maya/Desktop", HERMES_SCRATCH_DIR, "/root/.hermes/cache/scratch"].join(path.delimiter),
    );
    assert.equal(scope.terminalCwd, "/data/users/maya/Desktop");

    process.env.JOSHU_HERMES_WRITE_SAFE_ROOT = "/custom/path";
    assert.equal(resolveJoshuHermesWorkspaceScope({ desktopRoot: "/data/users/maya/Desktop" }).writeSafeRoot, "/custom/path");
  } finally {
    if (prev === undefined) delete process.env.JOSHU_HERMES_WRITE_SAFE_ROOT;
    else process.env.JOSHU_HERMES_WRITE_SAFE_ROOT = prev;
    if (prevHome === undefined) delete process.env.HERMES_HOME;
    else process.env.HERMES_HOME = prevHome;
  }
});

test("HERMES.md names the same scratch folder as the write safe root", () => {
  const md = buildHermesContextMarkdown({ ownerName: "Maya", assistantName: "Mina" });
  assert.ok(md.includes(`${HERMES_SCRATCH_DIR}/`));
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

test("HERMES.md has the owner projects rules only while JOSHU_OWNER_PROJECTS is on", () => {
  const saved = process.env.JOSHU_OWNER_PROJECTS;
  try {
    delete process.env.JOSHU_OWNER_PROJECTS;
    const off = buildHermesContextMarkdown({ ownerName: "Maya", assistantName: "Mina" });
    assert.ok(!off.includes("## Projects and tasks of the owner"));
    process.env.JOSHU_OWNER_PROJECTS = "1";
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
