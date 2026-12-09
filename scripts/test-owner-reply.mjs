#!/usr/bin/env npx tsx
/**
 * Unit tests: owner-reply eligibility, ready-create contract, thread dedup, ingress body flag.
 *
 * Usage: npm run test:owner-reply
 */
import assert from "node:assert/strict";
import { isOwnerReplyEligible, ownerReplyIngressPlaybookLines } from "../src/ea/ownerReplyEligibility.js";
import {
  buildOwnerReplyTaskBody,
  findOpenOwnerReplyByThread,
} from "../src/ea/ownerReplyCron.js";
import {
  OWNER_REPLY_DEFAULT_BLOCK_AFTER_CREATE,
  ownerReplyTaskIdempotencyKeyFromMessage,
} from "../src/ea/ownerReplyTypes.js";
import { buildMailIngressTaskBody } from "../src/ea/mailCron.js";

const owner = "sam@work.example";
const owners = [owner, "sam@owner.example"];
const agentEmail = "ava@joshu.me";

process.env.JOSHU_AROZ_USER = owner;

{
  const ok = isOwnerReplyEligible({
    provider: "nylas",
    from: `Sam <${owner}>`,
    to: [agentEmail],
    agentEmails: [agentEmail],
    ownerEmails: owners,
    disposition: "track",
    category: "project_work",
    schedulingPathA: false,
  });
  assert.equal(ok.eligible, true);
  assert.equal(ok.reason, "owner_ask_agent");
}

{
  const no = isOwnerReplyEligible({
    provider: "gmail",
    from: `Sam <${owner}>`,
    ownerEmails: owners,
    disposition: "track",
  });
  assert.equal(no.eligible, false);
  assert.equal(no.reason, "not_agent_inbox");
}

{
  const no = isOwnerReplyEligible({
    provider: "nylas",
    from: "Counterparty <ext@example.com>",
    ownerEmails: owners,
    disposition: "track",
  });
  assert.equal(no.eligible, false);
  assert.equal(no.reason, "not_from_owner");
}

{
  const no = isOwnerReplyEligible({
    provider: "nylas",
    from: owner,
    to: ["Counterparty <ext@example.com>"],
    cc: [agentEmail],
    ownerEmails: owners,
    disposition: "track",
    category: "scheduling",
  });
  assert.equal(no.eligible, false);
  assert.equal(no.reason, "counterparty_thread");
}

{
  const no = isOwnerReplyEligible({
    provider: "nylas",
    from: owner,
    ownerEmails: owners,
    disposition: "track",
    schedulingPathA: true,
  });
  assert.equal(no.eligible, false);
  assert.equal(no.reason, "scheduling_path_a");
}

{
  const no = isOwnerReplyEligible({
    provider: "nylas",
    from: owner,
    ownerEmails: owners,
    disposition: "info",
  });
  assert.equal(no.eligible, false);
  assert.equal(no.reason, "disposition_not_track");
}

{
  const no = isOwnerReplyEligible({
    provider: "nylas",
    from: owner,
    ownerEmails: owners,
    category: "owner_sent_update",
  });
  assert.equal(no.eligible, false);
  assert.equal(no.reason, "owner_sent_update");
}

assert.equal(OWNER_REPLY_DEFAULT_BLOCK_AFTER_CREATE, false);
const taskBody = buildOwnerReplyTaskBody({
  subject: "MCP report",
  fromEmail: owner,
  sourcePath: "connectors/mail/nylas/threads/abc.md",
  messageId: "msg-1",
  threadId: "thread-abc",
  provider: "nylas",
});
assert.match(taskBody, /^kind: owner_reply$/m);
assert.match(taskBody, /^thread_id: thread-abc$/m);
assert.doesNotMatch(taskBody, /awaiting owner or external party/);
assert.doesNotMatch(taskBody, /^setup_mention:/m);

// Setup mention for email (change owner-setup-board, task 5.3).
{
  const withMention = buildOwnerReplyTaskBody({
    subject: "MCP report",
    fromEmail: owner,
    sourcePath: "connectors/mail/nylas/threads/abc.md",
    setupMention: "One setup step is still open: add your mobile in the Telephone app.",
  });
  assert.match(withMention, /^setup_mention: "One setup step is still open: add your mobile in the Telephone app\."$/m);
}

