#!/usr/bin/env node
/**
 * The lock files that the box image installs from (deploy/Dockerfile, each `npm ci`) are in step with
 * their package.json files. The root lock file is not one of them, so no other test reads these, and
 * an entry that is missing stops only the image build.
 *
 * The test copies the files that the Dockerfile copies before each `npm ci` into an empty folder and
 * runs `npm ci --dry-run` there. The run needs no network when the lock file is correct.
 *
 * Usage: npm run test:image-lock-files
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The files of each `npm ci` of a Dockerfile: [source in the repository, place in the image]. */
function installsOf(dockerfile) {
  const installs = [];
  let files = [];
  for (const line of dockerfile.replace(/\\\n/g, " ").split("\n")) {
    const copy = /^COPY\s+(?!--)(.+)$/.exec(line);
    if (copy) {
      const parts = copy[1].trim().split(/\s+/);
      const dest = parts.pop();
      if (parts.some((source) => source.endsWith("/package-lock.json"))) files = [];
      for (const source of parts.filter((s) => /\/package(-lock)?\.json$/.test(s))) {
        files.push([source, path.join(dest.startsWith("./packages/") ? dest : ".", path.basename(source))]);
      }
    } else if (/^RUN\s(.*&&)?\s*npm ci\s/.test(line)) {
      installs.push(files);
      files = [];
    }
  }
  return installs;
}

/** What `npm ci` says about a set of files, or null when the lock file is in step. */
function lockError(files, edit = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "joshu-lock-"));
  try {
    for (const [source, dest] of files) {
      fs.mkdirSync(path.join(dir, path.dirname(dest)), { recursive: true });
      fs.copyFileSync(path.join(root, source), path.join(dir, dest));
    }
    edit(dir);
    const args = ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", "--dry-run", "--offline", "--loglevel=error"];
    const result = spawnSync("npm", args, { cwd: dir, encoding: "utf8", timeout: 60_000 });
    return result.status === 0 ? null : `${result.stdout}${result.stderr}${result.error ?? ""}`.trim();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const installs = installsOf(fs.readFileSync(path.join(root, "deploy/Dockerfile"), "utf8"));
const locks = installs.map((files) => files.find(([source]) => source.endsWith("package-lock.json"))?.[0]);
assert.deepEqual(locks.slice().sort(), ["deploy/pi/package-lock.json", "deploy/runtime/package-lock.json"], "the Dockerfile installs from these lock files");

installs.forEach((files, index) => {
  const error = lockError(files);
  assert.equal(error, null, `${locks[index]} is out of step. Run npm install --package-lock-only in ${path.dirname(locks[index])}.\n${error}`);
  console.log(`ok ${locks[index]}`);
});

// The test finds the fault of pull request #490: a package without its two type packages in the lock file.
const runtime = installs[locks.indexOf("deploy/runtime/package-lock.json")];
const missing = lockError(runtime, (dir) => {
  const file = path.join(dir, "package-lock.json");
  const lock = JSON.parse(fs.readFileSync(file, "utf8"));
  for (const name of ["@types/node", "undici-types"]) delete lock.packages[`packages/public-app-service/node_modules/${name}`];
  fs.writeFileSync(file, JSON.stringify(lock));
});
// On a computer without the package in the npm cache, npm names it as an address (@types%2fnode).
assert.match(String(missing), /@types(\/|%2f)node/, "missing entries fail");

console.log("test:image-lock-files: ok");
