#!/usr/bin/env node
/**
 * A reply of the companion goes only to the reply-all recipients of the parent message and the
 * owner, and quotes the parent message (spec companion-email-send, change mail-reply-all).
 *
 * Part 1 tests the helpers. Part 2 runs the send route against a fake control plane relay.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import express from "express";

import {
  buildQuotedParentHtml,
  formatQuoteDate,
  recipientsNotOnThread,
  replyAllRecipients,
} from "../dist/nylas/replyAll.js";
import { formatApprovalMessage } from "../dist/actionGuard/approvalMessage.js";

const OWNER = "owner@example.com";
const COMPANION = "companion@joshu.example";
const companion = new Set([COMPANION]);
// Mon, Dec 7, 2026 14:50:14 UTC = 6:50 AM in Los Angeles.
const PARENT_DATE = 1796655014;

/** The parent message of 2026-12-07: no To, CC Elizabeth, Maxwell, and the companion; two people in BCC. */
const handoff = {
  id: "msg-handoff",
  subject: "Re: Intro to Partner",
  from: OWNER,
  fromName: "Owner Name",
  cc: ["Elizabeth@Partner.example", "maxwell@partner.example", COMPANION],
  date: PARENT_DATE,
  body: '<div dir="auto">Copying Mina (my Joshu), please share some times.</div>',
};

// ---- Part 1: helpers ----

const replyAll = replyAllRecipients(handoff, companion);
assert.deepEqual(replyAll.sort(), [OWNER, "elizabeth@partner.example", "maxwell@partner.example"].sort());

const owners = new Set([OWNER, "owner.personal@example.com"]);
const leaked = recipientsNotOnThread({
  recipients: [
    { email: "elizabeth@partner.example" },
    { email: "maxwell@partner.example" },
    { email: "guy@partner.example" },
    { email: "john@intro.example" },
  ],
  replyAll,
  ownerEmails: owners,
});
assert.deepEqual(leaked, ["guy@partner.example", "john@intro.example"], "BCC people from quoted text are refused");

assert.deepEqual(
  recipientsNotOnThread({
    recipients: [{ email: "MAXWELL@partner.example" }, { email: "elizabeth@partner.example" }, { email: OWNER }],
    replyAll,
    ownerEmails: owners,
  }),
  [],
  "a reply-all in any case is allowed",
);

const outsiderParent = { from: "guest@other.example", to: [COMPANION], cc: [] };
assert.deepEqual(
  recipientsNotOnThread({
    recipients: [{ email: "owner.personal@example.com" }],
    replyAll: replyAllRecipients(outsiderParent, companion),
    ownerEmails: owners,
  }),
  [],
  "a reply to the owner only is allowed, also when the parent message does not name the owner",
);

const fromCompanion = { from: COMPANION, to: ["guest@other.example"], cc: [OWNER] };
assert.deepEqual(replyAllRecipients(fromCompanion, companion).sort(), [OWNER, "guest@other.example"].sort());

assert.equal(formatQuoteDate(PARENT_DATE, "America/Los_Angeles"), "Mon, Dec 7, 2026 at 6:50 AM");
assert.equal(formatQuoteDate(PARENT_DATE), "Mon, Dec 7, 2026 at 2:50 PM", "UTC fallback");
assert.equal(formatQuoteDate(PARENT_DATE, "Not/AZone"), "Mon, Dec 7, 2026 at 2:50 PM", "invalid zone falls back to UTC");

const quoteHtml = buildQuotedParentHtml(handoff, "America/Los_Angeles");
assert.match(quoteHtml, /class="gmail_quote/);
assert.match(quoteHtml, /On Mon, Dec 7, 2026 at 6:50 AM Owner Name &lt;<a href="mailto:owner@example.com">owner@example.com<\/a>&gt; wrote:/);
assert.ok(quoteHtml.includes(handoff.body), "an HTML body is quoted as is");

const plain = buildQuotedParentHtml({ from: "guest@other.example", date: PARENT_DATE, body: "Hi\n<script>x()</script>" });
assert.ok(plain.includes("Hi<br>&lt;script&gt;x()&lt;/script&gt;"), "a plain-text body is escaped with line breaks");
assert.ok(!plain.includes("<script>"), "no text of a plain-text body is read as HTML");

const approvalPrompt = {
  id: 1,
  kind: "action_guard",
  step: "Send an email",
  requestLabel: "",
  expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
};
const approval = formatApprovalMessage(approvalPrompt, "nylas_send_message", {
  to: ["elizabeth@partner.example"],
  cc: ["sarah@new.example"],
  subject: "Re: Intro to Partner",
  addedRecipients: ["sarah@new.example"],
});
assert.match(approval, /New on this thread \(you asked to add\): sarah@new\.example/);

// ---- Part 2: the send route against a fake relay ----

const root = fs.mkdtempSync(path.join(os.tmpdir(), "joshu-reply-all-"));
const joshuDir = path.join(root, ".local", "arozos-data", "files", "users", OWNER, ".joshu");
fs.mkdirSync(path.join(root, ".local", "arozos-data", "files", "users", OWNER, "Desktop", "joshu's files"), {
  recursive: true,
});
fs.mkdirSync(path.join(joshuDir, "nylas"), { recursive: true });
fs.writeFileSync(
  path.join(joshuDir, "nylas", "agent.json"),
  JSON.stringify({ grantId: "grant-1", email: COMPANION, createdAt: new Date().toISOString() }),
);
fs.writeFileSync(
  path.join(joshuDir, "nylas", "profile.json"),
  JSON.stringify({ assistantEmail: COMPANION, primaryWorkEmail: OWNER, timezone: "America/Los_Angeles" }),
);

const sends = [];
const relay = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    const { op, args } = JSON.parse(raw);
    res.setHeader("Content-Type", "application/json");
    if (op === "getMessage" && args.messageId === handoff.id) {
      res.end(JSON.stringify({ result: handoff }));
    } else if (op === "sendMessage") {
      sends.push(args);
      res.end(JSON.stringify({ result: `sent-${sends.length}` }));
    } else {
      res.statusCode = 404;
      res.end(JSON.stringify({ error: `unexpected op ${op}` }));
    }
  });
});
await new Promise((resolve) => relay.listen(0, "127.0.0.1", resolve));

