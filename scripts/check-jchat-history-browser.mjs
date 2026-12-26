#!/usr/bin/env npx tsx
/**
 * Browser check of how jChat opens and pages a long chat (change jchat-fast-open, tasks 2.2, 2.4, 2.5, 4.3, 5.2).
 *
 * Builds the jChat window, serves it next to the real relay (src/jchat/relay.ts) on a fake Hermes gateway
 * that holds a chat of 573 rows, and opens it in headless Chrome at the size of a desktop window and of a
 * phone. It needs Google Chrome or Chromium, so it is not a unit test: the name starts with `check:`.
 *
 * Usage:
 *   npm run check:jchat-history                 # build, run each check, print the numbers
 *   npm run check:jchat-history -- --shots dir  # also write screenshots to dir
 *   npm run check:jchat-history -- --serve      # only serve, for a look by hand (a phone, a simulator)
 *   npm run check:jchat-history -- --no-build   # use the window that the last run built
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { WebSocketServer } from "ws";
import { JChatBrowserSession } from "../src/jchat/relay.ts";
import { JChatSessionIndex } from "../src/jchat/sessionIndex.ts";
import { JChatUploadStore } from "../src/jchat/uploads.ts";
import { resolveChromiumBin } from "../src/research/pdf.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const shots = value("--shots");
const dist = path.join(os.tmpdir(), "jchat-history-check-dist");

// ---- the chats of the fake box ----

const LONG = "local-long";
const SHORT = "local-short";
const PAGE = 60;
const WORDS =
  "The quote for the pallet covers pickup at the dock, the fuel surcharge, and delivery inside the building. " +
  "A second carrier is cheaper for less than four pallets. The calculator uses the weight and the freight class of each row.";

function makeRows(count) {
  const rows = [];
  for (let i = 1; i <= count; i += 1) {
    const owner = i % 2 === 1;
    const text = owner
      ? `Question ${i}: what does lane ${i} cost?`
      : `Answer ${i}.\n\n${WORDS}\n\n- Carrier A: $${400 + i}\n- Carrier B: $${380 + i}\n\n| Lane | Cost |\n| --- | --- |\n| ${i} | $${400 + i} |\n\n\`\`\`js\nconst cost = rate * weight; // row ${i}\n\`\`\``;
    rows.push({ role: owner ? "user" : "assistant", row_id: i, timestamp: 1_797_000_000 + i * 60, text });
  }
  return rows;
}
const chats = {
  [LONG]: { title: "Freight calculator", rows: makeRows(573) },
  [SHORT]: { title: "Dentist search", rows: makeRows(8) },
};

/** What the gateway of Hermes does for the calls of the relay. The delays are the times measured on a box. */
const gate = { resumeMs: 144, pageMs: 82, failOpen: 0, failList: false, sockets: new Set(), listeners: new Set(), turn: null };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/**
 * A request of the owner in a chat: Hermes saves the row of the owner at once, streams the answer, and saves
 * the answer when the request ends. The check ends the request with `gate.turn.finish()`.
 */
function startTurn(sessionId, text) {
  const chat = chats[sessionId];
  const rowId = chat.rows.at(-1).row_id + 1;
  chat.rows.push({ role: "user", row_id: rowId, timestamp: Date.now() / 1000, text });
  const emit = (type, payload = {}) => {
    for (const listener of gate.listeners) listener({ type, session_id: sessionId, execution_generation: 2, payload });
  };
  let finish;
  const ended = new Promise((resolve) => (finish = resolve));
  let over = false;
  void ended.then(() => (over = true));
  gate.turn = { sessionId, finish };
  void (async () => {
    await sleep(50);
    emit("message.start");
    for (const word of ["Live ", "answer ", "in ", "progress"]) {
      await sleep(40);
      emit("message.delta", { text: word });
    }
    // More words until the request ends, for a window that opens the chat in the middle of it.
    while (!over) {
      await sleep(150);
      if (!over) emit("message.delta", { text: " more" });
    }
    const answer = text.replace("Live question from", "Finished answer for");
    chat.rows.push({ role: "assistant", row_id: rowId + 1, timestamp: Date.now() / 1000, text: answer });
    gate.turn = null;
    emit("message.complete", { text: answer, content: answer, status: "complete" });
  })();
  return rowId;
}

