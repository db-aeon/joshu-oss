#!/usr/bin/env npx tsx
/**
 * Tests: GET /api/hindsight/recall of the Joshu API asks Hindsight with
 * POST /v1/default/banks/{bank}/memories/recall and returns at most `limit` results
 * (change hermes-v0234-upgrade, task 2.5).
 *
 * Usage: npm run test:hindsight-recall-route
 */
import assert from "node:assert/strict";
import { registerHindsightRecallRoute } from "../src/hindsightRecallApi.ts";

const calls = [];
let handler;
const router = { get: (_path, fn) => (handler = fn) };
registerHindsightRecallRoute(router, {
  hindsightApiUrl: "http://127.0.0.1:8888",
  hindsightApiKey: "",
  bankId: "joshu",
  proxyHindsightJson: async (pathname, query, jsonBody) => {
    calls.push({ pathname, query, jsonBody });
    return { status: 200, body: { results: [{ text: "a" }, { text: "b" }, { text: "c" }] } };
  },
});

function call(query) {
  return new Promise((resolve) => {
    const res = {
      statusCode: 0,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(body) {
        resolve({ status: this.statusCode, body });
        return this;
      },
    };
    handler({ query }, res);
  });
}

let out = await call({ q: "dentist", limit: "2" });
assert.equal(out.status, 200);
assert.deepEqual(out.body.results, [{ text: "a" }, { text: "b" }]);
assert.equal(calls[0].pathname, "v1/default/banks/joshu/memories/recall");
assert.deepEqual(calls[0].jsonBody, { query: "dentist", budget: "mid", max_tokens: 2048 });

out = await call({});
assert.equal(out.status, 400, "q is required");

console.log("test-hindsight-recall-route: ok");
