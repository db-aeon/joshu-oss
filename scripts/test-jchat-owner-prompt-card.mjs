#!/usr/bin/env npx tsx
/**
 * Tests: the owner prompt card of jChat (change owner-prompt-store, task 5.2). The card shows the step,
 * the time left, and the buttons once, session, and deny while the owner prompt is open, and the end
 * state without buttons after it ends: approved once, denied, and expired.
 *
 * Usage: npm run test:jchat-owner-prompt-card
 */
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { applyRelayEvent, emptyChat } from "../apps/hermes-chat/src/chatStore.ts";
import { OwnerPromptCard } from "../apps/hermes-chat/src/OwnerPromptCard.tsx";
import { applyOwnerPrompt, ownerPromptView, syncOpenOwnerPrompts } from "../apps/hermes-chat/src/ownerPrompts.ts";

const NOW = 1_800_000_000_000;
const relayPrompt = (over = {}) => ({
  id: 7,
  step: 'Run the command "python -c "import docx, pptx, openpyxl""',
  choices: ["once", "session", "deny"],
  state: "open",
  expiresInMs: 272_000,
  ...over,
});
const render = (card, now = NOW) => renderToStaticMarkup(React.createElement(OwnerPromptCard, { card, now, onChoose: async () => {} }));
const buttons = (html) => [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]);

// The relay event `prompt` makes a card in the open chat, and none in another chat.
let chat = { ...emptyChat("local-a") };
chat = applyRelayEvent(chat, { event: "prompt", sessionId: "local-b", payload: relayPrompt() });
assert.equal(chat.ownerPrompts.length, 0, "an event of another chat makes no card");
chat = applyRelayEvent(chat, { event: "prompt", sessionId: "local-a", payload: relayPrompt() });
assert.equal(chat.ownerPrompts.length, 1);
console.log("test-jchat-owner-prompt-card: event prompt makes a card in its chat only ok");

// Open: the step, the time left, and the three buttons with the labels of the user manual.
{
  const [card] = applyOwnerPrompt([], relayPrompt(), NOW);
  const html = render(card);
  assert.match(html, /import docx, pptx, openpyxl/);
  assert.match(html, /Waits on you/);
  assert.match(html, /5 minutes left/);
  assert.deepEqual(buttons(html), ["Allow once", "Allow for this chat", "Deny"]);
  assert.match(render(card, NOW + 250_000), /22 seconds left/);
  // A Hermes approval offers no Always, and an owner prompt with two choices gets two buttons.
  const [two] = applyOwnerPrompt([], relayPrompt({ choices: ["once", "deny", "always"] }), NOW);
  assert.deepEqual(buttons(render(two)), ["Allow once", "Deny"]);
  console.log("test-jchat-owner-prompt-card: open card has step, time left, buttons ok");
}

// Approved once (the click) and approved for the chat: end state, no buttons.
{
  let cards = applyOwnerPrompt([], relayPrompt(), NOW);
  cards = applyOwnerPrompt(cards, relayPrompt({ state: "approved", choice: "once", endedBy: "card", expiresInMs: 0 }), NOW + 5_000);
  const html = render(cards[0]);
  assert.match(html, /Allowed once/);
  assert.match(html, /You allowed this step once/);
  assert.deepEqual(buttons(html), []);
  assert.equal(cards[0].deadline, NOW + 272_000, "an ended card keeps its expiry");
  const session = applyOwnerPrompt(applyOwnerPrompt([], relayPrompt(), NOW), relayPrompt({ state: "approved", choice: "session" }), NOW);
  assert.match(render(session[0]), /Allowed for this chat/);
  console.log("test-jchat-owner-prompt-card: approved once and for this chat ok");
}

// Denied: end state, no buttons, and an ended card never opens again.
{
  let cards = applyOwnerPrompt([], relayPrompt(), NOW);
  cards = applyOwnerPrompt(cards, relayPrompt({ state: "denied", choice: "deny" }), NOW);
  cards = applyOwnerPrompt(cards, relayPrompt(), NOW);
  const html = render(cards[0]);
  assert.match(html, /Denied/);
  assert.match(html, /did not run/);
  assert.deepEqual(buttons(html), []);
  console.log("test-jchat-owner-prompt-card: denied ok");
}

// Expired: by the event of the store, and by the clock before the event comes.
{
  let cards = applyOwnerPrompt([], relayPrompt(), NOW);
  const late = render(cards[0], NOW + 273_000);
  assert.match(late, /Expired/);
  assert.deepEqual(buttons(late), [], "no buttons after the expiry, also before the event");
  cards = applyOwnerPrompt(cards, relayPrompt({ state: "expired", endedBy: "expiry" }), NOW + 273_000);
  const html = render(cards[0], NOW + 273_000);
  assert.match(html, /Nobody answered in time/);
  assert.deepEqual(buttons(html), []);
  console.log("test-jchat-owner-prompt-card: expired ok");
}

// An ended owner prompt with no card makes none; `open` gives the open ones again and ends a card
// that ended while the window did not hear it.
{
  assert.deepEqual(applyOwnerPrompt([], relayPrompt({ state: "expired" }), NOW), []);
  let cards = applyOwnerPrompt([], relayPrompt({ id: 3 }), NOW);
  cards = syncOpenOwnerPrompts(cards, [relayPrompt({ id: 9 })], NOW);
  assert.deepEqual(cards.map((c) => [c.id, c.state]), [[3, "cancelled"], [9, "open"]]);
  assert.match(ownerPromptView(cards[0], NOW).note, /ended before an answer/);
  console.log("test-jchat-owner-prompt-card: open gives the open cards again ok");
}

console.log("test-jchat-owner-prompt-card: all ok");
