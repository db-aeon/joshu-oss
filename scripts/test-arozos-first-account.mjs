#!/usr/bin/env node
/**
 * Test of the first desktop account (change desktop-owner-account).
 *
 * 1. The page arozos/web-overlays-vanilla/user.html sorts each answer to
 *    POST system/auth/register into a clear message.
 * 2. The ArozOS patch keeps the first account on the owner user: the Go test of
 *    package mod/joshu/owneruser runs on the files of the patch, in a temporary
 *    folder. It needs Go (GitHub runners have it) and not the vendor/arozos submodule.
 * 3. The patch sends register and sign-in through the Joshu wrappers.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const page = readFileSync(path.join(root, "arozos/web-overlays-vanilla/user.html"), "utf8");
const patchFile = path.join(root, "patches/arozos/joshu-core.patch");
const patch = readFileSync(patchFile, "utf8");

// 1. Answers to POST system/auth/register.
const start = page.indexOf("/* joshu-register-outcome-start */");
const end = page.indexOf("/* joshu-register-outcome-end */");
assert.ok(start !== -1 && end > start, "user.html has the outcome function");
const outcome = new Function(`${page.slice(start, end)}; return joshuRegisterOutcome;`)();

const cases = [
  [200, "OK", "ok"],
  [200, { error: "joshu-owner-user-mismatch" }, "wrong-user"],
  [200, { error: "Login is needed to create new user" }, "account-exists"],
  [502, undefined, "starting"],
  [503, undefined, "starting"],
  [0, undefined, "starting"],
  [200, "Error. Missing 'password' paramter", "error"],
  [200, { error: "disk full" }, "error"],
];
for (const [status, data, kind] of cases) {
  assert.equal(outcome(status, data).kind, kind, `${status} ${JSON.stringify(data)} -> ${kind}`);
}
assert.equal(outcome(200, { error: "disk full" }).text, "disk full", "other errors show the box text");

// The username field does not start with a capital on phones, and tells which name to use.
const input = page.match(/<input id="username"[^>]*>/s)?.[0] ?? "";
assert.match(input, /autocapitalize="none"/, "no capital letter on phones");
assert.match(page, /Use the email address that you used to sign up for Joshu\./, "username hint");

// 3. The patch wraps register and sign-in.
assert.match(patch, /\+\s*http\.HandleFunc\("\/system\/auth\/register", joshuOwnerRegister\(authAgent\.HandleRegister\)\)/);
assert.match(patch, /\+\s*http\.HandleFunc\("\/system\/auth\/login", joshuOwnerLogin\(authAgent\.HandleLogin\)\)/);
assert.ok(patch.includes('"joshu-owner-user-mismatch"'), "the patch answers with the error the page reads");

// 2. Go test of the owner user package, from the patch.
const tmp = mkdtempSync(path.join(os.tmpdir(), "joshu-owneruser-"));
try {
  const apply = spawnSync("git", ["apply", "--include=src/mod/joshu/owneruser/*", patchFile], {
    cwd: tmp,
    encoding: "utf8",
  });
  assert.equal(apply.status, 0, `git apply of the owneruser files failed: ${apply.stderr}`);
  writeFileSync(path.join(tmp, "src/go.mod"), "module imuslab.com/arozos\n\ngo 1.21\n");
  const go = spawnSync("go", ["test", "./mod/joshu/owneruser/"], {
    cwd: path.join(tmp, "src"),
    encoding: "utf8",
    env: { ...process.env, GOFLAGS: "-mod=mod", GOTOOLCHAIN: "local" },
  });
  if (go.error?.code === "ENOENT") {
    assert.fail("Go is not installed. Install Go to run this test.");
  }
  assert.equal(go.status, 0, `go test failed:\n${go.stdout}${go.stderr}`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log("test-arozos-first-account: OK");
