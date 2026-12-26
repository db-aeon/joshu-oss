#!/usr/bin/env node
/**
 * Test of the sandbox for a user file that opens as a page (change user-file-sandbox).
 *
 * 1. The Go test of package mod/joshu/userfile runs on the files of the ArozOS patch, in a
 *    temporary folder. It needs Go (GitHub runners have it) and not the vendor/arozos submodule.
 * 2. The patch puts the sandbox on each ArozOS route that shows a user file.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const patchFile = path.join(root, "patches/arozos/joshu-core.patch");
const added = readFileSync(patchFile, "utf8").split("\n").filter((line) => line.startsWith("+")).join("\n");

for (const line of [
  'http.HandleFunc("/media/", userfile.Handler(mediaServer.ServerMedia))',
  'http.HandleFunc("/media/download/", userfile.Handler(mediaServer.ServerMedia))',
  "w = userfile.Writer(w)", // /share/preview/
  "http.ServeContent(userfile.Writer(w), r, reqPath, fi.ModTime(), f)", // /webdav/
  "io.Copy(userfile.Writer(w), f)", // /fileview/
  "userfile.Writer(w).Write(thumbnailBytes)", // loadThumbnail
]) {
  assert.ok(added.includes(line), `the patch has: ${line}`);
}

const tmp = mkdtempSync(path.join(os.tmpdir(), "joshu-userfile-"));
try {
  const apply = spawnSync("git", ["apply", "--include=src/mod/joshu/userfile/*", patchFile], { cwd: tmp, encoding: "utf8" });
  assert.equal(apply.status, 0, `git apply of the userfile files failed: ${apply.stderr}`);
  writeFileSync(path.join(tmp, "src/go.mod"), "module imuslab.com/arozos\n\ngo 1.21\n");
  const go = spawnSync("go", ["test", "./mod/joshu/userfile/"], {
    cwd: path.join(tmp, "src"),
    encoding: "utf8",
    env: { ...process.env, GOFLAGS: "-mod=mod", GOTOOLCHAIN: "local" },
  });
  assert.notEqual(go.error?.code, "ENOENT", "Go is not installed. Install Go to run this test.");
  assert.equal(go.status, 0, `go test failed:\n${go.stdout}${go.stderr}`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log("test-arozos-user-file-sandbox: OK");
