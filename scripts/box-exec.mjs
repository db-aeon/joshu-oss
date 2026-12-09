#!/usr/bin/env node
// Run one shell command as root on the Agent37 sandbox of a box. The fleet operator scripts use
// this script in place of `ssh root@<slug>.box.joshu.me` and `docker exec`: each box runs in
// single-container mode on a sandbox, with no SSH and no Docker.
//
// Usage:
//   node scripts/box-exec.mjs <slug> '<command>'
//   node scripts/box-exec.mjs <slug> - < script.sh      (the command comes from stdin)
//
// The sandbox runs the command with `sh -c` and stops it after 900 seconds. The script prints the
// output of the command (stdout to stdout, stderr to stderr) and exits with the exit code of the
// command. It exits with 255 when it cannot run the command (the same code as ssh), for example
// when the box has no running sandbox. The sandbox API can cut a long output: then the script
// writes a warning to stderr.
//
// The script itself changes nothing. The command can change the box, so run a command that writes
// only when the job of the calling script is a repair, and on a live box only when Dan asks.
//
// Credentials: AGENT37_API_KEY or ~/.config/agent37/key (scripts/lib/agent37-box.mjs).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { boxExec } from "./lib/agent37-box.mjs";

export async function runOnBox(slug, command) {
  const out = await boxExec(slug, command);
  return { code: Number.isInteger(out.exit_code) ? out.exit_code : 255, stdout: String(out.stdout ?? ""), stderr: String(out.stderr ?? ""), truncated: Boolean(out.truncated) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [slug, commandArg] = process.argv.slice(2);
  if (!slug || slug === "-h" || slug === "--help") {
    console.error("usage: box-exec.mjs <slug> '<command>' | box-exec.mjs <slug> - < script");
    process.exit(slug ? 0 : 2);
  }
  const command = commandArg === undefined || commandArg === "-" ? readFileSync(0, "utf8") : commandArg;
  if (!command.trim()) {
    console.error("[box-exec] the command is empty");
    process.exit(2);
  }
  try {
    const out = await runOnBox(slug, command);
    process.stdout.write(out.stdout);
    process.stderr.write(out.stderr);
    if (out.truncated) console.error(`[box-exec] ${slug}: the sandbox API cut the output`);
    process.exit(out.code);
  } catch (error) {
    console.error(`[box-exec] ${slug}: ${error.message}`);
    process.exit(255);
  }
}
