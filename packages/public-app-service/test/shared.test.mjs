import assert from "node:assert/strict";
import { test } from "node:test";

import {
  RateLimiter,
  appNameProblem,
  appShouldRun,
  hashPasscode,
  hashToken,
  newAppPasscode,
  newToken,
  normalizePasscode,
  normalizeRegistry,
  passcodeMatches,
} from "../dist/shared/index.js";
import { passcodeMatchesAsync } from "../dist/shared/secrets.js";

test("rate limiter allows the limit and then refuses until the window ends", () => {
  let now = 1_000;
  const limiter = new RateLimiter(() => now);
  const rule = { limit: 3, windowMs: 60_000 };
  for (let i = 0; i < 3; i += 1) assert.equal(limiter.check("a", rule).allowed, true);
  const refused = limiter.check("a", rule);
  assert.equal(refused.allowed, false);
  assert.ok(refused.retryAfterSec >= 1 && refused.retryAfterSec <= 60);
  assert.equal(limiter.check("b", rule).allowed, true, "another key has its own count");
  now += 60_001;
  assert.equal(limiter.check("a", rule).allowed, true);
});

test("public app names", () => {
  for (const good of ["pallets", "pallet-calculator", "abc", "a1b2"]) assert.equal(appNameProblem(good), null, good);
  for (const bad of ["ab", "Pallets", "1abc", "a--b", "abc-", "a_b", "a".repeat(31), "", "../etc"]) assert.ok(appNameProblem(bad), bad);
});

test("an app passcode has two words and a number, and the hash matches only that passcode", () => {
  const passcode = newAppPasscode();
  assert.match(passcode, /^[a-z]+-[a-z]+-\d{3}$/);
  const stored = hashPasscode(passcode);
  assert.ok(!JSON.stringify(stored).includes(passcode));
  assert.equal(passcodeMatches(passcode, stored), true);
  assert.equal(passcodeMatches(`  ${passcode.toUpperCase().replaceAll("-", " ")} `, stored), true, "case and spaces do not count");
  assert.equal(passcodeMatches("cedar-harbor-000x", stored), false);
  assert.equal(passcodeMatches("", stored), false);
  assert.equal(normalizePasscode(" Cedar  Harbor_417 "), "cedar-harbor-417");
});

test("the passcode check off the main thread gives the same answer", async () => {
  const stored = hashPasscode("cedar-harbor-417");
  assert.equal(await passcodeMatchesAsync("Cedar Harbor 417", stored), true);
  assert.equal(await passcodeMatchesAsync("cedar-harbor-418", stored), false);
  assert.equal(await passcodeMatchesAsync("", stored), false);
});

test("tokens are long and random, and the registry form holds only the hash", () => {
  const a = newToken();
  assert.ok(a.length >= 32);
  assert.notEqual(a, newToken());
  assert.match(hashToken(a), /^[0-9a-f]{64}$/);
});

test("the registry reader drops broken entries and keeps user numbers unique", () => {
  const registry = normalizeRegistry({
    nextUid: 20001,
    apps: [
      { name: "pallets", uid: 20003, hostname: "Maya-Pallets.example.com", state: "online", access: "anyone", previewLinks: [], restartNonce: 2, createdAt: "2026-12-20T00:00:00Z" },
      { name: "BAD NAME", uid: 20004, hostname: "x", state: "online" },
      { name: "lowuid", uid: 0, hostname: "x", state: "online" },
      { name: "nostate", uid: 20005, hostname: "x", state: "open" },
    ],
    openDeletes: ["gone", 7, "BAD"],
  });
  assert.deepEqual(registry.apps.map((a) => a.name), ["pallets"]);
  assert.equal(registry.apps[0].hostname, "maya-pallets.example.com");
  assert.equal(registry.nextUid, 20004, "a user number is never used again");
  assert.deepEqual(registry.openDeletes, ["gone"]);
  assert.deepEqual(normalizeRegistry(null), { version: 1, nextUid: 20000, apps: [], openDeletes: [] });
});

test("a public app runs when it is online, or in preview with a live preview link", () => {
  const now = Date.parse("2026-12-20T12:00:00Z");
  const base = { name: "pallets", uid: 20000, hostname: "h", previewLinks: [], restartNonce: 0, createdAt: "" };
  assert.equal(appShouldRun({ ...base, state: "online" }, now), true);
  assert.equal(appShouldRun({ ...base, state: "offline" }, now), false);
  assert.equal(appShouldRun({ ...base, state: "preview" }, now), false);
  assert.equal(appShouldRun({ ...base, state: "preview", previewLinks: [{ tokenHash: "x", expiresAt: "2026-12-20T13:00:00Z" }] }, now), true);
  assert.equal(appShouldRun({ ...base, state: "preview", previewLinks: [{ tokenHash: "x", expiresAt: "2026-12-20T11:00:00Z" }] }, now), false);
  assert.equal(appShouldRun({ ...base, state: "offline", previewLinks: [{ tokenHash: "x", expiresAt: "2026-12-20T13:00:00Z" }] }, now), false);
});
