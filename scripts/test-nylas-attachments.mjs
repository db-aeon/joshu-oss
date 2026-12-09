#!/usr/bin/env npx tsx
/**
 * Unit tests: Nylas outbound attachment path resolution.
 *
 * Usage: npm run test:nylas-attachments
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  attachmentBytes,
  attachmentSummaryNames,
  loadNylasSendAttachments,
  RELAY_MAX_ATTACHMENT_BYTES,
  resolveAttachmentPath,
} from "../src/nylas/attachments.js";
import { sendAttachmentLimitBytes, sendMessage } from "../src/nylas/client.js";
import { relayErrorText } from "../src/nylas/relayTransport.js";
import { buildNylasSendSummary } from "../src/actionGuard/gate.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nylas-attach-"));
const desktop = path.join(tmp, "Desktop");
fs.mkdirSync(path.join(desktop, "Projects", "demo"), { recursive: true });
const sample = path.join(desktop, "Projects", "demo", "brief.pptx");
fs.writeFileSync(sample, "fake-pptx");

{
  const resolved = resolveAttachmentPath(desktop, "Projects/demo/brief.pptx");
  assert.equal(resolved, sample);
}

{
  const loaded = loadNylasSendAttachments(["Projects/demo/brief.pptx"], desktop);
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].filename, "brief.pptx");
  assert.equal(loaded[0].content.toString(), "fake-pptx");
  assert.match(loaded[0].contentType, /presentation/);
}

{
  assert.throws(() => resolveAttachmentPath(desktop, "/etc/passwd"), /Desktop sandbox/);
}

{
  const names = attachmentSummaryNames([{ path: "Projects/demo/brief.pptx", filename: "Brief.pptx" }]);
  assert.deepEqual(names, ["Brief.pptx"]);
  const summary = buildNylasSendSummary({
    to: "owner@example.com",
    subject: "Deck",
    body: "Attached.",
    attachments: [{ path: "Projects/demo/brief.pptx", filename: "Brief.pptx" }],
  });
  assert.deepEqual(summary.attachments, ["Brief.pptx"]);
}

{
  // Vercel answers HTTP 413 with an error object before the relay runs (a live box, 2026-11-23).
  assert.equal(relayErrorText({ error: { code: "413", message: "Request Entity Too Large" } }, 413), "Nylas relay failed (413): Request Entity Too Large");
  assert.equal(relayErrorText({ error: "grant not found" }, 404), "grant not found", "the text of the relay stays as it was");
  assert.equal(relayErrorText(null, 502), "Nylas relay failed (502)");
}

{
  // In relay mode, attachments over the limit fail before the request, with a reason.
  const saved = { ...process.env };
  Object.assign(process.env, { JOSHU_NYLAS_MODE: "relay", CONTROL_PLANE_URL: "https://cp.invalid", JOSHU_INSTANCE_ID: "i1", INSTANCE_AGENT_TOKEN: "t" });
  try {
    assert.equal(sendAttachmentLimitBytes(), RELAY_MAX_ATTACHMENT_BYTES);
    const big = Buffer.alloc(RELAY_MAX_ATTACHMENT_BYTES + 1);
    const attachments = [{ filename: "update.pdf", contentType: "application/pdf", content: big, size: big.length }];
    assert.equal(attachmentBytes(attachments), RELAY_MAX_ATTACHMENT_BYTES + 1);
    await assert.rejects(
      sendMessage("g1", { to: [{ email: "owner@example.com" }], subject: "s", body: "b", from: "joshu@example.com", attachments }),
      /at most 3\.0 MB of attachments; send a link to the file instead/,
    );
    process.env.JOSHU_NYLAS_MODE = "direct";
    process.env.NYLAS_API_KEY = "k";
    assert.equal(sendAttachmentLimitBytes(), Number.POSITIVE_INFINITY, "direct mode has no limit of the box");
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log("test-nylas-attachments: ok");
