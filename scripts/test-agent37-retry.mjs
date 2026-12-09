#!/usr/bin/env node
/**
 * Unit tests: Agent37 API calls run again after a short failure (scripts/lib/agent37-box.mjs, withRetry).
 *
 * Usage: npm run test:agent37-retry
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { withRetry } from "./lib/agent37-box.mjs";

const quiet = { delaysMs: [1, 1, 1], log: () => {}, wait: async () => {} };

function timeout() {
  return Object.assign(new TypeError("fetch failed"), { cause: { code: "UND_ERR_HEADERS_TIMEOUT" } });
}

test("a timeout, then success: the call runs again and returns the answer", async () => {
  let calls = 0;
  const res = await withRetry("PATCH /v1/templates/joshu-box", async () => {
    calls++;
    if (calls === 1) throw timeout();
    return { status: 200, ok: true, json: { revision: 18 } };
  }, quiet);
  assert.equal(calls, 2);
  assert.equal(res.json.revision, 18);
});

test("502 and 503 are retried; a 404 or 400 is returned at once", async () => {
  const answers = [502, 503, 200];
  let calls = 0;
  const res = await withRetry("GET x", async () => ({ status: answers[calls++], ok: answers[calls - 1] === 200, json: {} }), quiet);
  assert.equal(res.status, 200);
  assert.equal(calls, 3);
  for (const status of [404, 400]) {
    let n = 0;
    const r = await withRetry("GET y", async () => (n++, { status, ok: false, json: {} }), quiet);
    assert.equal(r.status, status);
    assert.equal(n, 1);
  }
});

test("after the last try, the error comes through, and each retry is logged", async () => {
  const lines = [];
  let calls = 0;
  await assert.rejects(
    withRetry("GET z", async () => { calls++; throw timeout(); }, { ...quiet, log: (line) => lines.push(line) }),
    /fetch failed/,
  );
  assert.equal(calls, 4);
  assert.equal(lines.length, 3);
  assert.match(lines[0], /UND_ERR_HEADERS_TIMEOUT; try 2 of 4/);
});
