#!/usr/bin/env node
/**
 * Test box manifest: what runs on a test box (for example the canary box) that main does not have.
 *
 * A test box runs a test image built from a branch, and sessions copy fixes onto it by hand
 * (hot-patches) before their pull requests merge. The manifest on the box,
 * /data/test-box-manifest.json, lists the image and each hot-patch: the files on the box,
 * their sha256 at patch time, the pull request, the branch, and the commit. Each session that
 * patches a test box adds an entry, and `check` tells what still matches.
 *
 *   node scripts/test-box-manifest.mjs show  --box <slug>
 *   node scripts/test-box-manifest.mjs check --box <slug>
 *   node scripts/test-box-manifest.mjs add   --box <slug> --repo joshu --pr 349 \
 *        --ref fix/gbrain-serve-orphan --commit <sha> --by "<session>" --backup /data/hotpatch-... \
 *        --source scripts/start-gbrain-mcp-http.sh --file /opt/joshu/scripts/start-gbrain-mcp-http.sh \
 *        [--note "..."]
 *   node scripts/test-box-manifest.mjs image --box <slug> --by "<session>" --ref <branch> --commit <sha> [--note]
 *
 * `--source` names a file of the repository (repeat it); `check` reports when the branch has
 * newer commits for a source, so the patch on the box is old. `--file` names a file on the box
 * (repeat it); `add` records its sha256 now, and `check` reports a file that changed or is gone
 * since (for example after a rebuild of the box from its image, which drops every hot-patch).
 * Repositories: joshu (this checkout) and joshu-design (../joshu-design).
 */
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { boxExec } from "./lib/agent37-box.mjs";

const MANIFEST = "/data/test-box-manifest.json";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPOS = { joshu: root, "joshu-design": path.resolve(root, "..", "joshu-design") };

function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  const opts = { file: [], source: [] };
  for (let i = 0; i < rest.length; i += 2) {
    const key = rest[i].replace(/^--/, "");
    const value = rest[i + 1];
    if (value === undefined) throw new Error(`--${key} needs a value`);
    if (Array.isArray(opts[key])) opts[key].push(value);
    else opts[key] = value;
  }
  return { cmd, opts };
}

async function run(box, command, what) {
  const out = await boxExec(box, command, { what });
  if (out.exit_code !== 0) throw new Error(`${what} failed (exit ${out.exit_code}): ${String(out.stderr).slice(-300)}`);
  return String(out.stdout);
}

async function readManifest(box) {
  const raw = await run(box, `cat ${MANIFEST} 2>/dev/null || echo '{"entries":[]}'`, "read manifest");
  return JSON.parse(raw);
}

async function writeManifest(box, manifest) {
  const b64 = Buffer.from(JSON.stringify(manifest, null, 2) + "\n").toString("base64");
  await run(box, `printf %s '${b64}' | base64 -d > ${MANIFEST}.tmp && mv ${MANIFEST}.tmp ${MANIFEST}`, "write manifest");
}

async function boxHashes(box, files) {
  if (!files.length) return {};
  const quoted = files.map((f) => `'${f.replace(/'/g, "")}'`).join(" ");
  const out = await run(box, `for f in ${quoted}; do if [ -f "$f" ]; then sha256sum "$f"; else echo "missing  $f"; fi; done`, "hash files");
  const hashes = {};
  for (const line of out.trim().split("\n")) {
    const [hash, ...rest] = line.split(/\s+/);
    hashes[rest.join(" ")] = hash === "missing" ? null : hash;
  }
  return hashes;
}

function git(repo, args) {
  return execFileSync("git", ["-C", REPOS[repo], ...args], { encoding: "utf8" }).trim();
}

function newerCommits(entry) {
  if (!entry.ref || !entry.commit || !entry.sources?.length) return [];
  try {
    git(entry.repo, ["fetch", "-q", "origin", entry.ref]);
    return git(entry.repo, ["log", "--format=%h %s", `${entry.commit}..origin/${entry.ref}`, "--", ...entry.sources])
      .split("\n")
      .filter(Boolean);
  } catch (err) {
    return [`(cannot compare: ${String(err.message).split("\n")[0]})`];
  }
}

function mergedState(entry) {
  if (!entry.pr || entry.repo === undefined) return "";
  const repoSlug = entry.repo === "joshu-design" ? "db-aeon/joshu-design" : "db-aeon/joshu";
  try {
    const state = execFileSync("gh", ["pr", "view", String(entry.pr), "--repo", repoSlug, "--json", "state", "--jq", ".state"], {
      encoding: "utf8",
    }).trim();
    return state;
  } catch {
    return "?";
  }
}