async function gateway(method, params) {
  const chat = chats[params.session_id];
  if (method === "session.list") {
    if (gate.failList) throw new Error("the gateway is busy");
    return { sessions: [] };
  }
  if (method === "session.resume") {
    // Decided when the call starts, so a call that is on its way does not take the failure of the next open.
    const fail = gate.failOpen > 0;
    if (fail) gate.failOpen -= 1;
    await sleep(gate.resumeMs);
    if (fail) throw new Error("the gateway is busy");
    return { session_id: params.session_id, running: gate.turn?.sessionId === params.session_id, execution_generation: gate.turn ? 2 : 1, prompts: [], last_sequence: 0 };
  }
  if (method === "prompt.submit") {
    const rowId = startTurn(params.session_id, params.text);
    return { admission_id: `admission-${rowId}`, status: "queued", user_row_id: rowId };
  }
  if (method === "session.transcript") {
    await sleep(gate.pageMs);
    if (!chat) throw new Error("no such session");
    const end = params.cursor ? Number(params.cursor) : chat.rows.length;
    const start = Math.max(0, end - params.limit);
    return { rows: chat.rows.slice(start, end), next_cursor: start > 0 ? String(start) : null, reset: !params.cursor };
  }
  return {};
}

// ---- the server: the built window, the relay socket, and empty answers for the other requests of the window ----

function build() {
  const result = spawnSync("npx", ["vite", "build", "--config", "apps/hermes-chat/vite.config.ts", "--outDir", dist, "--emptyOutDir", "--logLevel", "warn"], {
    cwd: root,
    stdio: "inherit",
  });
  if (result.status !== 0) throw new Error("the build of the jChat window failed");
}

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".json": "application/json" };

function serve(port) {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "jchat-history-check-"));
  const index = new JChatSessionIndex(state);
  for (const id of Object.keys(chats)) index.add(id);
  const uploads = new JChatUploadStore(state);
  const logs = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://box");
    if (url.pathname.startsWith("/joshu/")) {
      res.writeHead(url.pathname.endsWith("/instance/identity") ? 200 : 404, { "content-type": "application/json" });
      res.end(url.pathname.endsWith("/instance/identity") ? JSON.stringify({ name: "Joshu" }) : "{}");
      return;
    }
    const file = path.join(dist, url.pathname === "/" ? "index.html" : url.pathname);
    if (!file.startsWith(dist) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": TYPES[path.extname(file)] ?? "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  });
  const sockets = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    if (!req.url.startsWith("/joshu/api/jchat/ws")) return socket.destroy();
    sockets.handleUpgrade(req, socket, head, (ws) => {
      gate.sockets.add(ws);
      const session = new JChatBrowserSession(
        { send: (text) => ws.readyState === 1 && ws.send(text), close: () => ws.close() },
        {
          index,
          uploads,
          log: (line) => logs.push(line),
          connectGateway: async (handlers) => {
            gate.listeners.add(handlers.onEvent);
            ws.on("close", () => gate.listeners.delete(handlers.onEvent));
            return { request: gateway, close() {} };
          },
          hooks: {
            buildTurnContext: async () => [],
            listStoredSessions: async () => {
              if (gate.failList) throw new Error("Hermes session list failed with status 503");
              return Object.entries(chats).map(([id, chat]) => ({ id, title: chat.title, started_at: chat.rows[0].timestamp, last_active: chat.rows.at(-1).timestamp, message_count: chat.rows.length }));
            },
            getStoredSession: async (id) => (chats[id] ? { id, title: chats[id].title } : null),
            drainDesktopActions: () => [],
          },
        },
      );
      ws.on("message", (data) => void session.handleBrowserFrame(String(data)));
      ws.on("close", () => {
        gate.sockets.delete(ws);
        session.close();
      });
      void session.start();
    });
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve({ server, logs, url: `http://127.0.0.1:${server.address().port}/` })));
}

