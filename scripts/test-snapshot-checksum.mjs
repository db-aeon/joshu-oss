#!/usr/bin/env npx tsx
/**
 * Unit test: the checksum of a snapshot archive (change box-update-fixes).
 *
 * sha256File reads the file in chunks. Node.js cannot read a file of more than 2 GiB in one
 * call, so the snapshot before an update failed on a box with a large archive. The test uses a
 * small chunk size, so a small file takes many reads.
 *
 * Usage: npm run test:snapshot-checksum
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { sha256File } from "../packages/box-state/src/snapshot.js";

const dir = await mkdtemp(path.join(tmpdir(), "snapshot-checksum-"));
const sha = (data) => createHash("sha256").update(data).digest("hex");

// A file that takes many reads, with a last read that is shorter than the chunk.
const data = randomBytes(1000);
const file = path.join(dir, "archive.tar.gz");
await writeFile(file, data);
assert.deepEqual(sha256File(file, 64), { sha256: sha(data), bytes: 1000 });
// A file with the exact size of some chunks.
assert.deepEqual(sha256File(file, 250), { sha256: sha(data), bytes: 1000 });
// The default chunk size reads this file in one read.
assert.deepEqual(sha256File(file), { sha256: sha(data), bytes: 1000 });
// An empty file.
const empty = path.join(dir, "empty");
await writeFile(empty, "");
assert.deepEqual(sha256File(empty, 64), { sha256: sha(""), bytes: 0 });
// A missing file is an error, as before.
assert.throws(() => sha256File(path.join(dir, "missing")), /ENOENT/);

console.log("ok snapshot checksum");
