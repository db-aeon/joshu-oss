#!/usr/bin/env npx tsx
/**
 * Tests: the saved messages of a chat in the jChat window (change jchat-fast-open, tasks 2.1 to 2.5 and 4.3).
 * The window loads the newest page first and older pages after it, keeps the chats of the tab in memory,
 * and merges each read into what it shows. The parts that need a browser are in
 * scripts/test-jchat-history-browser.mjs.
 *
 * Usage: npm run test:jchat-history
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

// The storage of the browser must stay untouched (task 2.1): each use throws in this test.
const forbidden = (name) =>
  new Proxy(
    {},
    {
      get() {
        throw new Error(`${name} was used`);
      },
    },
  );
for (const name of ["localStorage", "sessionStorage", "indexedDB"]) Object.defineProperty(globalThis, name, { value: forbidden(name), configurable: true });

const { ChatCache } = await import("../packages/jchat/src/chatCache.ts");
const { hasGap, joinPages, mergeById, mergeNewest, prependOlder, rowsBefore } = await import("../packages/jchat/src/history.ts");
const { keepLiveResults, keepLiveTurn, reuseUnchanged, transcriptToMessages, withoutLiveTurn } = await import("../packages/jchat/src/chatStore.ts");
const { ChatLoading, OlderMessages, OlderMessagesEnd, StepError } = await import("../packages/jchat/src/historyParts.tsx");

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const rows = (from, to) =>
  Array.from({ length: to - from + 1 }, (_, i) => ({ role: (from + i) % 2 === 0 ? "user" : "assistant", row_id: from + i, timestamp: 1000 + from + i, text: `row ${from + i}` }));
const idsOf = (history) => history.rows.map((row) => row.row_id);

// 2.1: the tab keeps the last 10 opened chats, in memory only.
{
  const cache = new ChatCache();
  for (let i = 1; i <= 11; i += 1) cache.set(`chat-${i}`, { n: i });
  assert.equal(cache.size, 10);
  assert.equal(cache.get("chat-1"), undefined, "the chat that was opened first left");
  assert.deepEqual(cache.get("chat-2"), { n: 2 });
  cache.set("chat-12", { n: 12 });
  assert.deepEqual(cache.get("chat-2"), { n: 2 }, "a chat that was read again stays");
  assert.equal(cache.get("chat-3"), undefined);
  cache.delete("chat-2");
  assert.equal(cache.get("chat-2"), undefined, "a deleted chat is not kept");
  for (const file of ["chatCache.ts", "history.ts"]) {
    const source = fs.readFileSync(path.join(root, "packages/jchat/src", file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    assert.doesNotMatch(source, /localStorage|sessionStorage|indexedDB|document\.cookie/, `${file} does not use the storage of the browser`);
  }
  console.log("test-jchat-history: the tab keeps 10 chats in memory ok");
}

// 2.3: a read of the newest page merges into the loaded rows by the row id.
{
  const first = mergeNewest(null, { rows: rows(100, 159), nextCursor: "c100" });
  assert.deepEqual([first.rows.length, first.olderCursor], [60, "c100"]);

  // A new answer: two more rows. The page starts two rows later, and the loaded rows before it stay.
  const grown = mergeNewest(first, { rows: rows(102, 161), nextCursor: "c102" });
  assert.deepEqual([idsOf(grown)[0], idsOf(grown).at(-1), grown.rows.length], [100, 161, 62]);
  assert.equal(grown.olderCursor, "c100", "the cursor for older rows is still the one of the loaded rows");
  assert.equal(grown.epoch, first.epoch);
  assert.equal(grown.rows[1], first.rows[1], "a loaded row before the page is the same object");

  // Nothing new: the same rows again.
  assert.deepEqual(idsOf(mergeNewest(grown, { rows: rows(102, 161), nextCursor: "c102" })), idsOf(grown));

  // An edit removed rows 150 to 161 and wrote rows 200 and 201. The page is the truth from its first row on.
  const edited = mergeNewest(grown, { rows: [...rows(92, 149), ...rows(200, 201)], nextCursor: "c92" });
  assert.deepEqual([idsOf(edited)[0], idsOf(edited).at(-1)], [92, 201], "the first row of the page is not loaded, so the rows start again");
  assert.notEqual(edited.epoch, grown.epoch);
  const editedInside = mergeNewest(mergeNewest(null, { rows: rows(80, 161), nextCursor: "c80" }), { rows: [...rows(92, 149), ...rows(200, 201)], nextCursor: "c92" });
  assert.deepEqual(idsOf(editedInside), [...rows(80, 149), ...rows(200, 201)].map((r) => r.row_id), "the removed rows are gone, the older rows stay");

  // A short chat: the page is the whole chat.
  const whole = mergeNewest(first, { rows: rows(100, 110), nextCursor: null });
  assert.deepEqual([whole.rows.length, whole.olderCursor], [11, null]);
  console.log("test-jchat-history: the newest page merges into the loaded rows ok");
}

// 2.3: one request with more rows than a page leaves a gap, and older pages close it.
{
  const loaded = mergeNewest(null, { rows: rows(100, 159), nextCursor: "c100" });
  const newest = { rows: rows(260, 319), nextCursor: "c260" };
  assert.equal(hasGap(loaded, newest), true);
  assert.equal(hasGap(loaded, { rows: rows(150, 209), nextCursor: "c150" }), false, "the page reaches the loaded rows");
  assert.equal(hasGap(null, newest), false);
  assert.equal(hasGap(loaded, { rows: rows(260, 319), nextCursor: null }), false, "the page is the whole chat");
  const joined = joinPages({ rows: rows(200, 262), nextCursor: "c200" }, newest);
  assert.deepEqual([joined.rows.length, joined.nextCursor], [120, "c200"], "a row in both pages is there once");
  const closed = joinPages({ rows: rows(140, 199), nextCursor: "c140" }, joined);
  assert.equal(hasGap(loaded, closed), false);
  assert.deepEqual(idsOf(mergeNewest(loaded, closed)), rows(100, 319).map((r) => r.row_id));
  console.log("test-jchat-history: a gap after a long request closes ok");
}

// 2.4: an older page goes in front, and a reset starts again.
{
  const loaded = mergeNewest(null, { rows: rows(100, 159), nextCursor: "c100" });
  const older = prependOlder(loaded, { rows: rows(40, 101), nextCursor: "c40" });
  assert.deepEqual([idsOf(older)[0], idsOf(older).at(-1), older.rows.length, older.olderCursor], [40, 159, 120, "c40"]);
  assert.equal(older.epoch, loaded.epoch);
  const first = prependOlder(older, { rows: rows(1, 39), nextCursor: null });
  assert.equal(first.olderCursor, null, "the first message is loaded: no more pages");
  const reset = prependOlder(loaded, { rows: rows(300, 359), nextCursor: "c300", reset: true });
  assert.deepEqual([idsOf(reset)[0], reset.rows.length], [300, 60], "Hermes did not take the cursor: the rows start from the newest page");
  assert.notEqual(reset.epoch, loaded.epoch, "a read of an older page that is on its way is dropped");
  const cut = rowsBefore(loaded, 150);
  assert.deepEqual([idsOf(cut).at(-1), cut.olderCursor], [149, "c100"], "an edit keeps the rows before the edited message");
  assert.notEqual(cut.epoch, loaded.epoch);
  assert.equal(rowsBefore(null, 1), null);
  console.log("test-jchat-history: older pages and a reset ok");
}

// 2.3: a message that did not change is the same object, so React draws only what changed.
{
  const before = transcriptToMessages(rows(100, 109));
  const again = transcriptToMessages(rows(100, 109));
  assert.equal(reuseUnchanged(again, before), before, "nothing changed: the list from before");
  const more = reuseUnchanged(transcriptToMessages(rows(100, 111)), before);
  assert.equal(more.length, before.length + 2);
  for (let i = 0; i < before.length; i += 1) assert.equal(more[i], before[i], `message ${i} is the same object`);
  const changed = reuseUnchanged(transcriptToMessages(rows(100, 109).map((r) => (r.row_id === 105 ? { ...r, text: "new words" } : r))), before);
  assert.notEqual(changed[5], before[5]);
  assert.equal(changed[4], before[4]);

  // A request runs in this window. Its messages are not in the saved rows that the window holds: they stay
  // after the rows when older messages come in.
  const asked = { id: "user-live-1", role: "user", parts: [{ type: "text", text: "And lane 9?" }], status: "done" };
  const running = { id: "assistant-live-1", role: "assistant", parts: [{ type: "text", text: "Work" }], status: "running" };
  const older = transcriptToMessages(rows(90, 109));
  const withTurn = keepLiveTurn(older, [...before, asked, running]);
  assert.deepEqual(withTurn.slice(-2), [asked, running], "the message of the owner and the answer that is not finished");
  assert.equal(withTurn.length, older.length + 2, "and each of them once");
  assert.deepEqual(keepLiveTurn(older, [...before, asked]).at(-1), asked, "the message of the owner before the answer starts");
  assert.equal(keepLiveTurn(older, [...before, running]).at(-1), running, "an answer of a request from another window");
  assert.equal(keepLiveTurn(before, before), before, "no request: the saved messages");
  assert.equal(keepLiveTurn(before, [...before, { ...running, status: "done" }]), before, "a finished answer with no message of the owner comes from the saved rows");
  assert.equal(keepLiveTurn(withTurn, withTurn), withTurn, "a message that is already there is not added again");
  // The tab keeps the chat while another chat is open. The live request is not shown from the memory.
  assert.deepEqual(withoutLiveTurn([...before, asked, running]), before);
  assert.equal(withoutLiveTurn(before), before);
  assert.equal(keepLiveResults(before, before), before);
  console.log("test-jchat-history: unchanged messages are the same objects ok");
}

// 2.2, 2.5, 4.3: the loading state of a past chat, the top of a chat with older messages, and a failed step.
{
  const loading = renderToStaticMarkup(React.createElement(ChatLoading));
  assert.match(loading, /role="status"/);
  assert.match(loading, /Loading this chat/);
  assert.doesNotMatch(loading, /What can I do for you/);
  const older = renderToStaticMarkup(React.createElement(OlderMessages, { loading: false, onLoad() {} }));
  assert.match(older, /<button[^>]*>Show older messages<\/button>/, "the owner can ask for older messages with the keyboard");
  assert.match(renderToStaticMarkup(React.createElement(OlderMessages, { loading: true, onLoad() {} })), /Loading older messages/);
  // After the last page, an empty row of the same height keeps the place of the row.
  const end = renderToStaticMarkup(React.createElement(OlderMessagesEnd));
  assert.match(end, /aria-hidden="true"/);
  for (const size of ["h-8", "max-[760px]:h-11"]) assert.ok(older.includes(size) && end.includes(size), `the two rows have the height ${size}`);
  const failed = renderToStaticMarkup(React.createElement(StepError, { text: "This chat did not load.", onRetry() {} }));
  assert.match(failed, /role="alert"/);
  assert.match(failed, /This chat did not load\./);
  assert.match(failed, /<button[^>]*>Try again<\/button>/);
  console.log("test-jchat-history: loading state, older messages, and a failed step ok");
}

// 3.4: the chat list merges by the id of the chat, and a failed read changes nothing.
{
  const before = [
    { id: "a", title: "Dentist", lastActiveAt: 30 },
    { id: "b", title: "Plan", lastActiveAt: 20 },
  ];
  assert.equal(mergeById([{ id: "a", title: "Dentist", lastActiveAt: 30 }, { id: "b", title: "Plan", lastActiveAt: 20 }], before), before, "nothing changed: the list from before");
  const moved = mergeById([{ id: "b", title: "Plan", lastActiveAt: 40 }, { id: "a", title: "Dentist", lastActiveAt: 30 }, { id: "c", title: "New", lastActiveAt: 10 }], before);
  assert.deepEqual(moved.map((item) => item.id), ["b", "a", "c"]);
  assert.equal(moved[1], before[0], "the chat that did not change is the same object");
  assert.notEqual(moved[0], before[1]);
  // A failed read of the list: the window sets no new list, so the rows from before stay (App.tsx, refreshList).
  const app = fs.readFileSync(path.join(root, "apps/hermes-chat/src/App.tsx"), "utf8");
  const refresh = app.slice(app.indexOf("const refreshList"), app.indexOf("const startNewChat"));
  assert.match(refresh, /setListItems\(\(before\) => mergeById\(result\.sessions, before\)\)/);
  assert.doesNotMatch(refresh.slice(refresh.indexOf("catch")), /setListItems/, "a failed read keeps the shown list");
  console.log("test-jchat-history: the chat list merges by id ok");
}

console.log("test-jchat-history: all ok");
