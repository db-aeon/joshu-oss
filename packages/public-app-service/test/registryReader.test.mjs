import assert from "node:assert/strict";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registryReader } from "../dist/registryReader.js";

test("a new preview link is there at the next request, without a wait", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "registry-reader-"));
  try {
    const file = path.join(dir, "apps.json");
    const app = { name: "tile-counter", uid: 20001, hostname: "maya-tile-counter.box.example", state: "preview", previewLinks: [], restartNonce: 0, createdAt: "2026-12-21T00:00:00.000Z" };
    const write = (text) => {
      writeFileSync(`${file}.tmp`, text);
      renameSync(`${file}.tmp`, file);
    };
    const lines = [];
    const reader = registryReader(file, (line) => lines.push(line));
    assert.deepEqual(reader.current().apps, []);
    write(JSON.stringify({ version: 1, nextUid: 20002, apps: [app] }));
    assert.equal(reader.current().apps[0].previewLinks.length, 0);
    const link = { tokenHash: "a".repeat(64), expiresAt: "2099-01-01T00:00:00.000Z" };
    write(JSON.stringify({ version: 1, nextUid: 20002, apps: [{ ...app, previewLinks: [link] }] }));
    assert.deepEqual(reader.current().apps[0].previewLinks, [link]);
    assert.equal(reader.current(), reader.current(), "no second parse without a change");
    write("{broken");
    assert.equal(reader.current().apps[0].name, "tile-counter", "the last good registry stays");
    assert.equal(lines.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
