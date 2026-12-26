#!/usr/bin/env npx tsx
/**
 * Tests Copy and Edit below the messages of a chat (change jchat-actions-below) in a real browser: the place of the
 * buttons, that no message moves when they show, the copied text, Edit, the keyboard, and a phone. The test stands in
 * for the jChat relay, so it needs no model. It needs Google Chrome.
 *
 * Usage: npm run test:jchat-message-actions. With SHOTS=<folder>, it also saves screenshots.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { chromium } from "playwright-core";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist", "hermes-chat");
assert.ok(fs.existsSync(path.join(dist, "index.html")), "run npm run build:hermes-chat first");

// A test that hangs ends here.
setTimeout(() => {
  console.error("test-jchat-message-actions: no end after 90 seconds");
  process.exit(1);
}, 90_000).unref();

const LONG = Array.from({ length: 9 }, (_, i) => `Paragraph ${i + 1}. The carrier picks up at the dock in the morning, and the price has the fuel surcharge in it.`).join("\n\n");
const QUESTION = "Which carrier is cheaper for four pallets to Reno? Please look at the list from last week, too.";
const row = (row_id, role, more) => ({ row_id, role, timestamp: 1_797_000_000 + row_id * 60, ...more });
const step = (row_id) => row(row_id, "tool", { name: "terminal", context: "ls", tool_call_id: `call-${row_id}`, args: { command: "ls" } });
const ROWS = [
  row(1, "user", { text: "Hello" }),
  row(2, "assistant", { text: "Hello. What can I do for you?" }),
  row(3, "user", { text: QUESTION }),
  // One answer with steps and more than one part of text.
  row(4, "assistant", { text: "I look at the list first." }),
  step(5),
  step(6),
  row(7, "assistant", { text: "Carrier B is cheaper. It costs **$380**, and carrier A costs $410." }),
  row(8, "user", { text: "Tell me more about the pickup." }),
  row(9, "assistant", { text: LONG }),
  // A stopped answer with text, and one with no text, which has nothing to copy.
  row(10, "user", { text: "Write to both." }),
  row(11, "assistant", { text: "I start with carrier A." }),
  row(12, "assistant", { text: "Operation interrupted by the owner" }),
  row(13, "user", { text: "Wait." }),
  row(14, "assistant", { text: "Operation interrupted by the owner" }),
  row(15, "user", { text: "Which one do you suggest?" }),
  row(16, "assistant", { text: "I suggest carrier B, because it is cheaper and picks up earlier." }),
];

const server = express().use("/hermes-chat", express.static(dist));
const listening = await new Promise((resolve) => {
  const s = server.listen(0, "127.0.0.1", () => resolve(s));
});
const browser = await chromium.launch({ channel: "chrome", headless: !process.env.HEADED });
const errors = [];

async function openChat({ notices, ...options } = {}) {
  const context = await browser.newContext({ viewport: { width: 1100, height: 800 }, permissions: ["clipboard-read", "clipboard-write"], ...options });
  context.setDefaultTimeout(8_000);
  const page = await context.newPage();
  page.on("pageerror", (e) => errors.push(e.message));
  if (notices) await page.addInitScript((saved) => localStorage.setItem("joshu:realtime-goals:joshu-hermes-chat:chat-1", saved), JSON.stringify(notices));
  const frames = [];
  let emit;
  await page.route("**/joshu/**", (r) =>
    r.request().url().endsWith("/instance/identity") ? r.fulfill({ json: { name: "Mina" } }) : r.fulfill({ status: 404, json: {} }),
  );
  await page.routeWebSocket("**/joshu/api/jchat/ws", (ws) => {
    emit = (event) => ws.send(JSON.stringify(event));
    const answers = {
      list: { sessions: [{ id: "chat-1", title: "Freight", startedAt: 1_797_000_000, lastActiveAt: 1_797_001_000, running: false }] },
      open: { running: false, generation: 1, rows: ROWS, nextCursor: null },
      transcript: { rows: ROWS, nextCursor: null },
      edit: { sessionId: "chat-1" },
      send: { sessionId: "chat-1" },
    };
    ws.onMessage((data) => {
      const frame = JSON.parse(data);
      frames.push(frame);
      ws.send(JSON.stringify({ id: frame.id, ok: true, result: answers[frame.op] ?? {} }));
    });
    emit({ event: "relay.ready" });
  });
  await page.goto(`http://127.0.0.1:${listening.address().port}/hermes-chat/index.html`);
  const past = page.getByRole("button", { name: "Past chats" });
  const title = page.getByText("Freight", { exact: true }).first();
  await title.or(past).first().waitFor();
  if (!(await title.isVisible())) await past.click();
  await title.click();
  await page.getByText("I suggest carrier B").waitFor();
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(400);
  return { page, context, frames, emit: (event, payload = {}) => emit({ event, sessionId: "chat-1", payload, generation: 2 }) };
}

