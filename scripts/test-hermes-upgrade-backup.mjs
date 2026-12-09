#!/usr/bin/env npx tsx
/**
 * Tests: scripts/hermes-upgrade-backup.sh (spec hermes-pin, requirements "Hermes upgrade backup
 * before a new Hermes pin starts" and "Rollback restores the Hermes upgrade backup").
 * Fake pg_dump and pg_restore stand in for PostgreSQL.
 *
 * Usage: npm run test:hermes-upgrade-backup
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, statSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "hermes-upgrade-backup.sh");
const root = mkdtempSync(path.join(tmpdir(), "hermes-upgrade-backup-"));
const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);

function sqlite(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  const run = spawnSync("python3", ["-c", `import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.execute("create table if not exists t(v)"); c.execute("delete from t"); c.execute("insert into t values (?)", (sys.argv[2],)); c.commit()`, file, value]);
  assert.equal(run.status, 0, run.stderr?.toString());
}

function sqliteValue(file) {
  return spawnSync("python3", ["-c", `import sqlite3,sys; print(sqlite3.connect(sys.argv[1]).execute("select v from t").fetchone()[0])`, file], { encoding: "utf8" }).stdout.trim();
}

function setup(name) {
  const dir = path.join(root, name);
  const home = path.join(dir, "hermes");
  const state = path.join(dir, "state");
  const bin = path.join(dir, "pgbin");
  mkdirSync(state, { recursive: true });
  mkdirSync(bin, { recursive: true });
  // The fake pg_dump writes the "database" (a file) to the dump file; pg_restore copies it back.
  const db = path.join(dir, "hindsight-db.txt");
  writeFileSync(db, "memories of A\n");
  writeFileSync(path.join(bin, "pg_dump"), `#!/usr/bin/env bash\nfor a in "$@"; do case "$a" in --file=*) f="\${a#--file=}";; esac; done\ncp "${db}" "$f"\n`);
  writeFileSync(path.join(bin, "pg_restore"), `#!/usr/bin/env bash\nfor a in "$@"; do last="$a"; done\ncp "$last" "${db}"\n`);
  chmodSync(path.join(bin, "pg_dump"), 0o755);
  chmodSync(path.join(bin, "pg_restore"), 0o755);
  sqlite(path.join(home, "state.db"), "sessions of A");
  sqlite(path.join(home, "kanban/boards/ea-mail-ingress/kanban.db"), "tasks of A");
  mkdirSync(path.join(home, "cron"), { recursive: true });
  writeFileSync(path.join(home, "cron/jobs.json"), '{"jobs":"A"}\n');
  writeFileSync(path.join(home, "config.yaml"), "model: A\n");
  return { dir, home, state, bin, db };
}

function run(box, phase, ref, extra = {}) {
  const r = spawnSync("bash", [script, phase], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: box.dir,
      HERMES_HOME: box.home,
      JOSHU_STATE_DIR: box.state,
      HERMES_AGENT_REF: ref,
      HINDSIGHT_POSTGRES_BIN_DIR: box.bin,
      JOSHU_HERMES_PREVIOUS_PIN: A,
      ...extra,
    },
  });
  assert.equal(r.status, 0, `${phase} ${ref}: ${r.stdout}${r.stderr}`);
  return r.stdout + r.stderr;
}

function start(box, ref, extra) {
  return run(box, "files", ref, extra) + run(box, "hindsight", ref, extra);
}

const pin = (box) => readFileSync(path.join(box.home, ".joshu-hermes-pin"), "utf8").trim();
const backupsOf = (box) => readdirSync(path.join(box.state, "hermes-upgrade-backups")).filter((n) => !n.startsWith(".")).sort();

try {
  // First start on a new Hermes pin, on a box from before this change (no pin record).
  let box = setup("upgrade");
  start(box, B);
  const saved = path.join(box.state, "hermes-upgrade-backups", A);
  assert.equal(sqliteValue(path.join(saved, "state.db")), "sessions of A");
  assert.equal(sqliteValue(path.join(saved, "kanban/boards/ea-mail-ingress/kanban.db")), "tasks of A");
  assert.equal(readFileSync(path.join(saved, "cron/jobs.json"), "utf8"), '{"jobs":"A"}\n');
  assert.equal(readFileSync(path.join(saved, "config.yaml"), "utf8"), "model: A\n");
  assert.equal(readFileSync(path.join(saved, "hindsight.dump"), "utf8"), "memories of A\n");
  assert.equal(pin(box), B);

  // Restart on the same Hermes pin: no new backup.
  assert.equal(start(box, B), "");

  // Rollback after a failed canary: the data of B is replaced by the backup of A.
  sqlite(path.join(box.home, "state.db"), "sessions of B");
  writeFileSync(box.db, "memories of B\n");
  writeFileSync(path.join(box.state, "hermes-restore-request"), `${A}\n`);
  start(box, A);
  assert.equal(sqliteValue(path.join(box.home, "state.db")), "sessions of A");
  assert.equal(readFileSync(box.db, "utf8"), "memories of A\n");
  assert.equal(pin(box), A);
  assert.equal(existsSync(path.join(box.state, "hermes-restore-request")), false, "the restore request is used once");

  // Move forward again after a rollback: a new backup of A, and no restore of the old backup of B.
  sqlite(path.join(box.home, "state.db"), "sessions of A after the rollback");
  const out = start(box, B);
  assert.doesNotMatch(out, /restored/);
  assert.equal(sqliteValue(path.join(box.home, "state.db")), "sessions of A after the rollback");
  assert.equal(sqliteValue(path.join(saved, "state.db")), "sessions of A after the rollback");

  // The rollback path of deploy-release.mjs writes the restore request with this command.
  const { hermesRestoreRequestCommand } = await import("./lib/agent37-box.mjs");
  assert.throws(() => hermesRestoreRequestCommand("a; rm -rf /"), /not a commit/);
  const request = spawnSync("bash", ["-c", hermesRestoreRequestCommand(A)], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, JOSHU_STATE_DIR: box.state },
  });
  assert.equal(request.status, 0, request.stderr);
  assert.equal(readFileSync(path.join(box.state, "hermes-restore-request"), "utf8"), `${A}\n`);
  rmSync(path.join(box.state, "hermes-restore-request"));

  // A start on an older Hermes pin without a restore request does not restore.
  sqlite(path.join(box.home, "state.db"), "sessions of B");
  start(box, A);
  assert.equal(sqliteValue(path.join(box.home, "state.db")), "sessions of B");

  // Third upgrade: only the two newest backups stay.
  box = setup("keep-two");
  start(box, B);
  utimesSync(path.join(box.state, "hermes-upgrade-backups", A), new Date(1000), new Date(1000));
  start(box, C);
  const D = "d".repeat(40);
  start(box, D);
  assert.deepEqual(backupsOf(box), [B, C]);

  // A restore request for a commit that the image does not run is ignored.
  box = setup("wrong-request");
  start(box, B);
  writeFileSync(path.join(box.state, "hermes-restore-request"), `${C}\n`);
  assert.match(start(box, B), /ignored the restore request/);

  // A new box records its Hermes pin and makes no backup.
  box = setup("new-box");
  rmSync(path.join(box.home), { recursive: true });
  start(box, B);
  assert.equal(pin(box), B);
  assert.deepEqual(backupsOf(box), []);

  // A failed dump fails the step and keeps the old pin, so the next start tries again.
  box = setup("dump-fails");
  writeFileSync(path.join(box.bin, "pg_dump"), "#!/usr/bin/env bash\necho 'disk full' >&2\nexit 1\n");
  run(box, "files", B);
  const failed = spawnSync("bash", [script, "hindsight"], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, HERMES_HOME: box.home, JOSHU_STATE_DIR: box.state, HERMES_AGENT_REF: B, HINDSIGHT_POSTGRES_BIN_DIR: box.bin },
  });
  assert.notEqual(failed.status, 0);
  assert.equal(existsSync(path.join(box.home, ".joshu-hermes-pin")), false);

  // The marker of a failed backup keeps the Hermes gateway down and shows in the health report.
  const { hermesUpgradeBackupFailure } = await import("../src/joshuStateDir.ts");
  process.env.JOSHU_STATE_DIR = box.state;
  assert.equal(hermesUpgradeBackupFailure(), null);
  writeFileSync(path.join(box.state, "hermes-upgrade-backup-failed"), "Hermes upgrade backup failed in phase hindsight\n");
  assert.equal(hermesUpgradeBackupFailure(), "Hermes upgrade backup failed in phase hindsight");
  const health = readFileSync(path.join(path.dirname(script), "../src/instanceHealth.ts"), "utf8");
  assert.match(health, /upgradeBackupFailed: hermesBackupFailure/);
  const hermesApi = readFileSync(path.join(path.dirname(script), "../src/hermesApi.ts"), "utf8");
  assert.match(hermesApi, /Hermes gateway not started: \$\{backupFailure\}/);

  // A sandbox box keeps the Hermes pin of an older release in instance.env, because its release
  // update rewrites only the image and the version. The pin of the image wins, so the backup runs.
  const pinLib = path.join(path.dirname(script), "lib", "image-hermes-pin.sh");
  const envFile = path.join(root, "instance.env");
  writeFileSync(envFile, `JOSHU_RELEASE_VERSION=0.1.69\nHERMES_AGENT_REF=${A}\nOTHER=1\n`);
  chmodSync(envFile, 0o600);
  const pinned = spawnSync("bash", ["-c", `HERMES_AGENT_REF=${A}; source "$1"; use_image_hermes_pin ${B} "$2" >/dev/null; echo "$HERMES_AGENT_REF"`, "_", pinLib, envFile], { encoding: "utf8" });
  assert.equal(pinned.status, 0, pinned.stderr);
  assert.equal(pinned.stdout.trim(), B);
  assert.equal(readFileSync(envFile, "utf8"), `JOSHU_RELEASE_VERSION=0.1.69\nHERMES_AGENT_REF=${B}\nOTHER=1\n`);
  assert.equal(statSync(envFile).mode & 0o777, 0o600);
  // Without an image pin (an old image, or a value that is no commit), nothing changes.
  const kept = spawnSync("bash", ["-c", `HERMES_AGENT_REF=${A}; source "$1"; use_image_hermes_pin "not a commit" "$2"; echo "$HERMES_AGENT_REF"`, "_", pinLib, envFile], { encoding: "utf8" });
  assert.equal(kept.stdout.trim(), A);
  assert.match(readFileSync(envFile, "utf8"), new RegExp(`HERMES_AGENT_REF=${B}`));
  const startScript = readFileSync(path.join(path.dirname(script), "../deploy/scripts/vps-start.sh"), "utf8");
  assert.ok(startScript.indexOf('IMAGE_HERMES_AGENT_REF="${HERMES_AGENT_REF:-}"') < startScript.indexOf('load_env_file "/etc/joshu/instance.env"'));
  assert.ok(startScript.indexOf("use_image_hermes_pin") < startScript.indexOf("hermes_upgrade_backup files"));
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log("test-hermes-upgrade-backup: ok");
