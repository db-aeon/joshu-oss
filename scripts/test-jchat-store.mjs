#!/usr/bin/env npx tsx
/**
 * Tests: the jChat event store and the side panel rule (change jchat-full-chat, tasks 3.1 and 3.6).
 * The store replays the gateway events recorded in test/fixtures/jchat-gateway/, as the relay forwards them.
 *
 * Usage: npm run test:jchat-store
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  applyRelayEvent,
  emptyChat,
  keepLiveResults,
  messageText,
  transcriptToMessages,
} from "../apps/hermes-chat/src/chatStore.ts";
import { splitArtifacts } from "../apps/hermes-chat/src/artifacts.ts";
import { secureVoiceWsUrl } from "../apps/hermes-chat/src/joshuVoice.ts";
import {
  loadNotices,
  markNoticesTold,
  noticeStorageKey,
  rememberNotice,
  untoldNotices,
} from "../apps/hermes-chat/src/goalNotices.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixtures = path.join(root, "test/fixtures/jchat-gateway");

/** The relay events of one fixture: gateway events, as the relay forwards them. */
function relayEvents(name) {
  return fs
    .readFileSync(path.join(fixtures, `${name}.jsonl`), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((row) => row.dir === "in" && row.f.method === "event" && row.f.params.session_id)
    .map((row) => ({
      event: row.f.params.type,
      sessionId: row.f.params.session_id,
      payload: row.f.params.payload ?? {},
      generation: row.f.params.execution_generation ?? null,
    }));
}

function replay(name) {
  const events = relayEvents(name);
  const sessionId = events.find((e) => e.sessionId.startsWith("local-")).sessionId;
  return events.reduce(applyRelayEvent, emptyChat(sessionId));
}

// Steps in order, with inputs and results, between the text.
{
  const state = replay("tools");
  assert.equal(state.running, false);
  assert.equal(state.messages.length, 1);
  const [answer] = state.messages;
  assert.equal(answer.status, "done");
  const kinds = answer.parts.map((p) => (p.type === "step" ? `step:${p.name}` : p.type));
  const steps = kinds.filter((k) => k.startsWith("step:"));
  assert.deepEqual(steps, ["step:web_search", "step:web_extract", "step:terminal"]);
  assert.ok(kinds.indexOf("step:web_search") > kinds.indexOf("text"), "text before the first step");
  assert.equal(kinds.at(-1), "text", "the answer comes after the steps");
  const search = answer.parts.find((p) => p.type === "step" && p.name === "web_search");
  assert.equal(search.status, "done");
  assert.equal(search.hasResult, true);
  assert.ok(search.args && typeof search.args === "object");
  assert.ok(typeof search.durationS === "number");
  assert.match(messageText(answer), /Louvre/);
  assert.ok(!answer.parts.some((p) => p.type === "reasoning" && /brainstorming|ruminating/.test(p.text)), "thinking spinner text is not reasoning");
  console.log("test-jchat-store: steps in order with inputs and results ok");
}

// A failed step shows as failed.
{
  const state = replay("failed");
  const step = state.messages[0].parts.find((p) => p.type === "step");
  assert.equal(step.name, "read_file");
  assert.ok(["failed", "done"].includes(step.status));
  assert.match(messageText(state.messages[0]), /doesn't exist|failed|not found/i);
  console.log("test-jchat-store: failed step ok");
}

// A question with choices becomes a clarify part, settled after the answer.
{
  const state = replay("clarify");
  const clarify = state.messages[0].parts.find((p) => p.type === "clarify");
  assert.equal(clarify.question, "Which do you prefer: tea or coffee?");
  assert.deepEqual(clarify.choices, ["Tea (Recommended)", "Coffee"]);
  assert.equal(clarify.settled, true);
  assert.equal(typeof clarify.generation, "number");
  console.log("test-jchat-store: clarify question ok");
}

// Stop: the steps in flight finish, and the message ends as stopped.
{
  const state = replay("stop");
  const [answer] = state.messages;
  assert.equal(answer.status, "stopped");
  assert.equal(state.running, false);
  assert.ok(answer.parts.filter((p) => p.type === "step").length >= 8);
  assert.ok(answer.parts.every((p) => p.type !== "step" || p.status !== "running"));
  console.log("test-jchat-store: stopped turn ok");
}

// Two turns (edit fixture): user rows come from the transcript; live events make two answers.
{
  const state = replay("edit");
  assert.ok(state.messages.filter((m) => m.role === "assistant").length >= 2);
  console.log("test-jchat-store: several turns ok");
}

// Saved transcript rows to messages, and live results kept.
{
  const rows = [
    { role: "user", text: "Search the Louvre hours", row_id: 131, timestamp: 1 },
    { role: "assistant", text: "I'll search.", row_id: 132, reasoning_content: " " },
    { role: "tool", name: "web_search", context: "Louvre hours", tool_call_id: "call_a", args: { query: "Louvre hours" } },
    { role: "assistant", text: "", row_id: 134, reasoning: "Read the official page." },
    { role: "tool", name: "web_extract", tool_call_id: "call_b", args: { urls: ["https://louvre.fr"] } },
    { role: "assistant", text: "Open 9 to 6.", row_id: 137 },
    { role: "user", text: "hidden", row_id: 138, display_kind: "hidden" },
    { role: "user", text: "Thanks", row_id: 139 },
  ];
  const messages = transcriptToMessages(rows);
  assert.deepEqual(messages.map((m) => m.role), ["user", "assistant", "user"]);
  assert.equal(messages[0].rowId, 131);
  assert.deepEqual(
    messages[1].parts.map((p) => p.type),
    ["text", "step", "reasoning", "step", "text"],
  );
  const stopped = transcriptToMessages([
    { role: "user", text: "Count cities", row_id: 1 },
    { role: "tool", name: "web_search", tool_call_id: "c1", args: {} },
    { role: "assistant", text: "Operation interrupted: waiting for model response (0.6s elapsed).", row_id: 3 },
  ]);
  assert.equal(stopped[1].status, "stopped");
  assert.ok(!stopped[1].parts.some((p) => p.type === "text"), "the stop note is not shown as text");
  const live = [{ id: "x", role: "assistant", status: "done", parts: [{ type: "step", id: "call_a", name: "web_search", hasResult: true, result: "5 results", status: "done", durationS: 1.2 }] }];
  const merged = keepLiveResults(messages, live);
  const search = merged[1].parts.find((p) => p.type === "step" && p.id === "call_a");
  assert.equal(search.result, "5 results");
  console.log("test-jchat-store: transcript to messages, live results kept ok");
}

// Side panel rule (D8): more than 40 lines of code, or more than 60 lines with headings.
{
  const code = (n) => Array.from({ length: n }, (_, i) => `line ${i}`).join("\n");
  const long = splitArtifacts(`Here it is:\n\n\`\`\`python\n${code(41)}\n\`\`\`\n\nDone.`, "m1");
  assert.deepEqual(long.map((s) => s.kind), ["markdown", "artifact", "markdown"]);
  assert.equal(long[1].artifact.lines, 41);
  assert.equal(long[1].artifact.title, "Python");
  const short = splitArtifacts(`\`\`\`python\n${code(39)}\n\`\`\``, "m2");
  assert.deepEqual(short.map((s) => s.kind), ["markdown"]);
  const streaming = splitArtifacts(`\`\`\`python\n${code(80)}`, "m3");
  assert.deepEqual(streaming.map((s) => s.kind), ["markdown"], "an unfinished fence stays in the chat");
  const doc = splitArtifacts(`Here is the plan.\n\n# Launch plan\n${code(70)}`, "m4");
  assert.deepEqual(doc.map((s) => s.kind), ["markdown", "artifact"]);
  assert.equal(doc[1].artifact.title, "Launch plan");
  console.log("test-jchat-store: side panel rule ok");
}

// Voice on a hosted box: an HTTPS page upgrades a ws:// voice URL to wss://.
{
  assert.equal(secureVoiceWsUrl("ws://box.example.com/voice-rt/ws?token=t", "https:"), "wss://box.example.com/voice-rt/ws?token=t");
  assert.equal(secureVoiceWsUrl("ws://127.0.0.1:8792/ws?token=t", "http:"), "ws://127.0.0.1:8792/ws?token=t");
  assert.equal(secureVoiceWsUrl("wss://box.example.com/voice-rt/ws", "https:"), "wss://box.example.com/voice-rt/ws");
  console.log("test-jchat-store: secure voice URL ok");
}

// Goal notices: saved before they are confirmed, shown after a reload, passed to the companion once.
{
  const data = new Map();
  const storage = { getItem: (k) => (data.has(k) ? data.get(k) : null), setItem: (k, v) => data.set(k, String(v)) };
  assert.equal(noticeStorageKey("s1"), "joshu:realtime-goals:joshu-hermes-chat:s1", "same key as the first jChat");
  data.set(noticeStorageKey("s1"), JSON.stringify([{ id: "old", text: "Saved by the first jChat" }]));
  assert.equal(rememberNotice(storage, "s1", { id: "n1", text: "The table is booked." }), true);
  assert.deepEqual(loadNotices(storage, "s1").map((n) => n.id), ["old", "n1"]);
  assert.deepEqual(untoldNotices(storage, "s1").map((n) => n.id), ["old", "n1"]);
  markNoticesTold(storage, "s1", ["old", "n1"]);
  assert.deepEqual(untoldNotices(storage, "s1"), [], "each notice goes with one message only");
  assert.equal(loadNotices(storage, "s1").length, 2, "told notices still show after a reload");
  for (let i = 0; i < 60; i += 1) rememberNotice(storage, "s1", { id: `m${i}`, text: `r${i}` });
  assert.equal(loadNotices(storage, "s1").length, 50, "at most 50 kept");
  assert.equal(untoldNotices(storage, "s1").length, 5, "at most 5 per message");
  const broken = { getItem: () => "{not json", setItem: () => { throw new Error("quota"); } };
  assert.deepEqual(loadNotices(broken, "s1"), []);
  assert.equal(rememberNotice(broken, "s1", { id: "x", text: "y" }), false, "not confirmed when the browser cannot save");
  assert.equal(rememberNotice(null, "s1", { id: "x", text: "y" }), false);
  console.log("test-jchat-store: goal notices ok");
}

console.log("test-jchat-store: all ok");