const shot = async (page, name) => {
  if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, `${name}.png`) });
};
/** The message with this row of the chat. The parts of one answer have the row of its first part. */
const message = (page, id) => page.locator(`[data-message-id="row-${id}"]`);
const copy = (place) => place.getByRole("button", { name: "Copy", exact: true }).last();
const actions = (place) => place.locator("[data-message-actions]");
const shows = (place) => actions(place).evaluate((el) => getComputedStyle(el).opacity === "1" && getComputedStyle(el).pointerEvents !== "none");
/** The place of each message, of each picture of the companion, and of each paragraph, and the length of the chat. */
const places = (page) =>
  page.evaluate(() => {
    const first = document.querySelector("[data-message-id]");
    const parts = [...document.querySelectorAll("[data-message-id], [data-message-id] p, [data-message-id] [data-slot=avatar]")];
    return [first.parentElement.scrollHeight, ...parts.map((el) => { const b = el.getBoundingClientRect(); return [b.x, b.y, b.width, b.height]; })];
  });
/** The row is below the text of its message, above the next message, and inside the chat. */
async function checkPlace(page, id, side) {
  const found = await message(page, id).evaluate((el) => {
    const box = (e) => { const b = e.getBoundingClientRect(); return { left: b.left, right: b.right, top: b.top, bottom: b.bottom }; };
    const row = el.querySelector("[data-message-actions]");
    const scroll = el.parentElement;
    return { row: box(row), text: box(row.parentElement), message: box(el), next: el.nextElementSibling && box(el.nextElementSibling), sideways: scroll.scrollWidth - scroll.clientWidth };
  });
  const label = `message ${id}`;
  assert.ok(found.row.top >= found.text.bottom - 0.5, `${label}: the row is below the text`);
  assert.ok(found.row.bottom <= found.message.bottom + 0.5, `${label}: the row is inside the message, so no text is under it`);
  assert.ok(Math.abs(found.row[side] - found.text[side]) <= 12, `${label}: the row is at the ${side} edge of the text`);
  assert.equal(found.sideways, 0, `${label}: the chat does not scroll sideways`);
}

