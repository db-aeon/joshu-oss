#!/usr/bin/env npx tsx
/**
 * Tests: an owner prompt in jChat (changes owner-prompt-store, task 5.2, and plain-approvals, task 3.2).
 * While it is open, a card shows the question, the files, the time left, and the buttons yes and no.
 * After the end, the card is gone, and one line at the step that asked tells how it ended: yes, no,
 * expired, or stopped. The line stays after jChat loads the saved messages of the chat.
 *
 * Usage: npm run test:jchat-owner-prompt-card
 */
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { applyRelayEvent, emptyChat, keepLiveResults, transcriptToMessages } from "../packages/jchat/src/chatStore.ts";
import { EndedOwnerPrompts, OwnerPromptCard, OwnerPromptCards } from "../packages/jchat/src/OwnerPromptCard.tsx";
import { applyOwnerPrompt, syncOpenOwnerPrompts } from "../packages/jchat/src/ownerPrompts.ts";

const NOW = Date.now();
const relayPrompt = (over = {}) => ({
  id: 7,
  step: "Delete the folder Consulting?",
  detail: "Files in this step: Consulting (folder, 14 files)",
  effect: "delete",
  choices: ["once", "deny"],
  state: "open",
  expiresInMs: 272_000,
  ...over,
});
const onChoose = async () => {};
const render = (card, now = NOW) => renderToStaticMarkup(React.createElement(OwnerPromptCard, { card, now, onChoose }));
const cardsHtml = (cards) => renderToStaticMarkup(React.createElement(OwnerPromptCards, { cards, onChoose }));
const lines = (cards, stepId) =>
  [...renderToStaticMarkup(React.createElement(EndedOwnerPrompts, { cards, stepId })).matchAll(/role="status">([^<]*)</g)].map((m) => m[1]);
const buttons = (html) => [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]);
const event = (name, payload, sessionId = "local-a") => ({ event: name, sessionId, payload });

// Open: the question, the files, the time left, and two buttons. The yes button names the result.
{
  const [card] = applyOwnerPrompt([], relayPrompt(), NOW);
  const html = render(card);
  assert.match(html, /Delete the folder Consulting\?/);
  assert.match(html, /Files in this step: Consulting \(folder, 14 files\)/);
  assert.match(html, /5 minutes left/);
  assert.deepEqual(buttons(html), ["Yes, delete", "No"]);
  assert.match(render(card, NOW + 250_000), /22 seconds left/);
  const labels = (over) => buttons(render(applyOwnerPrompt([], relayPrompt(over), NOW)[0]));
  assert.deepEqual(labels({ effect: "send" }), ["Yes, send", "No"]);
  assert.deepEqual(labels({ effect: "protected" }), ["Yes, go ahead", "No"]);
  assert.deepEqual(labels({ effect: "publish" }), ["Put online", "Not now"], "the request to put a public app online (change public-apps)");
  assert.deepEqual(labels({ effect: undefined }), ["Yes, go ahead", "No"]);
  assert.deepEqual(labels({ effect: "constructor" }), ["Yes, go ahead", "No"], "an effect that jChat does not know");
  assert.deepEqual(labels({ choices: ["once", "session", "deny", "always"] }), ["Yes, delete", "No"], "an approval covers one run");
  console.log("test-jchat-owner-prompt-card: open card has question, files, time left, two buttons ok");
}

/** A chat with a finished step, a running step, and an open owner prompt of the running step. */
function askingChat() {
  let chat = { ...emptyChat("local-a") };
  chat = applyRelayEvent(chat, event("message.start", {}));
  chat = applyRelayEvent(chat, event("tool.start", { tool_id: "call-1", name: "read_file" }));
  chat = applyRelayEvent(chat, event("tool.complete", { tool_id: "call-1", name: "read_file", result: "ok" }));
  chat = applyRelayEvent(chat, event("tool.start", { tool_id: "call-2", name: "terminal" }));
  chat = applyRelayEvent(chat, event("prompt", relayPrompt(), "local-b"));
  assert.equal(chat.ownerPrompts.length, 0, "an event of another chat makes no card");
  return applyRelayEvent(chat, event("prompt", relayPrompt()));
}

