#!/usr/bin/env npx tsx
/**
 * Unit tests: the mirror file of a calendar event is written only when its content changes
 * apart from `synced_at` (spec connector-cron; OpenSpec change calendar-mirror-skip-unchanged).
 *
 * Usage: npm run test:calendar-mirror-unchanged
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { writeCalendarEventMirror } from "../src/connectors/mirror.js";

const eventsDir = fs.mkdtempSync(path.join(os.tmpdir(), "calendar-mirror-"));
const eventId = "46e1bde9-68b2-4661-a903-4127082a68d4";

function event(syncedAt, title = "Slack re-authentication") {
  return {
    eventsDir,
    eventId,
    frontmatter: {
      source: "nylas",
      external_id: eventId,
      title,
      start: "2026-11-24T18:00:00.000Z",
      end: "2026-11-24T18:30:00.000Z",
      synced_at: syncedAt,
    },
    bodyMarkdown: "Short call to re-authenticate the Slack connection.",
  };
}

try {
  // A new event is written.
  const first = await writeCalendarEventMirror(event("2026-11-24T05:24:39.938Z"));
  assert.equal(first.written, true);
  const firstText = fs.readFileSync(first.filePath, "utf8");
  assert.match(firstText, /synced_at: 2026-11-24T05:24:39.938Z/);
  const firstMtime = fs.statSync(first.filePath).mtimeMs;

  // The next sync lists the same event: the file stays as it was, old synced_at included.
  const second = await writeCalendarEventMirror(event("2026-11-24T05:34:39.835Z"));
  assert.equal(second.written, false);
  assert.equal(second.filePath, first.filePath);
  assert.equal(fs.readFileSync(first.filePath, "utf8"), firstText);
  assert.equal(fs.statSync(first.filePath).mtimeMs, firstMtime);

  // The event changes: the file is written with the new content and the new synced_at.
  const third = await writeCalendarEventMirror(event("2026-11-24T05:44:39.000Z", "Slack re-auth (moved)"));
  assert.equal(third.written, true);
  const thirdText = fs.readFileSync(third.filePath, "utf8");
  assert.match(thirdText, /title: Slack re-auth \(moved\)/);
  assert.match(thirdText, /synced_at: 2026-11-24T05:44:39.000Z/);

  console.log("calendar-mirror-unchanged: ok");
} finally {
  fs.rmSync(eventsDir, { recursive: true, force: true });
}
