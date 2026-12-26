#!/usr/bin/env npx tsx
/**
 * Unit tests: the open tasks of board ea-owner-reply by thread, and the mail ingress card of an email
 * from the owner (change owner-email-companion-turn: mail ingress makes no owner-reply task).
 *
 * Usage: npm run test:owner-reply
 */
import assert from "node:assert/strict";
import { findOpenOwnerReplyByThread } from "../src/ea/ownerReplyCron.js";
import { buildMailIngressTaskBody } from "../src/ea/mailCron.js";

const owner = "sam@work.example";
const agentEmail = "ava@joshu.me";

process.env.JOSHU_AROZ_USER = owner;

{
  const tasks = [
    {
      task_id: "t_open",
      status: "ready",
      body: "kind: owner_reply\nthread_id: thread-abc\nsource_paths:\n  - connectors/mail/nylas/threads/thread-abc.md",
    },
    {
      task_id: "t_other",
      status: "ready",
      body: "kind: owner_reply\nthread_id: other-thread",
    },
  ];
  const hit = findOpenOwnerReplyByThread(tasks, "thread-abc");
  assert.equal(hit?.task_id, "t_open");
  const miss = findOpenOwnerReplyByThread(tasks, "no-such");
  assert.equal(miss, undefined);
}


async function runIngressTests() {
  const card = (overrides) =>
    buildMailIngressTaskBody(
      {
        filesRoot: "/tmp",
        provider: "nylas",
        threadId: "thread-on",
        sourcePath: "connectors/mail/nylas/threads/thread-on.md",
        from: `Sam <${owner}>`,
        to: [agentEmail],
        messageId: "msg-on",
        classification: {
          category: "project_work",
          project_slug: "other",
          is_new_track: false,
          reason: "test",
          scheduling_hint: false,
          authorization: { agent_authorized: true, scheduling_eligible: false, reason: "agent_on_recipients" },
        },
        ...overrides,
      },
      null,
      agentEmail,
    );
  // The fallback of joshu_email: an email to the companion alone that reaches mail ingress.
  const alone = await card({});
  assert.doesNotMatch(alone, /owner_reply_eligible/);
  assert.match(alone, /allowed_actions: file,tell_owner/);
  assert.doesNotMatch(alone, /owner_reply_create_task|Path D/);
  assert.match(alone, /write to you alone, forward the email to you, or text or chat you/);

  // "Send Dana the deck" with Dana in CC: only filing and the file-only notice.
  const ccDeck = await card({ cc: ["Dana <dana@client.example>"] });
  assert.match(ccDeck, /allowed_actions: file,tell_owner/);

  // "Find a time with Dana next week" with Dana in CC: the meeting steps.
  const ccMeeting = await card({
    cc: ["Dana <dana@client.example>"],
    classification: {
      category: "scheduling",
      project_slug: "other",
      is_new_track: false,
      reason: "meeting",
      scheduling_hint: true,
      authorization: { agent_authorized: true, scheduling_eligible: true, reason: "agent_on_recipients" },
    },
  });
  assert.match(ccMeeting, /allowed_actions: file,schedule/);
}

await runIngressTests();

console.log("owner-reply unit tests ok");