async function main() {
  const { cmd, opts } = parseArgs(process.argv.slice(2));
  const box = opts.box;
  if (!box) throw new Error("--box is required");

  if (cmd === "show") {
    console.log(JSON.stringify(await readManifest(box), null, 2));
    return;
  }

  if (cmd === "image") {
    const manifest = await readManifest(box);
    const image = (await run(box, "sed -n 's/^JOSHU_IMAGE_REF=//p' /etc/joshu/instance.env", "image ref")).trim();
    manifest.image = { ref: image, branch: opts.ref, commit: opts.commit, at: new Date().toISOString(), by: opts.by, note: opts.note };
    manifest.entries = [];
    await writeManifest(box, manifest);
    console.log(`image ${image} recorded; hot-patch list cleared (a new image drops every hot-patch)`);
    return;
  }

  if (cmd === "add") {
    for (const k of ["repo", "by"]) if (!opts[k]) throw new Error(`--${k} is required`);
    if (!REPOS[opts.repo]) throw new Error(`--repo must be one of ${Object.keys(REPOS).join(", ")}`);
    if (!opts.file.length) throw new Error("--file is required at least once");
    const hashes = await boxHashes(box, opts.file);
    const missing = opts.file.filter((f) => !hashes[f]);
    if (missing.length) throw new Error(`not on the box: ${missing.join(", ")}`);
    const manifest = await readManifest(box);
    manifest.entries.push({
      at: new Date().toISOString(),
      by: opts.by,
      repo: opts.repo,
      pr: opts.pr ? Number(opts.pr) : undefined,
      ref: opts.ref,
      commit: opts.commit,
      sources: opts.source,
      files: opts.file.map((f) => ({ path: f, sha256: hashes[f] })),
      backup: opts.backup,
      note: opts.note,
    });
    await writeManifest(box, manifest);
    console.log(`added entry ${manifest.entries.length}: ${opts.repo}#${opts.pr ?? "-"} (${opts.file.length} files)`);
    return;
  }

  if (cmd === "check") {
    const manifest = await readManifest(box);
    const image = (await run(box, "sed -n 's/^JOSHU_IMAGE_REF=//p' /etc/joshu/instance.env", "image ref")).trim();
    const recorded = manifest.image?.ref;
    console.log(`image: ${image}${recorded && recorded !== image ? `  (manifest says ${recorded}: the box was rebuilt, hot-patches below are gone)` : ""}`);
    if (manifest.image?.branch) console.log(`  built from ${manifest.image.branch} ${manifest.image.commit ?? ""}`);
    const all = manifest.entries.flatMap((e) => e.files.map((f) => f.path));
    const hashes = await boxHashes(box, [...new Set(all)]);
    let problems = 0;
    // A later entry that names the same box file replaces an earlier patch of that file.
    const lastEntryOf = {};
    manifest.entries.forEach((e, i) => e.files.forEach((f) => (lastEntryOf[f.path] = i)));
    manifest.entries.forEach((e, i) => {
      const state = mergedState(e);
      console.log(`\n${i + 1}. ${e.repo}#${e.pr ?? "-"} ${state ? `[${state}]` : ""} ${e.ref ?? ""} @ ${e.commit?.slice(0, 8) ?? "?"} by ${e.by} at ${e.at}`);
      if (e.note) console.log(`   ${e.note}`);
      let current = 0;
      for (const f of e.files) {
        const now = hashes[f.path];
        const later = lastEntryOf[f.path] > i;
        const status = later ? `superseded by ${lastEntryOf[f.path] + 1}` : now === f.sha256 ? "ok" : now === null ? "GONE" : "CHANGED since patch";
        if (!later) current++;
        if (!later && status !== "ok") problems++;
        console.log(`   ${status.padEnd(20)} ${f.path}`);
      }
      // Newer commits matter only for an entry that still holds a current file.
      // Compare from the newest later entry of the same branch: its commit already covers the
      // commits between them.
      const sameRef = manifest.entries.filter((x, j) => j >= i && x.repo === e.repo && x.ref === e.ref && x.commit);
      const from = sameRef.length ? sameRef[sameRef.length - 1] : e;
      const newer = current ? newerCommits({ ...e, commit: from.commit }) : [];
      if (newer.length) {
        problems++;
        console.log(`   NEWER on ${e.ref}: ${newer.join(" | ")}`);
      }
      if (e.backup) console.log(`   backup: ${e.backup}`);
    });
    console.log(`\n${manifest.entries.length} hot-patch entries, ${problems} need attention`);
    return;
  }

  throw new Error("command must be show, check, add, or image");
}

main().catch((err) => {
  console.error(`[test-box-manifest] ${err.message}`);
  process.exit(1);
});