// ---- what runs in the page ----

/**
 * Watches the page from the next click on: whether the screen of a new chat showed, and when the first
 * message drew. The check calls it right before the click that opens a chat. The screen of a new chat that
 * is there before the click does not count, and the time starts at the click.
 */
function watch() {
  window.__watch?.disconnect();
  const seen = { newChatScreen: false, loadingState: false, firstMessageMs: null };
  let started = null;
  const look = () => {
    if (started === null) return;
    const text = document.body.innerText;
    if (text.includes("What can I do for you?")) seen.newChatScreen = true;
    if (text.includes("Loading this chat")) seen.loadingState = true;
    if (seen.firstMessageMs === null && document.querySelector("[data-message-id]")) seen.firstMessageMs = performance.now() - started;
  };
  // The listener runs before the click reaches the page, so each change that the click makes is seen.
  document.addEventListener("click", () => (started = performance.now()), { capture: true, once: true });
  window.__seen = seen;
  window.__watch = new MutationObserver(look);
  window.__watch.observe(document.body, { childList: true, subtree: true, characterData: true });
}

/** The scroll area of the thread and what it shows. */
function threadState() {
  const first = document.querySelector("[data-message-id]");
  const view = first?.parentElement;
  if (!view) return { messages: 0 };
  const box = view.getBoundingClientRect();
  const messages = [...view.querySelectorAll(":scope > [data-message-id]")];
  // The message that the owner reads: the first one that starts in the view, or the one that fills the view.
  const inside = messages.filter((el) => el.getBoundingClientRect().bottom > box.top + 1 && el.getBoundingClientRect().top < box.bottom);
  const firstInView = inside.find((el) => el.getBoundingClientRect().top >= box.top - 1) ?? inside[0];
  const doc = document.documentElement;
  return {
    messages: messages.length,
    firstText: messages[0]?.innerText.slice(0, 40) ?? "",
    scrollTop: Math.round(view.scrollTop),
    fromBottom: Math.round(view.scrollHeight - view.clientHeight - view.scrollTop),
    scrollHeight: view.scrollHeight,
    clientHeight: view.clientHeight,
    inView: firstInView ? { id: firstInView.getAttribute("data-message-id"), top: Math.round(firstInView.getBoundingClientRect().top - box.top) } : null,
    older: document.querySelector("[data-jchat-older]")?.innerText.trim() ?? null,
    sideways: Math.max(doc.scrollWidth, document.body.scrollWidth) - doc.clientWidth,
  };
}

const state = (page) => page.evaluate(threadState);
const openChatRow = async (page, title, phone) => {
  if (phone) await page.getByRole("button", { name: "Past chats" }).click();
  await page.evaluate(watch);
  await page.getByText(title, { exact: true }).first().click();
};

// ---- the checks ----

