#!/usr/bin/env node
/**
 * Change finished-task-lessons, task 3.1: the save of Joshu to Hindsight memory sends the right
 * path, body, and key, and a failed save is an error.
 */
import assert from "node:assert/strict";
import http from "node:http";
import { saveHindsightMemories, hindsightSettings } from "../src/hindsightClient.ts";

const seen = [];
let status = 200;
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : null });
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ success: status === 200 }));
  });
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const apiUrl = `http://127.0.0.1:${server.address().port}`;

try {
  // The settings come from the environment, with the defaults of the Hindsight plugin.
  assert.deepEqual(hindsightSettings({}), { apiUrl: "http://127.0.0.1:8888", bankId: "joshu", apiKey: "" });
  assert.equal(hindsightSettings({ HINDSIGHT_API_URL: "http://h:1/" }).apiUrl, "http://h:1");

  const item = { content: "## Finished task: Compare offers (t_1)", document_id: "t_1", context: "Finished task of project tesla" };
  await saveHindsightMemories([item], { apiUrl, bankId: "joshu", apiKey: "" });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].method, "POST");
  assert.equal(seen[0].url, "/v1/default/banks/joshu/memories");
  assert.deepEqual(seen[0].body, { items: [item], async: true });
  assert.equal(seen[0].auth, undefined, "no key, no Authorization header");

  await saveHindsightMemories([item], { apiUrl, bankId: "joshu", apiKey: "k1" });
  assert.equal(seen[1].auth, "Bearer k1");

  await saveHindsightMemories([], { apiUrl, bankId: "joshu", apiKey: "" });
  assert.equal(seen.length, 2, "no items, no request");

  status = 500;
  await assert.rejects(saveHindsightMemories([item], { apiUrl, bankId: "joshu", apiKey: "" }), /status 500/);

  // Nothing answers on this port: the save fails with an error.
  await assert.rejects(saveHindsightMemories([item], { apiUrl: "http://127.0.0.1:9", bankId: "joshu", apiKey: "" }));
  console.log("test-hindsight-client: ok");
} finally {
  server.close();
}
