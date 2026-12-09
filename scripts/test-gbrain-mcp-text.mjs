#!/usr/bin/env node
/**
 * The text of a gbrain MCP tool result, as Joshu parsers read it: only the body in
 * content[0]; gbrain notices and other later blocks (gbrain 0.60+) are dropped so
 * a JSON body stays parseable.
 */
import assert from "node:assert/strict";
import { extractMcpToolText } from "./lib/gbrain-mcp-rest.mjs";
import { extractMcpToolText as inspectExtract } from "./lib/gbrain-mcp-inspect.mjs";

// The shape gbrain 0.60.753 returned for list_pages {type: "journal"} on an empty brain.
const withNotice = {
  _meta: { gbrain_notices: [{ code: "empty_retrieval", kind: "info", why: "No page you can read has type \"journal\"." }] },
  content: [
    { type: "text", text: "[]" },
    { type: "text", text: "[gbrain notice empty_retrieval kind=info]\nwhy: No page you can read has type \"journal\"." },
  ],
};
assert.equal(extractMcpToolText(withNotice), "[]");
assert.deepEqual(JSON.parse(extractMcpToolText(withNotice)), []);

// The first-run ask is dropped too.
const firstRun = {
  content: [
    { type: "text", text: "{\"version\":\"0.60.753.0\"}" },
    { type: "text", text: "[gbrain notice first_run_decisions kind=ask]\nwhy: Relay them once." },
  ],
};
assert.equal(JSON.parse(extractMcpToolText(firstRun)).version, "0.60.753.0");

// Evidence blocks and tails after the body are dropped too; the body itself is kept as is.
assert.equal(extractMcpToolText({ content: [{ type: "text", text: "a" }, { type: "text", text: "evidence" }] }), "a");
assert.equal(
  extractMcpToolText({ content: [{ type: "text", text: "see [gbrain notice x]" }] }),
  "see [gbrain notice x]",
);
// A pre-0.60 pretty-printed body still parses.
assert.deepEqual(JSON.parse(extractMcpToolText({ content: [{ type: "text", text: "[\n  {\"slug\": \"a\"}\n]\n" }] })), [{ slug: "a" }]);
assert.equal(extractMcpToolText({ content: [] }), "");
// Non-text blocks and odd results keep the old behavior.
assert.equal(extractMcpToolText({ content: [{ type: "image", data: "x" }] }), "{\"type\":\"image\",\"data\":\"x\"}");
assert.equal(extractMcpToolText(null), "");
assert.equal(extractMcpToolText({ ok: true }), "{\"ok\":true}");

// The inspect lane uses the same function.
assert.equal(inspectExtract, extractMcpToolText);

console.log("test-gbrain-mcp-text: ok");