// Each end: the card is gone, and the line is at the step that asked.
for (const [end, line] of [
  [{ state: "approved", choice: "once", endedBy: "card" }, "You said yes: Delete the folder Consulting"],
  [{ state: "denied", choice: "deny", endedBy: "card" }, "You said no: Delete the folder Consulting"],
  [{ state: "expired", endedBy: "expiry" }, "No answer in time, so this did not run: Delete the folder Consulting"],
  [{ state: "cancelled", endedBy: "producer_stopped" }, "Stopped before you answered: Delete the folder Consulting"],
]) {
  let chat = askingChat();
  assert.deepEqual(buttons(cardsHtml(chat.ownerPrompts)), ["Yes, delete", "No"]);
  assert.deepEqual(lines(chat.ownerPrompts, "call-2"), [], "no line while the card is open");
  chat = applyRelayEvent(chat, event("prompt", relayPrompt({ ...end, expiresInMs: 0 })));
  assert.equal(cardsHtml(chat.ownerPrompts), "", `${end.state}: the card is gone`);
  assert.deepEqual(lines(chat.ownerPrompts, "call-2"), [line]);
  assert.deepEqual(lines(chat.ownerPrompts, "call-1"), [], "another step has no line");
  chat = applyRelayEvent(chat, event("prompt", relayPrompt()));
  assert.equal(cardsHtml(chat.ownerPrompts), "", "an ended card never opens again");

  // The saved messages come after the turn, and the line stays at its step.
  chat = applyRelayEvent(chat, event("message.complete", { text: "Done." }));
  const saved = transcriptToMessages([
    { role: "user", text: "delete it", row_id: 1 },
    { role: "tool", name: "read_file", tool_call_id: "call-1" },
    { role: "tool", name: "terminal", tool_call_id: "call-2" },
    { role: "assistant", text: "Done.", row_id: 2 },
  ]);
  const reloaded = { ...chat, messages: keepLiveResults(saved, chat.messages) };
  const steps = reloaded.messages.flatMap((m) => m.parts).filter((p) => p.type === "step").map((p) => [p.id, lines(reloaded.ownerPrompts, p.id).length]);
  assert.deepEqual(steps, [["call-1", 0], ["call-2", 1]]);
}
console.log("test-jchat-owner-prompt-card: yes, no, expired, and stopped leave one line at the step ok");

// The time is up and the end event did not come: no card, so nobody clicks a button that does nothing.
{
  const cards = applyOwnerPrompt([], relayPrompt({ expiresInMs: 1 }), NOW - 1_000);
  assert.equal(cardsHtml(cards), "");
  console.log("test-jchat-owner-prompt-card: no card after the expiry ok");
}

// A window that opens in the middle of the request does not know the step: a card, and no line.
{
  let chat = { ...emptyChat("local-a"), ownerPrompts: syncOpenOwnerPrompts([], [relayPrompt()]) };
  assert.deepEqual(buttons(cardsHtml(chat.ownerPrompts)), ["Yes, delete", "No"]);
  chat = applyRelayEvent(chat, event("prompt", relayPrompt({ state: "approved", choice: "once" })));
  assert.equal(chat.ownerPrompts[0].stepId, undefined);
  assert.equal(cardsHtml(chat.ownerPrompts), "");
  assert.deepEqual(lines(chat.ownerPrompts, "call-2"), []);
  console.log("test-jchat-owner-prompt-card: unknown step ok");
}

// An ended owner prompt with no card makes none. After a lost connection, `open` gives the open ones
// again, and a card that ended in between says only that it ended, because jChat does not know how.
{
  assert.deepEqual(applyOwnerPrompt([], relayPrompt({ state: "expired" }), NOW), []);
  let cards = applyOwnerPrompt([], relayPrompt({ id: 3 }), NOW, "call-3");
  cards = syncOpenOwnerPrompts(cards, [relayPrompt({ id: 9 })], NOW);
  assert.deepEqual(cards.map((c) => [c.id, c.state]), [[3, "cancelled"], [9, "open"]]);
  assert.deepEqual(lines(cards, "call-3"), ["This request ended: Delete the folder Consulting"]);
  console.log("test-jchat-owner-prompt-card: open gives the open cards again ok");
}

// A card that a live event brings moves into its place. A card that `open` gives again does not (change jchat-motion).
{
  const live = applyRelayEvent(emptyChat("local-a"), event("prompt", relayPrompt()));
  assert.match(cardsHtml(live.ownerPrompts), /jc-arrives/);
  assert.doesNotMatch(cardsHtml(syncOpenOwnerPrompts([], [relayPrompt()])), /jc-arrives/);
  console.log("test-jchat-owner-prompt-card: only a new card moves ok");
}

console.log("test-jchat-owner-prompt-card: all ok");
