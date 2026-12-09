#!/usr/bin/env node
/**
 * ensure_hermes_runtime_config in deploy/scripts/vps-start.sh keeps one line for each key in
 * ~/.hermes/.env. Images before 0.1.60 added the Telegram and Langfuse lines again at each start.
 * On 2026-11-01 one box had 218 copies of TELEGRAM_BOT_TOKEN and another box 500 copies of
 * TELEGRAM_ALLOWED_USERS. The script does not write those keys, so only the collapse step
 * removes their copies.
 *
 * The test cuts the function out of the real script and runs it two times on a test file.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const script = readFileSync(path.join(root, "deploy/scripts/vps-start.sh"), "utf8");
const fn = script.match(/^ensure_hermes_runtime_config\(\) \{\n[\s\S]*?\n\}\n/m)?.[0];
assert.ok(fn, "ensure_hermes_runtime_config is in vps-start.sh");

const tmp = mkdtempSync(path.join(tmpdir(), "joshu-vps-dotenv-"));
const hermesHome = path.join(tmp, "hermes");
const appDir = path.join(tmp, "app");
mkdirSync(hermesHome);
mkdirSync(appDir);
const dotenv = path.join(hermesHome, ".env");

function run() {
  const result = spawnSync("bash", ["-c", `${fn}\nensure_hermes_runtime_config`], {
    env: {
      PATH: process.env.PATH,
      HERMES_HOME: hermesHome,
      APP_DIR: appDir,
      OPENROUTER_API_KEY: "or-new",
      HERMES_LANGFUSE_ENV: "production",
    },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
}

function count(text, key) {
  return text.split("\n").filter((line) => line.startsWith(`${key}=`)).length;
}

try {
  // No model block, so the function appends one and does not run `sed -i` (GNU and BSD differ).
  writeFileSync(path.join(hermesHome, "config.yaml"), "skills: {}\n");
  writeFileSync(
    dotenv,
    [
      "# kept comment",
      "JOSHU_FILES_ROOT=/files",
      "",
      ...Array.from({ length: 5 }, () => ["TELEGRAM_BOT_TOKEN=tg-old", "TELEGRAM_ALLOWED_USERS=42", "HERMES_LANGFUSE_ENV=old"]).flat(),
      "OPENROUTER_API_KEY=or-old",
      "OPENROUTER_API_KEY=or-old",
      "TELEGRAM_BOT_TOKEN=tg-current",
      "SLACK_BOT_TOKEN=xoxb-1",
      "",
    ].join("\n"),
  );

  run();
  const once = readFileSync(dotenv, "utf8");
  run();
  const twice = readFileSync(dotenv, "utf8");
  assert.equal(twice, once, "a second start does not change the file");

  for (const key of ["TELEGRAM_BOT_TOKEN", "TELEGRAM_ALLOWED_USERS", "HERMES_LANGFUSE_ENV", "OPENROUTER_API_KEY", "SLACK_BOT_TOKEN", "JOSHU_FILES_ROOT"]) {
    assert.equal(count(twice, key), 1, `one ${key} line`);
  }
  assert.match(twice, /^TELEGRAM_BOT_TOKEN=tg-current$/m, "a key the script does not write keeps its last value");
  assert.match(twice, /^TELEGRAM_ALLOWED_USERS=42$/m);
  assert.match(twice, /^OPENROUTER_API_KEY=or-new$/m, "a written key gets the value of the environment");
  assert.match(twice, /^HERMES_LANGFUSE_ENV=production$/m);
  assert.match(twice, /^# kept comment$/m, "comments stay");
  console.log("PASS vps-start keeps one ~/.hermes/.env line for each key");
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