/** The checks for a window with a pointer. */
async function checkPointer(page) {
  // Only the newest answer shows its row, and each message with something to copy has one row.
  await page.mouse.move(1, 1);
  assert.deepEqual([await shows(message(page, 16)), await shows(message(page, 15)), await shows(message(page, 9))], [true, false, false]);
  assert.equal(await page.locator("[data-message-actions]").count(), await page.locator("[data-message-id]").count());
  assert.equal(await actions(message(page, 4)).count(), 1, "one row for an answer with steps and two texts");
  assert.equal(await actions(message(page, 14)).getByRole("button").evaluateAll((all) => all.filter((b) => b.checkVisibility()).length), 0, "nothing to copy, no button");
  for (const [id, side] of [[16, "left"], [15, "right"], [11, "left"], [9, "left"], [4, "left"], [3, "right"]]) {
    const place = message(page, id);
    await actions(place).scrollIntoViewIfNeeded();
    await page.mouse.move(1, 1);
    const before = await places(page);
    // The pointer goes from the text down to the button, and the row never goes away on the way.
    const button = await copy(place).boundingBox();
    const x = button.x + button.width / 2;
    for (let y = button.y - 12; y <= button.y + button.height / 2; y += 2) {
      await page.mouse.move(x, y);
      assert.equal(await shows(place), true, `message ${id}: the row shows on the way to the button`);
    }
    assert.deepEqual(await places(page), before, `message ${id}: nothing moves while the row shows`);
    const avatar = place.locator("[data-slot=avatar]");
    if (side === "left") {
      assert.equal(await avatar.evaluate((el) => { const b = el.getBoundingClientRect(); const top = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2); return b.top < el.closest("[data-message-id]").parentElement.getBoundingClientRect().top || el.contains(top); }), true, "nothing covers the picture");
    }
    await checkPlace(page, id, side);
    await page.mouse.move(1, 1);
    assert.deepEqual(await places(page), before, `message ${id}: nothing moves when the row goes away`);
    assert.equal(await shows(place), id === 16);
  }
}