Object.assign(process.env, {
  JOSHU_NYLAS_MODE: "relay",
  CONTROL_PLANE_URL: `http://127.0.0.1:${relay.address().port}`,
  JOSHU_INSTANCE_ID: "inst-1",
  INSTANCE_AGENT_TOKEN: "inst-1.token",
  JOSHU_ACTION_GUARD_ENABLED: "false",
  JOSHU_OWNER_EMAIL: OWNER,
  AROZ_DATA: path.join(root, ".local", "arozos-data"),
});
delete process.env.JOSHU_AROZ_USER;

const { registerNylasRoutes } = await import("../dist/nylas/routes.js");
const app = express();
app.use(express.json({ limit: "5mb" }));
const router = express.Router();
registerNylasRoutes(router, { projectRoot: root });
app.use(router);
const server = await new Promise((resolve) => {
  const s = app.listen(0, "127.0.0.1", () => resolve(s));
});
const base = `http://127.0.0.1:${server.address().port}`;

async function send(body, headers = {}) {
  const res = await fetch(`${base}/api/nylas/messages/send`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

const reply = {
  subject: "Re: Intro to Partner",
  body: "Here are three times.",
  replyToMessageId: handoff.id,
  to: ["elizabeth@partner.example", "maxwell@partner.example"],
};

try {
  // The worker adds the two BCC people from the quoted text: refused, nothing sent.
  const refused = await send({ ...reply, cc: ["guy@partner.example", "john@intro.example"] });
  assert.equal(refused.status, 400, JSON.stringify(refused.json));
  assert.equal(refused.json.error, "reply_recipient_not_on_thread");
  assert.deepEqual(refused.json.recipients, ["guy@partner.example", "john@intro.example"]);
  assert.ok(refused.json.allowed.includes("elizabeth@partner.example"));
  assert.equal(sends.length, 0, "a refused reply sends nothing");

  // A reply-all goes out, with the quoted parent message after the signature.
  const ok = await send({ ...reply, cc: [OWNER] });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(sends.length, 1);
  const html = sends[0].body;
  assert.match(html, /On Mon, Dec 7, 2026 at 6:50 AM Owner Name/);
  assert.ok(html.indexOf("Here are three times.") < html.indexOf("gmail_quote"), "the quote comes after the text");
  assert.equal(sends[0].replyToMessageId, handoff.id);

  // The owner asked to add Sarah: addRecipients lets her through and puts her in CC.
  const added = await send({ ...reply, cc: [OWNER], addRecipients: ["sarah@new.example"] });
  assert.equal(added.status, 200, JSON.stringify(added.json));
  assert.ok(added.json.cc.includes("sarah@new.example"), "an added person goes in CC");
  assert.equal(sends.length, 2);

  // addRecipients does not let other people through To or CC.
  const stillRefused = await send({
    ...reply,
    cc: ["guy@partner.example"],
    addRecipients: ["sarah@new.example"],
  });
  assert.equal(stillRefused.status, 400);
  assert.deepEqual(stillRefused.json.recipients, ["guy@partner.example"]);
  assert.equal(sends.length, 2);

  // A new email (no replyToMessageId) to a person not on any thread: no check, no quote.
  const fresh = await send({ subject: "Hello", body: "A new email.", to: ["sarah@new.example"] });
  assert.equal(fresh.status, 200, JSON.stringify(fresh.json));
  assert.ok(!sends[2].body.includes("gmail_quote"), "a new email has no quoted parent message");

  // The owner writing in jMail picks recipients freely and gets no quote.
  const jmail = await send(
    { ...reply, cc: ["guy@partner.example"] },
    { "x-joshu-mail-client": "jmail", "sec-fetch-site": "same-origin" },
  );
  assert.equal(jmail.status, 200, JSON.stringify(jmail.json));
  assert.ok(!sends[3].body.includes("gmail_quote"), "a jMail send of the owner has no quoted parent message");
} finally {
  server.close();
  relay.close();
  fs.rmSync(root, { recursive: true, force: true });
}

console.log("test-nylas-reply-all: ok");