async function checkSize(browser, base, name, context, results, { phone = false, noAnchoring = false } = {}) {
  for (const scheme of noAnchoring ? ["light"] : ["light", "dark"]) {
    const ctx = await browser.newContext({ ...context, colorScheme: scheme });
    const page = await ctx.newPage();
    // Safari on an iPhone does not keep the place of the content when content comes in above it (no CSS
    // scroll anchoring). Chrome does. With the rule below, Chrome behaves as Safari, so the check covers the
    // code of jChat that holds the message in place.
    if (noAnchoring) await page.addInitScript(() => document.addEventListener("DOMContentLoaded", () => document.head.append(Object.assign(document.createElement("style"), { textContent: "* { overflow-anchor: none !important; }" }))));
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    const cdp = await ctx.newCDPSession(page);
    const shot = async (label) => shots && (await page.screenshot({ path: path.join(shots, `${name}-${scheme}-${label}.png`) }));
    await page.goto(base);
    await page.getByText("What can I do for you?").waitFor();
    if (scheme === "dark") {
      // The loading state, held on the screen for the picture.
      gate.pageMs = 1500;
      await openChatRow(page, "Freight calculator", phone);
      await page.getByText("Loading this chat").waitFor();
      assert.equal(await page.getByText("What can I do for you?").count(), 0, "no screen of a new chat while a past chat loads");
      await shot("loading");
      await page.locator("[data-message-id]").first().waitFor();
      gate.pageMs = 82;
      await shot("opened");
      await ctx.close();
      assert.deepEqual(errors, []);
      continue;
    }

    // 1. A long chat opens at its newest message, from one page, with no screen of a new chat on the way.
    await openChatRow(page, "Freight calculator", phone);
    await page.locator("[data-message-id]").first().waitFor();
    await page.waitForTimeout(150);
    const seen = await page.evaluate(() => window.__seen);
    const opened = await state(page);
    assert.equal(seen.newChatScreen, false, "the screen of a new chat did not show");
    assert.ok(opened.messages > 0 && opened.messages <= PAGE, `one page of messages: ${opened.messages}`);
    assert.ok(opened.fromBottom <= 2, `the view is at the newest message: ${opened.fromBottom} px from it`);
    assert.equal(opened.sideways, 0, "the page does not scroll sideways");
    await shot("opened");

    // 2. Older messages load as the owner scrolls up, and the message that the owner reads stays in place.
    const view = { x: Math.round(context.viewport.width / 2), y: Math.round(context.viewport.height / 2) };
    let loads = 0;
    let worstShift = 0;
    // A slow page, so that each page comes in after the gesture ended and the check can measure it. The
    // browser keeps moving the view for some hundred milliseconds after a wheel gesture, and that motion
    // is the owner's, so the page waits until it is over.
    gate.pageMs = 1200;
    for (let round = 0; round < 200; round += 1) {
      const before = await state(page);
      if (before.older === null && before.scrollTop === 0) break;
      // A real scroll gesture: a touch drag with a fling on the phone, the wheel on the desktop.
      await cdp.send("Input.synthesizeScrollGesture", { x: view.x, y: view.y, yDistance: Math.round(before.clientHeight * 4), speed: 9000, gestureSourceType: phone ? "touch" : "mouse" });
      // The gesture is over. From here the owner does nothing, so a message in view must not move when a page comes in.
      const rest = await state(page);
      await page.waitForFunction((count) => !document.body.innerText.includes("Loading older messages") && document.querySelectorAll("[data-message-id]").length >= count, rest.messages, { timeout: 5000 });
      await page.waitForTimeout(250);
      const after = await state(page);
      if (after.messages > rest.messages) {
        loads += 1;
        if (rest.inView && after.inView && rest.inView.id === after.inView.id) worstShift = Math.max(worstShift, Math.abs(after.inView.top - rest.inView.top));
      }
      assert.equal(after.sideways, 0);
    }
    gate.pageMs = 82;
    const top = await state(page);
    assert.ok(loads >= 4, `pages that came in while the view was at rest: ${loads}`);
    assert.ok(top.messages >= 500, `each message of the chat is loaded: ${top.messages}`);
    assert.match(top.firstText, /Question 1:/, "the first message of the chat is at the top");
    assert.equal(top.older, null, "no row for older messages at the first message");
    assert.ok(worstShift <= 2, `a message in view moved ${worstShift} px when older messages came in`);

    // 3. The button for older messages works without a scroll (keyboard, screen reader), and is a tap target on a phone.
    await openChatRow(page, "Dentist search", phone);
    await page.getByText("Question 7:").first().waitFor();
    gate.pageMs = 400;
    await page.reload();
    await page.getByText("What can I do for you?").waitFor();
    await openChatRow(page, "Freight calculator", phone);
    const button = page.getByRole("button", { name: "Show older messages" });
    await button.waitFor();
    const size = await button.boundingBox();
    if (phone) assert.ok(size.height >= 44 && size.width >= 44, `tap target of the button: ${Math.round(size.width)} by ${Math.round(size.height)}`);
    const countBefore = (await state(page)).messages;
    await button.focus();
    await page.keyboard.press("Enter");
    await page.getByText("Loading older messages").waitFor();
    await shot("older-loading");
    await page.waitForFunction((count) => document.querySelectorAll("[data-message-id]").length > count, countBefore);
    gate.pageMs = 82;

    // 4. A chat that the tab opened before shows at once from the memory of the tab, with no loading state.
    await openChatRow(page, "Dentist search", phone);
    await page.getByText("Question 7:").first().waitFor();
    await openChatRow(page, "Freight calculator", phone);
    await page.locator("[data-message-id]").first().waitFor();
    const again = await page.evaluate(() => window.__seen);
    assert.equal(again.newChatScreen, false);
    assert.equal(again.loadingState, false, "a chat of this tab shows with no loading state");
    assert.ok((await state(page)).fromBottom <= 2, "and at its newest message");

    // 5. A failed open says so, keeps the chat, and the owner can try again.
    await page.reload();
    await page.getByText("What can I do for you?").waitFor();
    gate.failOpen = 1;
    await openChatRow(page, "Freight calculator", phone);
    const failed = page.getByRole("alert").filter({ hasText: "This chat did not load." });
    await failed.waitFor();
    assert.equal(await page.getByText("What can I do for you?").count(), 0);
    const retry = failed.getByRole("button", { name: "Try again" });
    if (phone) assert.ok((await retry.boundingBox()).height >= 44, "Try again is a tap target");
    await shot("did-not-load");
    await retry.click();
    await page.locator("[data-message-id]").first().waitFor();
    assert.equal(await failed.count(), 0, "the error goes away when the chat loads");

    // 6. The connection drops: the window says so and connects again.
    for (const ws of gate.sockets) ws.terminate();
    await page.getByText("The connection to your box dropped. Connecting again.").waitFor();
    await shot("connection-dropped");
    await page.getByText("The connection to your box dropped. Connecting again.").waitFor({ state: "detached", timeout: 15000 });
    assert.ok((await state(page)).messages > 0, "the messages stay on the screen");

    // 7. A request runs. Older messages come in, and the connection drops and comes back. The message of the
    // owner and the answer stay on the screen, each of them once.
    const question = `Live question from ${name}`;
    const count = (text) => page.evaluate((t) => [...document.querySelectorAll("[data-message-id]")].filter((el) => el.innerText.includes(t)).length, text);
    await page.getByPlaceholder(/^Message /).fill(question);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.getByText("Live answer in progress").waitFor();
    const beforeOlder = (await state(page)).messages;
    gate.pageMs = 300;
    // The owner goes to the top of the loaded messages while the answer comes in.
    await page.getByRole("button", { name: "Show older messages" }).scrollIntoViewIfNeeded();
    await page.waitForFunction((n) => !document.body.innerText.includes("Loading older messages") && document.querySelectorAll("[data-message-id]").length > n, beforeOlder);
    gate.pageMs = 82;
    await page.waitForTimeout(300);
    assert.deepEqual([await count(question), await count("Live answer in progress")], [1, 1], "older messages came in during the request");
    // The answer grows below, and the view stays where the owner reads.
    const reading = await state(page);
    assert.ok(reading.fromBottom > 1000, `the view is away from the newest message: ${reading.fromBottom}`);
    await page.waitForTimeout(500);
    const stillReading = await state(page);
    assert.equal(stillReading.inView.id, reading.inView.id, "the same message is in view while the answer grows");
    assert.ok(Math.abs(stillReading.inView.top - reading.inView.top) <= 2, "the view does not move while the answer grows");
    for (const ws of gate.sockets) ws.terminate();
    await page.getByText("The connection to your box dropped. Connecting again.").waitFor();
    await page.getByText("The connection to your box dropped. Connecting again.").waitFor({ state: "detached", timeout: 15000 });
    await page.waitForTimeout(400);
    assert.deepEqual([await count(question), await count("Live answer in progress")], [1, 1], "the connection came back during the request");
    // The request ends, and the window reads the newest rows. The message in view stays where it is.
    const beforeEnd = await state(page);
    gate.turn.finish();
    await page.getByText(`Finished answer for ${name}`).waitFor();
    await page.waitForTimeout(600);
    const afterEnd = await state(page);
    assert.deepEqual([await count(question), await count(`Finished answer for ${name}`), await count("Live answer in progress")], [1, 1, 0], "the request ended: the saved rows");
    assert.equal(afterEnd.inView.id, beforeEnd.inView.id, "the same message is in view when the request ends");
    assert.ok(Math.abs(afterEnd.inView.top - beforeEnd.inView.top) <= 2, "no jump of the view when the request ends");
    assert.equal(await page.getByText("What can I do for you?").count(), 0);
    assert.ok(afterEnd.messages > beforeOlder, "the older messages are still loaded");

    // 8. A fast switch: the owner clicks a chat and then another chat before the first one arrives. The
    // messages of the first chat do not show in the second one.
    await page.reload();
    await page.getByText("What can I do for you?").waitFor();
    gate.pageMs = 700;
    await openChatRow(page, "Freight calculator", phone);
    await page.getByText("Loading this chat").waitFor();
    gate.pageMs = 82;
    await openChatRow(page, "Dentist search", phone);
    await page.getByText("Question 7:").first().waitFor();
    await page.waitForTimeout(1200);
    assert.equal(await count("Question 7:"), 1);
    assert.equal(await count("Answer 572."), 0, "the late answer of the first chat is dropped");

    // 9. A chat that the tab keeps shows at once, and what changed on the box since shows after the read.
    await openChatRow(page, "Freight calculator", phone);
    await page.getByText(`Finished answer for ${name}`).waitFor();
    await openChatRow(page, "Dentist search", phone);
    await page.getByText("Question 7:").first().waitFor();
    const next = chats[LONG].rows.at(-1).row_id + 1;
    chats[LONG].rows.push({ role: "user", row_id: next, timestamp: Date.now() / 1000, text: `Sent from the phone, seen by ${name}` });
    gate.pageMs = 500;
    await openChatRow(page, "Freight calculator", phone);
    // The box answers after 500 ms and more, so messages within 300 ms are from the memory of the tab.
    await page.getByText(`Finished answer for ${name}`).first().waitFor({ timeout: 300 });
    assert.equal((await page.evaluate(() => window.__seen)).loadingState, false);
    await page.getByText(`Sent from the phone, seen by ${name}`).waitFor();
    gate.pageMs = 82;

    // 10. The owner opens a chat while a request of it runs (sent from another window). The saved messages
    // show, the window shows that the companion works, and the new words show as they come.
    await page.reload();
    await page.getByText("What can I do for you?").waitFor();
    startTurn(LONG, `Live question from another window, ${name}`);
    await openChatRow(page, "Freight calculator", phone);
    await page.getByText(`Live question from another window, ${name}`).waitFor();
    await page.getByRole("button", { name: /^Stop/ }).waitFor();
    await page.getByText(/more more/).first().waitFor();
    assert.equal(await count(`Sent from the phone, seen by ${name}`), 1);
    gate.turn.finish();
    await page.getByText(`Finished answer for another window, ${name}`).waitFor();
    await page.waitForTimeout(500);
    assert.equal(await count(`Finished answer for another window, ${name}`), 1, "the answer shows once after the request");

    // 11. The connection drops while a chat loads. The window says so, connects again, and loads the chat.
    await page.reload();
    await page.getByText("What can I do for you?").waitFor();
    gate.pageMs = 1500;
    await openChatRow(page, "Freight calculator", phone);
    await page.getByText("Loading this chat").waitFor();
    for (const ws of gate.sockets) ws.terminate();
    await page.getByText("The connection to your box dropped. Connecting again.").waitFor();
    gate.pageMs = 82;
    await page.locator("[data-message-id]").first().waitFor({ timeout: 15000 });
    await page.getByText("The connection to your box dropped. Connecting again.").waitFor({ state: "detached", timeout: 15000 });
    assert.equal(await page.getByText("This chat did not load.").count(), 0, "the chat loaded after the connection came back");
    assert.equal(await page.getByText("What can I do for you?").count(), 0);

    // 12. The chat list does not load. The window says so and offers to try again.
    gate.failList = true;
    await page.reload();
    if (phone) {
      await page.getByText("What can I do for you?").waitFor();
      await page.getByRole("button", { name: "Past chats" }).click();
    }
    const listFailed = page.getByRole("alert").filter({ hasText: "The chat list did not load." });
    await listFailed.waitFor();
    await shot("list-did-not-load");
    gate.failList = false;
    const retryList = listFailed.getByRole("button", { name: "Try again" });
    if (phone) assert.ok((await retryList.boundingBox()).height >= 44, "Try again of the list is a tap target");
    await retryList.click();
    await page.getByText("Freight calculator", { exact: true }).first().waitFor();
    assert.equal(await listFailed.count(), 0);
    if (phone) await page.getByRole("button", { name: "Close the list" }).click();

    // 13. The storage of the browser has no words of a chat.
    const stored = await page.evaluate(async () => {
      const keys = (s) => Object.keys(s).map((k) => `${k}=${s.getItem(k)}`).join("\n");
      const dbs = indexedDB.databases ? await indexedDB.databases() : [];
      return { local: keys(localStorage), session: keys(sessionStorage), dbs: dbs.map((d) => d.name) };
    });
    assert.doesNotMatch(stored.local + stored.session, /Question \d+|Answer \d+|Carrier/, "no chat text in the storage of the browser");
    assert.deepEqual(stored.dbs, [], "no database in the browser");

    results[name] = { firstMessageMs: Math.round(seen.firstMessageMs), messagesOnOpen: opened.messages, olderPagesMeasured: loads, worstShiftPx: worstShift, allMessages: top.messages };
    assert.deepEqual(errors, [], "no error in the page");
    await ctx.close();
  }
}