try {
  const w = await openChat();
  const { page } = w;
  const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
  await checkPointer(page);
  await message(page, 15).hover();
  await shot(page, "1-light");

  // Copy gives the whole answer as the companion wrote it, and shows a check mark.
  await message(page, 4).hover();
  await copy(message(page, 4)).click();
  await message(page, 4).locator("[data-copied]").waitFor();
  assert.equal(await clipboard(), `${ROWS[3].text}\n\n${ROWS[6].text}`);
  await message(page, 3).hover();
  await copy(message(page, 3)).click();
  assert.equal(await clipboard(), QUESTION);

  // The keyboard goes from Copy to Edit. The row shows with a focus ring, and nothing moves.
  await page.mouse.move(1, 1);
  await copy(message(page, 1)).scrollIntoViewIfNeeded();
  const still = await places(page);
  await copy(message(page, 1)).focus();
  await page.keyboard.press("Tab");
  const edit = message(page, 1).getByRole("button", { name: "Edit and send again" });
  assert.equal(await edit.evaluate((el) => el === document.activeElement && getComputedStyle(el).outlineStyle === "solid"), true, "Edit has the focus ring");
  assert.equal(await shows(message(page, 1)), true);
  assert.deepEqual(await places(page), still, "nothing moves with the keyboard");
  await shot(page, "2-keyboard");

  // Edit opens the message, and Send replaces what comes after it.
  await page.keyboard.press("Enter");
  const field = page.locator("textarea").first();
  assert.equal(await field.inputValue(), "Hello");
  await shot(page, "3-edit");
  await page.getByRole("button", { name: "Cancel" }).click();
  await message(page, 15).hover();
  await message(page, 15).getByRole("button", { name: "Edit and send again" }).click();
  await field.fill("Which one is faster?");
  await field.locator("xpath=ancestor::form").getByRole("button", { name: "Send" }).click();
  await page.getByText("Which one is faster?").waitFor();
  const sent = w.frames.find((f) => f.op === "edit");
  assert.deepEqual([sent.rowId, sent.text], [15, "Which one is faster?"]);

  // No row while the companion works. The row of the new answer shows at its end, and nothing moves for it.
  const last = page.locator("[data-message-id]").last();
  w.emit("message.start");
  w.emit("message.delta", { text: "Carrier B is faster." });
  await page.getByText("Carrier B is faster.").waitFor();
  await page.waitForTimeout(400);
  assert.equal(await page.locator("[data-message-actions]").count(), 0);
  const running = await places(page);
  w.emit("message.complete", { status: "complete", text: "Carrier B is faster." });
  await actions(last).waitFor();
  assert.equal(await shows(last), true);
  assert.deepEqual(await places(page), running, "nothing moves when the answer ends");

  // The row of an answer with an error is below the error.
  w.emit("message.start");
  w.emit("message.delta", { text: "Now I ask for the price." });
  w.emit("message.complete", { status: "error", error: "The connection ended.", text: "Now I ask for the price." });
  await page.getByText("The connection ended.").waitFor();
  await actions(last).waitFor();
  assert.equal(await shows(last), true);
  const alert = await last.getByRole("alert").boundingBox();
  assert.ok((await actions(last).boundingBox()).y >= alert.y + alert.height - 0.5);
  await shot(page, "4-error");
  await w.context.close();

  // A result that came in the background is a message of its own, with a row of its own. It is the newest message.
  const dark = await openChat({ colorScheme: "dark", notices: [{ id: "goal-1", text: "The dentist has time on Tuesday.", at: 1_797_009_000 }] });
  const notice = dark.page.locator('[data-message-id="goal-1"]');
  assert.deepEqual([await shows(notice), await shows(message(dark.page, 16))], [true, false]);
  await message(dark.page, 15).hover();
  await shot(dark.page, "5-dark");
  await copy(notice).click();
  assert.equal(await dark.page.evaluate(() => navigator.clipboard.readText()), "The dentist has time on Tuesday.");
  await dark.context.close();

  const narrow = await openChat({ viewport: { width: 320, height: 700 } });
  await checkPointer(narrow.page);
  await message(narrow.page, 15).hover();
  await shot(narrow.page, "6-narrow-320");
  await narrow.context.close();

  // A phone: the newest row shows, and a tap on another message shows its row.
  const phone = await openChat({ viewport: { width: 375, height: 740 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
  const p = phone.page;
  assert.equal(await p.evaluate(() => matchMedia("(pointer: coarse)").matches && !matchMedia("(hover: hover)").matches), true);
  assert.deepEqual([await shows(message(p, 16)), await shows(message(p, 15))], [true, false]);
  await actions(message(p, 15)).scrollIntoViewIfNeeded();
  const before = await places(p);
  await message(p, 15).getByText("Which one do you suggest?").tap();
  await p.waitForFunction(() => getComputedStyle(document.querySelector('[data-message-id="row-15"] [data-message-actions]')).opacity === "1");
  assert.deepEqual(await places(p), before, "nothing moves after a tap");
  await checkPlace(p, 15, "right");
  await shot(p, "7-phone");
  // The part of the screen that takes a tap for a button.
  const size = await copy(message(p, 15)).evaluate((el) => {
    const b = el.getBoundingClientRect();
    const hit = (x, y) => el.contains(document.elementFromPoint(x, y));
    let high = 0;
    for (let y = b.top - 20; y < b.bottom + 20; y += 1) if (hit(b.left + b.width / 2, y)) high += 1;
    let wide = 0;
    for (let x = b.left - 20; x < b.right + 20; x += 1) if (hit(x, b.top + b.height / 2)) wide += 1;
    return [wide, high];
  });
  assert.ok(size[0] >= 43 && size[1] >= 39, `a finger hits the button: ${size}`);
  await copy(message(p, 15)).tap();
  assert.equal(await p.evaluate(() => navigator.clipboard.readText()), "Which one do you suggest?");
  await message(p, 11).getByText("I start with carrier A.").tap();
  assert.deepEqual([await shows(message(p, 11)), await shows(message(p, 15))], [true, false], "one tapped message at a time");
  await message(p, 15).getByText("Which one do you suggest?").tap();
  await message(p, 15).getByRole("button", { name: "Edit and send again" }).tap();
  assert.equal(await p.locator("textarea").first().inputValue(), "Which one do you suggest?");
  await phone.context.close();

  assert.deepEqual(errors, []);
  console.log("test-jchat-message-actions: ok");
} finally {
  await browser.close();
  listening.close();
  listening.closeAllConnections();
}
process.exit(0);
