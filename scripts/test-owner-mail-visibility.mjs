#!/usr/bin/env npx tsx
/**
 * Unit tests for owner mail visibility (auto-CC, thread scan, action-guard SMS).
 *
 * Usage: npm run test:owner-mail-visibility
 */
import assert from "node:assert/strict";
import {
  ensureOwnerCcOnExternalSend,
  isExternalSend,
  ownerVisibleOnThreadMirror,
  resolvePrimaryOwnerEmail,
} from "../src/ea/ownerMailVisibility.js";
import { buildNylasSendSummary } from "../src/actionGuard/gate.js";
import { formatApprovalMessage } from "../src/actionGuard/approvalMessage.js";

const ownerEmail = "sam@acme.example";
const agentEmail = "ava@joshu.me";
const externalEmail = "counterparty@example.com";

process.env.JOSHU_AGENT_EMAILS = agentEmail;
process.env.JOSHU_AROZ_USER = ownerEmail;

// resolvePrimaryOwnerEmail falls back to env
{
  const primary = resolvePrimaryOwnerEmail(process.cwd());
  assert.equal(primary, ownerEmail);
}

// External send without owner in cc → owner appended
{
  const result = ensureOwnerCcOnExternalSend({
    to: [{ email: externalEmail }],
    cc: [{ email: agentEmail }],
    bcc: undefined,
    projectRoot: process.cwd(),
  });
  assert.equal(result.ownerCcAdded, true);
  assert.ok(result.cc?.some((r) => r.email === ownerEmail));
}

// Owner already in to → no duplicate cc
{
  const result = ensureOwnerCcOnExternalSend({
    to: [{ email: ownerEmail }],
    cc: undefined,
    bcc: undefined,
    projectRoot: process.cwd(),
  });
  assert.equal(result.ownerCcAdded, false);
  assert.equal(isExternalSend([{ email: ownerEmail }], undefined, undefined, process.cwd()), false);
}

// Owner-only send → no cc injection
{
  const result = ensureOwnerCcOnExternalSend({
    to: [{ email: ownerEmail }],
    cc: undefined,
    bcc: undefined,
    projectRoot: process.cwd(),
  });
  assert.equal(result.ownerCcAdded, false);
  assert.equal(result.cc, undefined);
}

// ownerVisibleOnThreadMirror: owner in earlier thread_messages.from → true
{
  const fm = {
    from: `External <${externalEmail}>`,
    to: [agentEmail],
    cc: [],
    thread_messages: [{ from: `Owner <${ownerEmail}>`, message_id: "m1" }],
  };
  const vis = ownerVisibleOnThreadMirror(fm, "", process.cwd());
  assert.equal(vis.ownerOnThread, true);
  assert.equal(vis.reason, "owner_on_thread_headers");
}

// Agent-only thread (external sender) → false + context snippet
{
  const body = [
    "--- message ---",
    `From: Pat Vendor <pat@vendor.example>`,
    "Subject: Re: Planning",
    "",
    "Can we reschedule to next week? Plus Ava, see below.",
    "",
    "--- message ---",
    `From: Ava <${agentEmail}>`,
    "Subject: Re: Planning",
    "",
    "Here are some times.",
  ].join("\n");
  const fm = {
    from: `Ava <${agentEmail}>`,
    to: [externalEmail, agentEmail],
    cc: [],
    thread_messages: [
      { from: `Pat Vendor <pat@vendor.example>`, message_id: "m1" },
      { from: `Ava <${agentEmail}>`, message_id: "m2" },
    ],
  };
  const vis = ownerVisibleOnThreadMirror(fm, body, process.cwd());
  assert.equal(vis.ownerOnThread, false);
  assert.equal(vis.reason, "owner_not_on_prior_messages");
  assert.ok(vis.threadContextSnippet?.includes("reschedule"));
}

// buildNylasSendSummary passes visibility fields through
{
  const summary = buildNylasSendSummary({
    to: [{ email: externalEmail }],
    subject: "Re: test",
    body: "Hello",
    ownerOnThread: false,
    ownerCcAdded: true,
    threadContextSnippet: "Can we meet?",
  });
  assert.equal(summary.ownerOnThread, false);
  assert.equal(summary.ownerCcAdded, true);
  assert.equal(summary.threadContextSnippet, "Can we meet?");
}

// formatApprovalMessage includes visibility note when ownerOnThread: false
{
  const prompt = {
    id: 3,
    kind: "action_guard",
    step: "Send an email",
    requestLabel: "",
    expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
  };
  const msg = formatApprovalMessage(prompt, "nylas_send_message", {
    to: [{ email: externalEmail }],
    cc: [{ email: ownerEmail }],
    subject: "Re: Planning",
    body: "Proposed times below.",
    ownerOnThread: false,
    ownerCcAdded: true,
    threadContextSnippet: "Can we reschedule to next week?",
  });
  assert.match(msg, /You were not on prior messages in this thread/);
  assert.match(msg, /Owner CC added/);
  assert.match(msg, /Context: Can we reschedule to next week/);
  assert.match(msg, /Proposed times below/);
  assert.match(msg, /Reply YES 3 to allow it or NO 3 to deny it\. If you don't answer in 30 minutes, it won't run\./);
}

console.log("test-owner-mail-visibility: all passed");