const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";

if (!flag("--no-build")) build();
if (shots) fs.mkdirSync(shots, { recursive: true });
const { server, logs, url } = await serve(Number(value("--port") ?? 0));
if (flag("--serve")) {
  console.log(`check-jchat-history-browser: serving ${url} (Ctrl+C stops it)`);
} else {
  const browser = await chromium.launch({ executablePath: resolveChromiumBin() ?? undefined, headless: true });
  const results = {};
  try {
    const phone = { viewport: { width: 375, height: 812 }, userAgent: IPHONE_UA, isMobile: true, hasTouch: true, deviceScaleFactor: 2 };
    const passes = [
      ["desktop", { viewport: { width: 1280, height: 800 } }, {}],
      ["phone", phone, { phone: true }],
      ["phone-no-scroll-anchoring", phone, { phone: true, noAnchoring: true }],
    ];
    for (const [name, context, options] of passes) {
      try {
        await checkSize(browser, url, name, context, results, options);
      } catch (error) {
        const pages = browser.contexts().flatMap((ctx) => ctx.pages());
        if (shots && pages[0]) await pages[0].screenshot({ path: path.join(shots, `failed-${name}.png`) });
        console.error(`check-jchat-history-browser: failed in pass "${name}"`);
        throw error;
      }
    }
  } finally {
    await browser.close();
    server.close();
    for (const ws of gate.sockets) ws.terminate();
  }
  const opens = logs.filter((line) => line.includes("] open:"));
  console.log(JSON.stringify({ ...results, relayOpenLog: opens[0] }, null, 2));
  console.log("check-jchat-history-browser: all ok");
  process.exit(0);
}
