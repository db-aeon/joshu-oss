#!/usr/bin/env npx tsx
/**
 * Channel choice (openspec change owner-channel-choice): the Welcome save writes
 * the channel choice with the owner mobile, and without an owner mobile it
 * leaves the channel choice as it was. The other parts have their tests in
 * test-owner-reminders (owner text channel), test-owner-outbox (owner outbox),
 * test-telephone-auth (routes), and test-hermes-context-file (companion).
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const temp = await mkdtemp(path.join(tmpdir(), "joshu-owner-channel-"));
Object.assign(process.env, { AROZ_DATA: path.join(temp, "aroz"), JOSHU_AROZ_USER: "owner" });
delete process.env.TWILIO_OWNER_CALLER;
await mkdir(path.join(temp, "aroz", "files", "users", "owner"), { recursive: true });

const { saveTelephoneFromDraft } = await import("../src/onboarding/workspaceWriter.ts");
const { readTelephoneSettingsFile } = await import("../src/telephoneSettings/store.ts");
const { resolveOwnerChannelChoice } = await import("../src/telephoneSettings/resolve.ts");

try {
  const draft = (extra) => ({ ownerName: "O", assistantName: "A", ...extra });

  // No owner mobile: Welcome asked nothing, nothing is saved, the choice stays sms.
  saveTelephoneFromDraft(draft({ ownerChannelChoice: "email" }), process.cwd());
  assert.deepEqual(readTelephoneSettingsFile(), {});
  assert.equal(resolveOwnerChannelChoice(), "sms");

  // Owner mobile and "Email": both saved.
  saveTelephoneFromDraft(
    draft({ communicationContacts: { sms: "(310) 555-0100" }, ownerChannelChoice: "email" }),
    process.cwd(),
  );
  assert.deepEqual(readTelephoneSettingsFile(), { ownerCaller: "+13105550100", ownerChannelChoice: "email" });
  assert.equal(resolveOwnerChannelChoice(), "email");

  // An old draft without the field keeps the saved choice.
  saveTelephoneFromDraft(draft({ communicationContacts: { sms: "+13105550100" } }), process.cwd());
  assert.equal(resolveOwnerChannelChoice(), "email");

  // Back to SMS.
  saveTelephoneFromDraft(
    draft({ communicationContacts: { sms: "+13105550100" }, ownerChannelChoice: "sms" }),
    process.cwd(),
  );
  assert.equal(resolveOwnerChannelChoice(), "sms");

  console.log("owner channel choice: ok");
} finally {
  await rm(temp, { recursive: true, force: true });
}
