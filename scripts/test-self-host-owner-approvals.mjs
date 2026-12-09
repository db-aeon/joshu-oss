#!/usr/bin/env node
/**
 * Spec action-guard (change self-host-owner-approvals): the action guard is on by default on a
 * self-hosted box and off by default on a managed box, and no box skips approvals when the action
 * guard is on without an owner channel.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { gateNylasSendRequest } from "../dist/actionGuard/nylasSendGate.js";
import { respondNylasSendGate } from "../dist/actionGuard/nylasSendGateResponse.js";
import { isActionGuardEnabled, loadActionGuardPolicy } from "../dist/actionGuard/policy.js";
import { isComposioMcpGuardRequired } from "../dist/mcpDependencyHealth.js";
import { readSafetySettings } from "../dist/safetySettings/store.js";
import { setSmsTransportForTests } from "../dist/twilioSmsSend.js";

const OWNER_EMAIL = "owner@example.com";
const TWILIO_ENV = {
  TWILIO_ACCOUNT_SID: "AC00000000000000000000000000000000",
  TWILIO_AUTH_TOKEN: "test",
  TWILIO_PHONE_NUMBER: "+15550009999",
  TWILIO_SMS_WEBHOOK_URL: "https://box.test/sms/inbound",
  TWILIO_OWNER_CALLER: "+15550001111",
};
const CLEARED = [
  "JOSHU_ACTION_GUARD_ENABLED",
  "JOSHU_ACTION_GUARD_TIMEOUT_MS",
  "JOSHU_STANDALONE",
  "INSTANCE_AGENT_TOKEN",
  "COMPOSIO_API_KEY",
  "JOSHU_FILES_ROOT",
  "JOSHU_DESKTOP_ROOT",
  "JOSHU_OWNER_EMAIL",
  ...Object.keys(TWILIO_ENV),
];
for (const key of CLEARED) delete process.env[key];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "joshu-self-host-approvals-"));
// No provision file: provisionEnvTrim falls back to process.env.
process.env.JOSHU_COMPOSE_ENV_FILE = path.join(tmp, "missing-instance.env");
process.env.AROZ_DATA = path.join(tmp, "arozos-data");
process.env.JOSHU_AROZ_USER = "owner";
const configDir = path.join(tmp, "arozos-data", "files", "users", "owner", ".joshu");
fs.mkdirSync(path.join(configDir, "nylas"), { recursive: true });
fs.writeFileSync(path.join(configDir, "nylas", "profile.json"), JSON.stringify({ primaryWorkEmail: OWNER_EMAIL }));
const policyFile = path.join(configDir, "action-guard", "policy.json");

const root = tmp;
const toOwner = { to: OWNER_EMAIL, subject: "Summary", body: "Your day." };
const toOther = { to: "guest@example.com", subject: "Re: Meeting", body: "Yes, Tuesday works." };

function managedBox() {
  process.env.INSTANCE_AGENT_TOKEN = "managed-box-token";
  delete process.env.JOSHU_STANDALONE;
}
function selfHostedBox() {
  delete process.env.INSTANCE_AGENT_TOKEN;
  process.env.JOSHU_STANDALONE = "1";
}
function writePolicy(policy) {
  fs.mkdirSync(path.dirname(policyFile), { recursive: true });
  fs.writeFileSync(policyFile, JSON.stringify(policy));
}
function fakeResponse() {
  const res = { statusCode: 200, body: null };
  res.status = (code) => ((res.statusCode = code), res);
  res.json = (body) => ((res.body = body), res);
  return res;
}

// Scenario "Managed box without the setting": the action guard stays off.
managedBox();
assert.equal(loadActionGuardPolicy(root).enabled, false);
assert.equal(isActionGuardEnabled(root), false);
assert.deepEqual(await gateNylasSendRequest({ headers: {} }, toOther, root), { allowed: true });
assert.equal(readSafetySettings(root).status.gateEnabled, false, "the Safety app shows Off");

// Scenario "Managed box without an owner channel": the action guard is on from provisioning, and
// the email to an outsider does not go out.
process.env.JOSHU_ACTION_GUARD_ENABLED = "1";
assert.equal(isActionGuardEnabled(root), true);
const managedRefused = await gateNylasSendRequest({ headers: {} }, toOther, root);
assert.equal(managedRefused.allowed, false);
assert.ok("unavailable" in managedRefused, "a managed box without an owner channel refuses, not skips");
assert.equal(managedRefused.unavailable.code, "owner_channel_sms_not_configured");
assert.match(managedRefused.unavailable.message, /Telephone app/);
assert.match(managedRefused.unavailable.message, /Safety app/);
assert.deepEqual(await gateNylasSendRequest({ headers: {} }, toOwner, root), { allowed: true });
const managedSafety = readSafetySettings(root);
assert.equal(managedSafety.status.gateEnabled, true);
assert.equal(managedSafety.status.approvalChannel, "none");
delete process.env.JOSHU_ACTION_GUARD_ENABLED;

// Scenario "New self-hosted box": the action guard is on by default.
selfHostedBox();
assert.equal(loadActionGuardPolicy(root).enabled, true);
assert.equal(isActionGuardEnabled(root), true);

// A self-hosted box without JOSHU_STANDALONE but without an instance agent token is self-hosted too.
delete process.env.JOSHU_STANDALONE;
assert.equal(loadActionGuardPolicy(root).enabled, true);
process.env.JOSHU_STANDALONE = "1";

// Scenario "Email to an outsider without Twilio": the email does not go out, and the reason
// tells the companion what the owner can do.
const refused = await gateNylasSendRequest({ headers: {} }, toOther, root);
assert.equal(refused.allowed, false);
assert.ok("unavailable" in refused, "no owner channel returns unavailable, not a skip");
assert.equal(refused.unavailable.code, "owner_channel_sms_not_configured");
assert.match(refused.unavailable.message, /did not run/);
assert.match(refused.unavailable.message, /Telephone app/);
assert.match(refused.unavailable.message, /Safety app/);
const res = fakeResponse();
assert.equal(respondNylasSendGate(res, refused), false);
assert.equal(res.statusCode, 503);
assert.equal(res.body.error, "owner_channel_sms_not_configured");
assert.equal(res.body.hint, refused.unavailable.message, "the send route returns the reason as hint");

// Scenario "Email only to the owner without Twilio": the owner-only bypass still works.
assert.deepEqual(await gateNylasSendRequest({ headers: {} }, toOwner, root), { allowed: true });

// Scenario "Self-hosted box without Twilio" in the Safety app.
let safety = readSafetySettings(root);
assert.equal(safety.status.gateEnabled, true);
assert.equal(safety.status.approvalChannel, "none");
assert.equal(safety.actionGuard.enabledSource, "default");

// Scenario "Owner turned approvals off in the Safety app": the policy file wins over the default.
writePolicy({ enabled: false });
assert.equal(loadActionGuardPolicy(root).enabled, false);
assert.deepEqual(await gateNylasSendRequest({ headers: {} }, toOther, root), { allowed: true });
// The environment wins over the policy file.
process.env.JOSHU_ACTION_GUARD_ENABLED = "true";
assert.equal(loadActionGuardPolicy(root).enabled, true);
process.env.JOSHU_ACTION_GUARD_ENABLED = "false";
fs.rmSync(policyFile);
assert.equal(loadActionGuardPolicy(root).enabled, false);
delete process.env.JOSHU_ACTION_GUARD_ENABLED;

// Scenario "Box with Twilio and an owner mobile", on a self-hosted box and on a managed box: the
// owner gets the SMS question. Nobody answers, so the question times out and the email does not go out.
Object.assign(process.env, TWILIO_ENV, { JOSHU_ACTION_GUARD_TIMEOUT_MS: "300" });
const questions = [];
let undelivered = false;
setSmsTransportForTests({
  send: async (to, body) => (questions.push({ to, body }), ["SM1"]),
  status: async (sid) =>
    undelivered ? { sid, status: "undelivered", errorCode: 30034 } : { sid, status: "delivered" },
  sleep: async () => {},
});
try {
  for (const kind of [selfHostedBox, managedBox]) {
    kind();
    process.env.JOSHU_ACTION_GUARD_ENABLED = "1";
    const before = questions.length;
    const asked = await gateNylasSendRequest({ headers: {} }, toOther, root);
    assert.equal(asked.allowed, false);
    assert.ok("stub" in asked, "a timeout returns a stub");
    assert.equal(questions.length - before, 1, "the owner gets one Yes or No question");
    safety = readSafetySettings(root);
    assert.equal(safety.status.gateEnabled, true);
    assert.equal(safety.status.approvalChannel, "sms");
  }
  // An undelivered approval text refuses the write with the same hint to the companion.
  undelivered = true;
  const failed = await gateNylasSendRequest({ headers: {} }, toOther, root);
  assert.ok("unavailable" in failed);
  assert.equal(failed.unavailable.code, "owner_channel_sms_delivery_failed");
  assert.match(failed.unavailable.message, /twilio undelivered 30034/);
  assert.match(failed.unavailable.message, /Safety app/);
  delete process.env.JOSHU_ACTION_GUARD_ENABLED;
  selfHostedBox();
} finally {
  setSmsTransportForTests();
  for (const key of [...Object.keys(TWILIO_ENV), "JOSHU_ACTION_GUARD_TIMEOUT_MS"]) delete process.env[key];
}

// The Composio MCP guard is required for health only with a Composio key.
assert.equal(isComposioMcpGuardRequired(), false);
process.env.COMPOSIO_API_KEY = "test-key";
assert.equal(isComposioMcpGuardRequired(), true);
delete process.env.COMPOSIO_API_KEY;

fs.rmSync(tmp, { recursive: true, force: true });
console.log("self-host-owner-approvals: ok");