const meetKey = ownerReplyTaskIdempotencyKeyFromMessage("msg-1");
assert.match(meetKey, /^ea-owner-reply-msg-/);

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
  const ingressBody = await buildMailIngressTaskBody(
    {
      filesRoot: "/tmp",
      provider: "nylas",
      threadId: "thread-abc",
      sourcePath: "connectors/mail/nylas/threads/thread-abc.md",
      from: `Sam <${owner}>`,
      to: [agentEmail],
      messageId: "msg-1",
    classification: {
      category: "project_work",
      project_slug: "hermes-mcp-research",
      is_new_track: true,
      reason: "test",
      scheduling_hint: false,
      authorization: {
        agent_authorized: true,
        scheduling_eligible: false,
        reason: "agent_on_recipients",
      },
    },
  },
  null,
  "ava@joshu.me",
  );
  assert.match(ingressBody, /owner_reply_eligible: true/);
  assert.match(ingressBody, /allowed_actions: file,reply/);
  assert.match(ingressBody, /owner_reply_list_tasks/);
  assert.match(ingressBody, /Path D spawn only/);
  assert.match(ingressBody, /do not research or nylas_send_message on ea-mail-ingress/);

  // Owner mailed the agent; classifier tagged scheduling ("invite myself").
  const schedulingOwnerAsk = await buildMailIngressTaskBody(
    {
      filesRoot: "/tmp",
      provider: "nylas",
      threadId: "thread-self-reminder",
      sourcePath: "connectors/mail/nylas/threads/thread-self-reminder.md",
      from: `Sam <${owner}>`,
      to: [agentEmail],
      messageId: "msg-self-reminder",
      classification: {
        category: "scheduling",
        project_slug: "sales-business-development",
        is_new_track: false,
        reason: "owner asked for a calendar reminder",
        scheduling_hint: true,
        authorization: {
          agent_authorized: true,
          scheduling_eligible: true,
          reason: "agent_on_recipients",
        },
      },
    },
    null,
    agentEmail,
  );
  assert.match(schedulingOwnerAsk, /owner_reply_eligible: true/);
  assert.match(schedulingOwnerAsk, /scheduling_eligible: false/);
  assert.match(schedulingOwnerAsk, /allowed_actions: file,reply/);
  assert.match(schedulingOwnerAsk, /owner_reply_list_tasks/);
  assert.doesNotMatch(schedulingOwnerAsk, /scheduling_create_meeting_task/);

  const skipLines = ownerReplyIngressPlaybookLines(false);
  assert.equal(skipLines.length, 0);

  const gmailIngress = await buildMailIngressTaskBody(
    {
      filesRoot: "/tmp",
      provider: "gmail",
      threadId: "g1",
      sourcePath: "connectors/mail/gmail/work/threads/g1.md",
      from: `Sam <${owner}>`,
      accountEmail: owner,
      messageId: "g-msg",
      classification: {
        category: "project_work",
        project_slug: "other",
        is_new_track: true,
        reason: "test",
        scheduling_hint: false,
        authorization: {
          agent_authorized: false,
          scheduling_eligible: false,
          reason: "not_copied_or_delegated",
        },
      },
    },
    null,
    agentEmail,
  );
  assert.match(gmailIngress, /owner_reply_eligible: false/);
  assert.doesNotMatch(gmailIngress, /owner_reply_list_tasks/);
}

await runIngressTests();

// Change owner-email-companion-turn: with switch JOSHU_OWNER_PROJECTS on, mail ingress makes no new
// owner-reply task, and an outsider in CC or BCC keeps the email on the mail path.
async function runSwitchOnTests() {
  const { isOwnerDirectAgentAsk } = await import("../src/ea/ownerReplyEligibility.js");
  const base = { from: `Sam <${owner}>`, ownerEmails: owners, agentEmails: [agentEmail], provider: "nylas" };
  assert.equal(isOwnerDirectAgentAsk({ ...base, to: [agentEmail] }), true);
  assert.equal(isOwnerDirectAgentAsk({ ...base, to: [agentEmail], cc: ["dana@client.example"] }), false, "outsider in CC");
  assert.equal(isOwnerDirectAgentAsk({ ...base, to: [agentEmail], bcc: ["dana@client.example"] }), false, "outsider in BCC");
  assert.equal(isOwnerDirectAgentAsk({ ...base, to: [agentEmail], cc: ["sam@owner.example"] }), true, "second owner address");

  process.env.JOSHU_OWNER_PROJECTS = "1";
  try {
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
    assert.match(alone, /owner_reply_eligible: false/);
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
  } finally {
    delete process.env.JOSHU_OWNER_PROJECTS;
  }
}

await runSwitchOnTests();

console.log("owner-reply unit tests ok");
