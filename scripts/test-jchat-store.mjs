#!/usr/bin/env npx tsx
/**
 * Tests: the jChat event store and the side panel rule (change jchat-full-chat, tasks 3.1 and 3.6), and the files of
 * saved owner rows (change jchat-history-attachments, task 2.1).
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
  calledStep,
  emptyChat,
  keepLiveResults,
  stepsDone,
  messageText,
  transcriptToMessages,
} from "../packages/jchat/src/chatStore.ts";
import { splitArtifacts } from "../packages/jchat/src/artifacts.ts";
import { secureVoiceWsUrl } from "../apps/hermes-chat/src/joshuVoice.ts";
import {
  dropSettledQuestions,
  loadNotices,
  markNoticesTold,
  noticeMessage,
  noticeStorageKey,
  placeNotices,
  timeOldNotices,
  rememberNotice,
  untoldNotices,
} from "../packages/jchat/src/goalNotices.ts";
import { stepRunLine, stepsSummary } from "../packages/jchat/src/stepWords.ts";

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

  // A question stays only while the box says that it waits on the owner (change jchat-settled-questions).
  rememberNotice(storage, "s2", { id: "q1", text: "Are all three times still good?", question: true });
  rememberNotice(storage, "s2", { id: "r1", text: "The table is booked." });
  dropSettledQuestions(storage, "s2", ["q1"]);
  assert.deepEqual(loadNotices(storage, "s2").map((n) => n.id), ["q1", "r1"], "an open question stays after a reload");
  dropSettledQuestions(storage, "s2", []);
  assert.deepEqual(untoldNotices(storage, "s2").map((n) => n.id), ["r1"], "a settled question is gone, also for the companion; a result stays");
  // A notice stays where it arrived: a message that the owner sends later comes under it.
  const said = (id, role, createdAt) => ({ id, role, createdAt, parts: [], status: "done" });
  const ids = (messages) => messages.map((m) => m.id);
  rememberNotice(storage, "s3", { id: "done", text: "The report is done.", at: 20 });
  const [done] = loadNotices(storage, "s3").map(noticeMessage);
  const first = [said("ask", "user", 10), said("answer", "assistant", 11)];
  assert.deepEqual(ids(placeNotices(first, [done])), ["ask", "answer", "done"]);
  const later = [...first, said("the images do not show", "user", 30), said("working", "assistant")];
  assert.deepEqual(ids(placeNotices(later, [done])), ["ask", "answer", "done", "the images do not show", "working"]);
  assert.deepEqual(ids(placeNotices(later, [done, noticeMessage({ id: "second", text: "x", at: 21 }), noticeMessage({ id: "last", text: "x", at: 40 })])), [
    "ask", "answer", "done", "second", "the images do not show", "working", "last",
  ]);
  assert.deepEqual(ids(placeNotices(later, [noticeMessage({ id: "old", text: "saved without a time" })])).at(-1), "old");
  rememberNotice(storage, "s3", { id: "done", text: "The report is done.", at: 35 });
  assert.equal(loadNotices(storage, "s3")[0].at, 20, "a notice that comes again keeps its place");
  data.set(noticeStorageKey("s4"), JSON.stringify([{ id: "before", text: "Saved by an older jChat", told: true }]));
  assert.equal(timeOldNotices(storage, "s4", 25)[0].at, 25);
  assert.deepEqual(timeOldNotices(storage, "s4", 99), [{ id: "before", text: "Saved by an older jChat", told: true, at: 25 }], "the time stays");
  console.log("test-jchat-store: goal notices ok");
}

// A tool that ran through tool_call shows as that tool.
{
  const step = { type: "step", id: "t1", name: "tool_call", context: "Office Read", hasResult: false, status: "running", args: { calls: [{ name: "office_read", arguments: { panel: "p1" } }] } };
  assert.deepEqual(calledStep(step), { ...step, name: "office_read", args: { panel: "p1" }, context: undefined });
  for (const same of [{ ...step, args: undefined }, { ...step, args: { calls: [{ name: "a" }, { name: "b" }] } }, { ...step, name: "terminal" }]) assert.equal(calledStep(same), same);
}

// A run of steps is one line: what the companion does now, and what it did when the run ended.
{
  const step = (name, status = "done", context) => ({ type: "step", id: `${name}-${Math.random()}`, name, context, hasResult: false, status });
  const many = (name, count) => Array.from({ length: count }, () => step(name));
  assert.equal(stepsSummary([step("search_files"), ...many("terminal", 7), step("skill_view")]), "Searched files, ran 7 commands, read a skill");
  assert.equal(stepsSummary([...many("web_search", 2), ...many("web_extract", 3), step("todo"), step("memory"), ...many("patch", 2)]), "Searched the web 2 times, read 3 pages, updated the plan, 3 more steps");
  assert.equal(stepsSummary([{ ...step("tool_call"), args: { calls: [{ name: "mcp_calendar_list", arguments: {} }] } }]), "Used calendar list");
  const thought = { type: "reasoning", text: "Hm." };
  assert.deepEqual(stepRunLine([thought, step("terminal", "done", "ls")], false), { words: "Ran a command", context: "ls", note: undefined });
  assert.deepEqual(stepRunLine([step("search_files", "failed"), step("terminal")], false), { words: "Searched files, ran a command", context: undefined, note: "1 failed" });
  assert.deepEqual(stepRunLine([step("search_files"), step("terminal", "running", "ls -la")], true), { words: "Running a command", context: "ls -la", note: "2 steps" });
  // Between two steps, the line keeps the last thing that the companion did.
  assert.equal(stepRunLine([step("search_files"), step("terminal", "done", "ls")], true).words, "Running a command");
  assert.equal(stepRunLine([step("terminal"), thought], true).words, "Thinking…");
  assert.equal(stepRunLine([thought, thought], false).words, "Reasoning");
  console.log("test-jchat-store: a run of steps in one line ok");
}

// change jchat-history-attachments 2.1: the files of a saved owner row become chips.
{
  const url = (id) => `/joshu/api/jchat/uploads/${id}/file`;
  const messages = transcriptToMessages(
    [
      {
        role: "user",
        row_id: 5,
        text: "please replace what was made with this",
        attachments: [
          { id: "u-zip", name: "site.zip", mime: "application/zip", size: 7, available: true },
          { id: "u-png", name: "photo.png", mime: "image/png", size: 9, available: true },
          { id: "u-gone", name: "old.pdf", mime: "application/pdf", size: 3, available: false },
        ],
      },
      { role: "assistant", row_id: 6, text: "Done." },
      { role: "user", row_id: 7, text: "no files" },
    ],
    url,
  );
  const [zip, png, gone] = messages[0].attachments;
  assert.deepEqual(zip, { id: "u-zip", name: "site.zip", mime: "application/zip", available: true, url: url("u-zip"), previewUrl: undefined });
  assert.equal(png.previewUrl, url("u-png"), "an image shows a preview from the box");
  assert.equal(gone.available, false);
  assert.equal(gone.url, undefined, "a file that is gone has no link");
  assert.equal(messages[2].attachments, undefined);
  assert.equal(messageText(messages[0]), "please replace what was made with this");
  console.log("test-jchat-store: files of a saved owner row ok");
}

// The done check shows only when the window heard each step end and none failed (change jchat-motion).
{
  const stepsOf = (messages) => messages.flatMap((m) => m.parts).filter((p) => p.type === "step");
  const tools = replay("tools").messages;
  assert.equal(stepsDone(stepsOf(tools)), true, "three steps that ended");
  assert.equal(stepsDone(stepsOf(replay("failed").messages)), false, "a failed step");
  assert.equal(stepsDone(stepsOf(replay("stop").messages)), false, "the owner stopped the answer while steps ran");
  assert.equal(stepsDone([]), false, "reasoning alone");
  // A step with no end event: the end of the turn marks it done, but nobody heard how it ended.
  const cut = [
    { event: "tool.start", sessionId: "s", payload: { tool_id: "a", name: "terminal" } },
    { event: "message.complete", sessionId: "s", payload: { status: "interrupted" } },
  ].reduce(applyRelayEvent, emptyChat("s"));
  assert.equal(cut.messages[0].parts[0].status, "done");
  assert.equal(stepsDone(stepsOf(cut.messages)), false, "a step that was cut off");
  // The window loads the saved messages after each turn. A saved step says "done", also when it failed.
  for (const content of [undefined, "saved result"]) {
    const savedOf = (messages) => transcriptToMessages([{ role: "user", text: "Go", row_id: 1 }, ...stepsOf(messages).map((s) => ({ role: "tool", name: s.name, tool_call_id: s.id, content }))]);
    assert.equal(stepsDone(stepsOf(savedOf(tools))), false, "a saved chat");
    assert.equal(stepsDone(stepsOf(keepLiveResults(savedOf(tools), tools))), true, "the done check stays when the saved messages load");
    const failed = replay("failed").messages;
    const merged = stepsOf(keepLiveResults(savedOf(failed), failed));
    assert.equal(merged[0].status, "failed", "a failed step stays failed when the saved messages load");
    if (content) assert.equal(merged[0].result, content, "the saved result wins");
  }
  console.log("test-jchat-store: done check ok");
}

// Only a question that comes while the chat is open moves into its place (change jchat-motion).
{
  const ask = { event: "clarify.request", sessionId: "s", payload: { prompt_id: "p", question: "Tea?", choices: ["Yes", "No"] } };
  assert.equal(applyRelayEvent(emptyChat("s"), ask).messages[0].parts[0].arrived, true);
  assert.equal(applyRelayEvent(emptyChat("s"), { ...ask, replayed: true }).messages[0].parts[0].arrived, false, "a replayed question is not new");
  console.log("test-jchat-store: a question that arrives ok");
}

console.log("test-jchat-store: all ok");
