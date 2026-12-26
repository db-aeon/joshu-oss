#!/usr/bin/env npx tsx
/**
 * Tests the Office app with its Office panel in a real browser and a real office editor (change
 * office-companion-edits). The test sends the tool calls that plugin joshu-office sends, and it
 * stands in for the jChat relay, so it needs no model. It needs the container that
 * scripts/office-dev-server.mjs describes, Google Chrome, and `npm run build:office-app`.
 *
 * Usage: JOSHU_OFFICE_JWT_SECRET=<secret of the container> npm run test:office-panel [-- <name>]
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";
import { SAMPLES, startOfficeDev } from "./office-dev-server.mjs";

const only = process.argv.slice(2);
const dev = await startOfficeDev({ port: Number(process.env.OFFICE_DEV_PORT ?? 3046) });
const browser = await chromium.launch({ channel: "chrome", headless: !process.env.HEADED });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const abs = (file) => path.join(dev.desktop, file);
/** A new change time gives a new document key, so that the office editor does not go on with a session of an earlier run. */
const reset = (type, file) => {
  fs.copyFileSync(path.join(SAMPLES, `sample.${type}`), abs(file));
  fs.utimesSync(abs(file), new Date(), new Date());
};
const part = (file, name) => execFileSync("unzip", ["-p", abs(file), name], { encoding: "utf8" });
const until = async (what, check, ms = 15_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await check()) return;
  assert.fail(`timeout: ${what}`);
};

const records = path.join(dev.home, "state", "office", "suggestions");
const recordOf = (file) => fs.readdirSync(records).map((n) => JSON.parse(fs.readFileSync(path.join(records, n), "utf8"))).find((r) => path.basename(r.file) === file);

let contexts = [];
async function context(options = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, ...options });
  contexts.push(ctx);
  return ctx;
}

/** Opens a file as a double click does. `ready: false` does not wait for the office bridge. */
async function open(ctx, file, { ready = true, relay = {} } = {}) {
  const page = await ctx.newPage();
  // The jChat relay: `frames` has the requests of the panel, and `emit` sends an event to it.
  const frames = [];
  let emit;
  if (!process.env.OFFICE_DEV_API) {
    await page.routeWebSocket("**/joshu/api/jchat/ws", (ws) => {
      emit = (event) => ws.send(JSON.stringify(event));
      ws.onMessage(async (data) => {
        const frame = JSON.parse(data);
        frames.push(frame);
        // An answer of the test can be a promise, for a relay that needs some time.
        const result = (await relay[frame.op]?.(frame)) ?? (frame.op === "find" ? { sessionId: null } : { sessionId: "chat-1" });
        ws.send(JSON.stringify({ id: frame.id, ok: true, result }));
      });
      emit({ event: "relay.ready" });
    });
  }
  let panel;
  page.on("request", (r) => (panel = /events\?.*panel=([a-z0-9]+)/.exec(r.url())?.[1] ?? panel));
  page.on("pageerror", (e) => /joshu|office-app/.test(e.stack ?? "") && console.error(`page error: ${e.stack}`));
  await page.goto(`${dev.origin}/office-app/index.html#root=desktop&path=${encodeURIComponent(file)}`);
  /** The answer of a tool. A read has to work, or the test stops with the error. */
  const tool = async (name, args = {}) => {
    const res = await fetch(`${dev.origin}/joshu/api/office/tool`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ panel, tool: name, args }),
    });
    return res.json();
  };
  if (ready) await until("the companion can read the file", async () => panel && (await tool("read")).ok, 40_000);
  return {
    page, tool, frames,
    emit: (event) => emit(event),
    sent: () => frames.filter((f) => f.op === "send"),
    suggest: async (...changes) => {
      const r = await tool("suggest", { changes: changes.map((c) => ({ reason: "A reason.", ...c })) });
      assert.ok(r.ok, `${JSON.stringify(r.results ?? r)} in ${JSON.stringify(await tool("read"))}`);
      return r;
    },
    cards: page.locator("#panel li[data-state]"),
    rows: page.locator("#panel button[data-state]"),
    decided: (state) => page.locator(`#panel button[data-state="${state}"]`),
    /** Closes the window and waits until the office editor handed the file to the box. */
    async close(saved = file) {
      const before = fs.existsSync(abs(saved)) ? fs.statSync(abs(saved)).mtimeMs : 0;
      await page.close();
      await until(`${saved} is saved`, () => fs.existsSync(abs(saved)) && fs.statSync(abs(saved)).mtimeMs !== before, 30_000);
    },
  };
}
const place = (card) => card.getByTitle("Show the place in the file");
const button = (scope, name) => scope.getByRole("button", { name, exact: true });

const tests = {};

// R1: the panel is next to the file, stays hidden when the owner hid it, and is only for three file types.
tests.layout = async () => {
  reset("docx", "brief.docx");
  fs.writeFileSync(abs("list.csv"), "a,b\n1,2\n");
  fs.writeFileSync(abs("notes.md"), "# Notes\n");
  const ctx = await context();
  let w = await open(ctx, "brief.docx");
  for (const width of [1440, 1024]) {
    await w.page.setViewportSize({ width, height: 900 });
    const doc = await w.page.locator("#document").boundingBox();
    const panel = await w.page.locator("#panel").boundingBox();
    assert.ok(doc.x === 0 && doc.x + doc.width <= panel.x, "the panel does not cover the document");
    assert.ok(panel.x + panel.width <= width && panel.width >= 280 && doc.width > 600, JSON.stringify({ width, doc, panel }));
  }
  await w.page.getByRole("button", { name: "Hide the panel" }).click();
  assert.equal(await w.page.locator("#panel").isVisible(), false);
  await w.page.close();
  w = await open(ctx, "brief.docx");
  assert.equal(await w.page.locator("#panel").isVisible(), false, "the panel stays hidden for the next file");
  await w.page.locator("#show-panel").click();
  assert.equal(await w.page.locator("#panel").isVisible(), true);
  await w.page.close();
  for (const file of ["list.csv", "notes.md"]) {
    w = await open(ctx, file, { ready: false });
    await w.page.waitForSelector("#document iframe");
    await sleep(1500);
    assert.equal(await w.page.locator("#panel").isVisible(), false, `${file} has no panel`);
    assert.equal(await w.page.locator("#show-panel").isVisible(), false);
    await w.page.close();
  }
  const phone = await context({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148", viewport: { width: 390, height: 800 } });
  w = await open(phone, "brief.docx", { ready: false });
  await w.page.waitForSelector("#document iframe");
  await sleep(1500);
  assert.equal(await w.page.locator("#panel").isVisible(), false, "a phone has no panel");
};

// R6, R7, R9, R11: the cards of an Excel file.
tests.excel = async () => {
  reset("xlsx", "budget.xlsx");
  const ctx = await context();
  const w = await open(ctx, "budget.xlsx");
  await w.suggest({ place: "Budget!B5", old: "=SUM(B2:B3)", new: "=SUM(B2:B4)" }, { place: "Budget!D4", new: "=C4-B4" });
  const total = w.cards.filter({ hasText: "Budget, B5" });
  await total.getByText("$36,000 becomes $50,000").waitFor({ timeout: 20_000 });
  for (const text of ["=SUM(B2:B3)", "=SUM(B2:B4)", "A reason."]) assert.ok(await total.getByText(text, { exact: true }).isVisible(), text);
  await button(total, "Approve").click();
  await w.decided("approved").waitFor();
  assert.match((await w.tool("read")).content, /B5: =SUM\(B2:B4\) \[\$50,000\]/);

  // A new suggestion for the same cell replaces the open one.
  const again = await w.suggest({ place: "Budget!D4", new: "=B4-C4" });
  assert.equal(again.replaced_open_suggestions, 1);
  await until("one card for D4", async () => (await w.cards.count()) === 1 && (await w.cards.getByText("=B4-C4").count()) === 1);

  // The owner changes the cell, and Approve does not overwrite it. "Ask again" sends a message.
  const frame = w.page.frames().find((f) => /spreadsheeteditor/.test(f.url()));
  await place(w.cards).click();
  await sleep(400);
  await frame.locator("#editor_sdk").click({ position: { x: 415, y: 95 } });
  await w.page.keyboard.type("25");
  await button(w.cards, "Approve").click();
  await w.cards.getByText(/D4 changed after the suggestion/).waitFor();
  assert.match((await w.tool("read")).content, /D4: 25/);
  await button(w.cards, "Ask again").click();
  await until("the message", () => w.sent().length === 1);
  const [asked] = w.sent();
  assert.match(asked.text, /new suggestion at Budget, D4/);
  assert.equal(asked.app.state.fileType, "xlsx");
  await until("the refused card goes away", async () => (await w.cards.count()) === 0);

  // Approve all.
  await w.suggest({ place: "Budget!E2:E5", new: "=D2/B2" }, { place: "Notes!A2", new: "Checked" });
  assert.ok(await w.cards.getByText("E5: =D5/B5").isVisible());
  await button(w.page, "Approve all").click();
  await until("both are approved", async () => (await w.cards.count()) === 0 && (await w.decided("approved").count()) >= 2);
  await w.cards.first().waitFor({ state: "detached" });
  await w.rows.filter({ hasText: "Notes, A2" }).click();
  await until("the sheet Notes is open", async () => (await w.tool("read")).sheet === "Notes");
  if (process.env.SHOTS) await w.page.screenshot({ path: path.join(process.env.SHOTS, "excel.png") });
};

// R5, R7, R10: the cards of a Word file, the buttons of the editor, and a close right after a decision.
tests.word = async () => {
  reset("docx", "brief.docx");
  const ctx = await context();
  let w = await open(ctx, "brief.docx");
  await w.suggest(
    { place: "2", old: "by the end of the third quarter", new: "by September 30" },
    { place: "4", old: "It is important to note that the budget", new: "The budget" },
    { place: "4", new: "Parking is free for the first two months, and after that each place costs the same as it did at the old office." },
    { place: "15", old: "the provider", new: "our provider" },
  );
  assert.equal(await w.cards.count(), 4);
  await button(w.cards.filter({ hasText: "It is important" }), "Deny").click();
  await w.decided("denied").waitFor();

  // The owner accepts one in the document.
  await place(w.cards.filter({ hasText: "Parking" })).click();
  await sleep(500);
  await w.page.evaluate(() => {
    const editor = [...document.querySelectorAll("iframe")].map((f) => f.contentWindow).find((x) => x.Asc?.editor);
    editor.Asc.editor.asc_AcceptChangesBySelection(false);
  });
  await w.decided("approved").waitFor({ timeout: 8_000 });
  assert.equal(await w.cards.count(), 2);
  const parking = () => recordOf("brief.docx").suggestions.find((s) => s.new.startsWith("Parking"));
  await until("the box has the choice from the document at once", () => parking().decision === "approved", 2_000);

  // A long text in the row of a decided suggestion does not make the list wider than the panel.
  for (const width of [1440, 1024]) {
    await w.page.setViewportSize({ width, height: 900 });
    const cut = await w.page.evaluate(() => {
      const panel = document.getElementById("panel").getBoundingClientRect();
      const list = document.querySelector('section[aria-label="Suggestions"]');
      return [list, ...list.querySelectorAll("li, button, h2")]
        .map((e) => ({ what: e.tagName, text: e.textContent.slice(0, 30), box: e.getBoundingClientRect() }))
        .filter(({ box }) => box.left < panel.left || box.right > panel.right)
        .map(({ what, text }) => `${what} ${text}`);
    });
    if (process.env.SHOTS) await w.page.screenshot({ path: `${process.env.SHOTS}/wide-${width}.png` });
    assert.deepEqual(cut, [], `parts outside the panel at ${width}`);
  }
  await w.page.setViewportSize({ width: 1440, height: 900 });

  // The file comes to the box after a decision, also while it stays open.
  const before = fs.statSync(abs("brief.docx")).mtimeMs;
  await button(w.cards.filter({ hasText: "our provider" }), "Approve").click();
  await until("a save without a close", () => fs.statSync(abs("brief.docx")).mtimeMs !== before, 20_000);

  // Approve, and close at once.
  await button(w.cards.filter({ hasText: "September 30" }), "Approve").click();
  await w.page.close();
  await sleep(6_000);
  w = await open(ctx, "brief.docx");
  await until("the decision is in the file", async () => /by September 30/.test((await w.tool("read")).content) && (await w.cards.count()) === 0);
  await sleep(1_500);
  await w.close();
  const xml = part("brief.docx", "word/document.xml");
  assert.match(xml, /September 30/);
  assert.match(xml, /Parking is free/);
  const rest = [...xml.matchAll(/<w:(ins|del) |JoshuChange_/g)].map((m) => xml.slice(Math.max(0, m.index - 120), m.index + 240));
  assert.deepEqual(rest, [], "no trace of a decided suggestion");
  assert.deepEqual(fs.readdirSync(dev.desktop).filter((n) => /your version/.test(n)), [], "no owner copy without another writer");
};

// The setting "Changes in Office": the menus of Approve and Deny, changes without a click, and Undo.
tests.setting = async () => {
  const ctx = await context();
  reset("docx", "setting.docx");
  reset("xlsx", "setting.xlsx");
  const w = await open(ctx, "setting.docx");
  const text = async (x) => (await x.tool("read", { formats: true })).content;
  await w.suggest({ place: "4", old: "The total budget", format: { bold: true, color: "#C00000" } }, { place: "15", old: "the provider", new: "our provider" });
  const look = w.cards.filter({ hasText: "#C00000" });
  if (process.env.SHOTS) await w.page.screenshot({ path: path.join(process.env.SHOTS, "format.png") });
  await button(look, "More choices for Approve").click();
  if (process.env.SHOTS) await w.page.screenshot({ path: path.join(process.env.SHOTS, "menu.png") });
  await w.page.getByRole("menuitem", { name: "Approve and don't ask again" }).click();
  await w.decided("approved").waitFor();
  assert.match(await text(w), /"The total budget" bold/);
  assert.equal(await w.cards.count(), 1, "the other suggestion waits for the owner");
  const notice = (x) => x.page.locator("#panel").getByText("makes changes without asking");
  await notice(w).waitFor();

  // Another file: the change is in the file without a click, the tool says so, and Undo puts the old version back.
  const x = await open(ctx, "setting.xlsx");
  await notice(x).waitFor();
  const made = await x.suggest({ place: "Budget!B5", old: "=SUM(B2:B3)", new: "=SUM(B2:B4)" }, { place: "Budget!B2:B4", format: { number_format: "0.00" } });
  assert.deepEqual(made.results.map((r) => r.made), [true, true]);
  assert.match(made.note, /in the file now/);
  assert.match(await text(x), /B5: =SUM\(B2:B4\)/);
  assert.equal(await x.cards.count(), 0);
  await x.page.locator("#panel").getByText("Changed", { exact: true }).nth(1).waitFor();
  if (process.env.SHOTS) await x.page.screenshot({ path: path.join(process.env.SHOTS, "changed.png") });
  await button(x.page, "Undo the change at Budget, B5").click();
  await x.decided("undone").waitFor();
  assert.match(await text(x), /B5: =SUM\(B2:B3\)/);
  assert.match(await text(x), /B2: 9000 \[9000\.00\]/, "the other change stays");

  // The owner changed the place after that: Undo leaves it alone and says why. A close in between does not matter.
  const frame = x.page.frames().find((f) => /spreadsheeteditor/.test(f.url()));
  await x.suggest({ place: "Budget!D4", new: "=C4-B4" });
  await x.rows.filter({ hasText: "Budget, D4" }).click();
  await sleep(400);
  await frame.locator("#editor_sdk").click({ position: { x: 415, y: 95 } });
  await x.page.keyboard.type("25");
  await x.page.keyboard.press("Enter");
  await button(x.page, "Undo the change at Budget, D4").click();
  await x.page.getByText(/changed after that/).waitFor();
  assert.match(await text(x), /D4: 25/);
  await x.close();
  const again = await open(ctx, "setting.xlsx");
  await again.page.locator("#panel summary").click();
  await button(again.page, "Undo the change at Budget, B2:B4").click();
  await until("the old number format", async () => !/9000\.00/.test(await text(again)));

  // Deny and don't ask again: no more suggestions, and the owner can turn it back on in the panel.
  await button(w.cards, "More choices for Deny").click();
  await w.page.getByRole("menuitem", { name: "Deny and don't ask again" }).click();
  await w.decided("denied").waitFor();
  await again.page.getByText("doesn't suggest changes").waitFor();
  const refused = await again.tool("suggest", { changes: [{ place: "Budget!D4", new: "1", reason: "" }] });
  assert.match(refused.error, /Safety app/);
  if (process.env.SHOTS) await again.page.screenshot({ path: path.join(process.env.SHOTS, "off.png") });
  await button(again.page, "Ask me each time").click();
  await w.page.getByText("doesn't suggest changes").waitFor({ state: "detached" });
  await again.suggest({ place: "Budget!D4", new: "1" });
  assert.equal(await again.cards.count(), 1);
};

// The editor drops a save while it is busy. The panel asks again, so the decision still comes to the box.
tests.busy = async () => {
  reset("docx", "brief.docx");
  const w = await open(await context(), "brief.docx");
  await w.page.evaluate(() => {
    const { editor } = [...document.querySelectorAll("iframe")].map((f) => f.contentWindow).find((x) => x.Asc?.editor).Asc;
    const real = editor.asc_Save;
    window.refused = 0;
    editor.asc_Save = function (auto, idle) {
      if (auto || window.refused === 2) {
        delete editor.isDocumentModified;
        return real.call(this, auto, idle);
      }
      window.refused++;
      editor.isDocumentModified = () => true;
      return false;
    };
  });
  await w.suggest({ place: "15", old: "the provider", new: "our provider" });
  const before = fs.statSync(abs("brief.docx")).mtimeMs;
  await button(w.cards.filter({ hasText: "our provider" }), "Approve").click();
  await until("a save after two refused ones", () => fs.statSync(abs("brief.docx")).mtimeMs !== before);
  assert.equal(await w.page.evaluate(() => window.refused), 2);
  await w.close();
};

// R10: open suggestions stay after a close and a rename. R2 and R4: the selection.
tests.powerpoint = async () => {
  reset("pptx", "plan.pptx");
  let w = await open(await context(), "plan.pptx");
  await w.suggest({ place: "1.2", old: "$48,000", new: "$50,000" }, { place: "2.1", old: "and and", new: "and" });
  await button(w.cards.filter({ hasText: "and and" }), "Approve").click();
  await w.decided("approved").waitFor();
  await until("a save without a close", () => !/and and/.test(part("plan.pptx", "ppt/slides/slide2.xml")), 20_000);
  assert.doesNotMatch(part("plan.pptx", "ppt/slides/slide1.xml"), /50,000/, "an open suggestion is not in the saved file");
  // The last save comes some seconds after the close. A rename before it would bring the old name back.
  await w.close();
  fs.renameSync(abs("plan.pptx"), abs("plan 2027.pptx"));
  w = await open(await context(), "plan 2027.pptx");
  await w.cards.filter({ hasText: "$50,000" }).waitFor();
  await button(w.cards, "Approve").click();
  await w.decided("approved").first().waitFor();
  assert.match((await w.tool("read")).content, /\$50,000/);
};

tests.selection = async () => {
  reset("docx", "brief.docx");
  const w = await open(await context(), "brief.docx");
  const frame = w.page.frames().find((f) => /documenteditor/.test(f.url()));
  // Three clicks in the second paragraph select it.
  await frame.locator("#editor_sdk").click({ position: { x: 400, y: 215 }, clickCount: 3 });
  await sleep(400);
  const field = w.page.locator("#panel textarea");
  await field.click();
  await w.page.getByText('Selected: "The team will move to the new office by..."').waitFor();
  await field.fill("Make this shorter");
  const sent = Date.now();
  await field.press("Enter");
  await w.page.locator("#panel").getByText("Working…").waitFor({ timeout: 1_000 });
  assert.ok(Date.now() - sent < 1_000, "the panel shows within one second that the companion works");
  await until("the message", () => w.sent().length === 1);
  const { text, app } = w.sent()[0];
  assert.equal(text, "Make this shorter", "the state of the file is not in the message");
  assert.deepEqual([app.id, app.label], ["office-app", "brief.docx"]);
  const gui = app.state;
  assert.match(gui.selection.text, /^The team will move/);
  assert.equal(gui.selection.places.length, 1);

  // The companion can change only the selection. The owner can edit and select something else meanwhile.
  await frame.locator("#editor_sdk").click({ position: { x: 400, y: 300 } });
  w.emit({ event: "tool.start", sessionId: "chat-1", payload: { tool_id: "s1", name: "office_suggest" } });
  await w.page.getByText("Making suggestions").waitFor();
  const limited = await w.tool("suggest", { about_selection: true, changes: [{ place: gui.selection.places[0], old: "The team will move", new: "We move", reason: "" }, { place: "4", old: "The total budget", new: "The budget", reason: "" }] });
  assert.deepEqual(limited.results.map((r) => r.made), [true, false]);
  if (process.env.SHOTS) await w.page.screenshot({ path: path.join(process.env.SHOTS, "working.png") });
  w.emit({ event: "message.complete", sessionId: "chat-1", payload: { status: "error", error: "The model did not answer." } });
  await w.page.getByText("The model did not answer.").waitFor();
};

// R17: the last chat of the file comes back, the owner can stop, and a new chat starts empty.
tests.chat = async () => {
  reset("docx", "brief.docx");
  const rows = [{ row_id: 1, role: "user", text: "Is parking free?" }, { row_id: 2, role: "assistant", text: "Yes, parking is free." }];
  // The relay opens a chat with its newest page of rows (change jchat-fast-open). The open waits here, so
  // the test sees what the panel shows before the messages: a loading state, and never the screen of a
  // new chat.
  let answerOpen;
  const opened = new Promise((resolve) => (answerOpen = resolve));
  const relay = {
    find: () => ({ sessionId: "chat-9" }),
    open: () => opened.then(() => ({ sessionId: "chat-9", running: false, generation: 0, rows, nextCursor: null })),
  };
  const w = await open(await context({ colorScheme: "dark" }), "brief.docx", { relay });
  await w.page.getByText("Loading this chat").waitFor();
  assert.equal(await w.page.getByText("You approve each change.").count(), 0, "no screen of a new chat while the chat loads");
  if (process.env.SHOTS) await w.page.screenshot({ path: path.join(process.env.SHOTS, "chat-loading.png") });
  answerOpen();
  await w.page.getByText("Yes, parking is free.").waitFor();
  assert.equal(await w.page.getByText("Loading this chat").count(), 0);
  assert.equal(await w.page.getByText("You approve each change.").count(), 0);
  assert.deepEqual(w.frames[0].app, { id: "office-app", scope: "desktop:brief.docx" });
  assert.equal(await w.page.evaluate(() => document.documentElement.dataset.theme), "dark");
  const field = w.page.locator("#panel textarea");
  await field.fill("Fix the spelling");
  await field.press("Enter");
  await until("the message", () => w.sent().length === 1);
  assert.equal(w.sent()[0].sessionId, "chat-9");
  if (process.env.SHOTS) await w.page.screenshot({ path: path.join(process.env.SHOTS, "chat-dark.png") });
  await w.page.locator("#panel").getByRole("button", { name: /stop/i }).click();
  await until("the stop", () => w.frames.some((f) => f.op === "stop" && f.sessionId === "chat-9"));
  w.emit({ event: "message.complete", sessionId: "chat-9", payload: { status: "interrupted" } });
  await w.page.getByRole("button", { name: "New chat" }).click();
  await w.page.getByText("Yes, parking is free.").waitFor({ state: "detached" });
  await sleep(600); // a late transcript does not bring the old chat back
  assert.equal(await w.page.getByText("Yes, parking is free.").count(), 0);
  await w.page.getByText("You approve each change.").waitFor();
  await field.fill("Hello");
  await field.press("Enter");
  await until("the first message of the new chat", () => w.sent().length === 2);
  assert.equal(w.sent()[1].sessionId, undefined);
  await w.page.setViewportSize({ width: 1024, height: 700 });
  await w.suggest({ place: "2", old: "by the end of the third quarter", new: "by September 30" }, { place: "15", old: "the provider", new: "our provider" });
  if (process.env.SHOTS) await w.page.screenshot({ path: path.join(process.env.SHOTS, "chat-small.png") });
};

// R10: the owner opens a file again while the office editor still closes and saves the last session.
tests.reopen = async () => {
  await Promise.all([0, 1_000, 2_500, 4_000, 5_000, 5_500, 6_000, 7_000].map(async (wait) => {
    const file = `brief ${wait}.docx`;
    // A browser keeps at most six connections to a server over HTTP/1, and each window has an event stream.
    const ctx = await context();
    reset("docx", file);
    let w = await open(ctx, file);
    await w.suggest({ place: "2", old: "by the end of the third quarter", new: "by September 30" });
    await button(w.cards, "Approve").click();
    await w.page.close();
    await sleep(wait);
    w = await open(ctx, file);
    await until(`the decision is in the file after ${wait} ms`, async () => /by September 30/.test((await w.tool("read")).content) && (await w.cards.count()) === 0, 30_000);
    // The box gets the state only after the office editor sent the change, so nothing is lost from here on.
    await until(`the record is final after ${wait} ms`, () => recordOf(file).suggestions.every((s) => s.state === "approved"), 30_000);
    await w.page.close();
    await until(`the saved file has the decision after ${wait} ms`, () => /September 30/.test(part(file, "word/document.xml")), 30_000);
  }));
  await sleep(8_000);
  assert.deepEqual(fs.readdirSync(dev.desktop).filter((n) => /your version/.test(n)), [], "no owner copy without another writer");
};

// R15: the panel reads the document while the owner types, and no key and no place gets lost.
tests.typing = async () => {
  reset("docx", "typing.docx");
  const w = await open(await context(), "typing.docx");
  await w.suggest({ place: "15", old: "the provider", new: "our provider" });
  const frame = w.page.frames().find((f) => /documenteditor/.test(f.url()));
  await frame.locator("#editor_sdk").click({ position: { x: 300, y: 215 } });
  await w.page.keyboard.press("End");
  const typed = " The quick brown fox packs a box with five dozen liquor jugs and walks to the new office.";
  const typing = w.page.keyboard.type(typed, { delay: 80 });
  await Promise.all([typing, (async () => { for (let i = 0; i < 12; i++) { await w.tool("read"); await sleep(400); } })()]);
  await sleep(300);
  const { content } = await w.tool("read");
  assert.ok(content.includes(typed), content.slice(0, 500));
  assert.equal(await w.cards.count(), 1);
};

// R14: another writer. The notice shows for all five file types, also without a panel.
tests.writer = async () => {
  reset("xlsx", "shared.xlsx");
  const w = await open(await context(), "shared.xlsx");
  await w.suggest({ place: "Budget!A2", new: "Moving company" });
  const other = fs.readFileSync(path.join(SAMPLES, "sample.xlsx"));
  fs.writeFileSync(abs("shared.xlsx"), Buffer.concat([other, Buffer.from("")]));
  // The same bytes are no other version.
  await sleep(6_000);
  assert.equal(await w.page.locator("#notice").isVisible(), false);
  fs.copyFileSync(abs("plan 2027.pptx"), abs("shared.xlsx"));
  await w.page.locator("#notice", { hasText: "shared (your version).xlsx" }).waitFor({ timeout: 15_000 });
  await button(w.cards, "Approve").click();
  await w.decided("approved").waitFor();
  await until("the owner copy", () => fs.existsSync(abs("shared (your version).xlsx")), 25_000);
  assert.deepEqual(fs.readFileSync(abs("shared.xlsx")), fs.readFileSync(abs("plan 2027.pptx")), "the version of the other writer stays");
  assert.match(part("shared (your version).xlsx", "xl/sharedStrings.xml"), /Moving company/);

  // The notice is the same for each file type that the Office app opens.
  for (const type of ["docx", "pptx", "csv", "md"]) {
    const file = `others.${type}`;
    if (type.length === 4) reset(type, file);
    else fs.writeFileSync(abs(file), type === "csv" ? "a,b\n1,2\n" : "# Notes\n");
    const x = await open(await context(), file, { ready: false });
    await x.page.waitForSelector("#document iframe");
    await sleep(2_000);
    fs.writeFileSync(abs(file), "from the worker\n");
    await x.page.locator("#notice", { hasText: `others (your version).${type}` }).waitFor({ timeout: 15_000 });
    await x.page.close();
  }
};

// The Office start page (change office-new-files): the list, the search, the keyboard, the widths, a phone, and a new file.
tests.start = async () => {
  const keep = fs.mkdtempSync(path.join(dev.home, "keep-"));
  // The office editor hands over the last files of the tests before this one some seconds after their windows closed.
  if (only.length !== 1) await sleep(15_000);
  for (const name of fs.readdirSync(dev.desktop)) fs.renameSync(abs(name), path.join(keep, name));
  const show = async (options) => {
    const page = await (await context(options)).newPage();
    await page.goto(`${dev.origin}/office-app/index.html`);
    await page.locator("#start .find").waitFor();
    return page;
  };
  const rows = (page) => page.locator("#start .file");
  const PHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148";

  // An empty Desktop.
  let page = await show();
  await page.getByText("is on your Desktop yet").waitFor();
  assert.equal(await page.locator("#start .kinds button").count(), 3);

  // 450 files: the rest comes at the end of the list, and each file is there one time.
  const types = ["docx", "xlsx", "pptx"];
  for (let i = 0; i < 450; i++) {
    const file = abs(`file ${String(i).padStart(3, "0")}.${types[i % 3]}`);
    fs.writeFileSync(file, "x");
    fs.utimesSync(file, new Date(), new Date(Date.now() - i * 60_000));
  }
  await sleep(10_500); // the routes keep the list for 10 seconds
  await page.close();
  page = await show();
  await until("the first page", async () => (await rows(page).count()) === 200);
  assert.match(await rows(page).first().innerText(), /file 000\.docx/);
  await until("all files", async () => {
    await page.locator("#start").evaluate((el) => el.scrollTo(0, el.scrollHeight));
    return (await rows(page).count()) === 450;
  });
  assert.equal(new Set(await page.locator("#start .file .name").allInnerTexts()).size, 450);
  assert.ok((await page.locator("#start .find").boundingBox()).y === 0, "the search stays in view");

  // Search and kind together. A slow answer to an earlier search does not replace the last one.
  await page.route("**/api/office/files?q=file+4", async (route) => {
    await sleep(1_000);
    await route.continue().catch(() => undefined);
  });
  const search = page.getByPlaceholder("Search by name");
  await search.fill("file 4");
  await sleep(300);
  await search.fill("FILE 01");
  await until("ten files", async () => (await rows(page).count()) === 10);
  await page.getByRole("radio", { name: "Spreadsheets" }).check();
  await until("four Excel files", async () => (await rows(page).count()) === 4);
  await sleep(1_200);
  assert.equal(await rows(page).count(), 4);
  await search.fill("nothing like it");
  await page.getByText('No spreadsheet on your Desktop has "nothing like it" in its name.').waitFor();

  // The box does not answer: the page says so, and the owner tries again.
  await page.route("**/api/office/files*", (route) => route.abort());
  await search.fill("");
  await page.getByText("could not be loaded").waitFor();
  await page.unroute("**/api/office/files*");
  await button(page, "Try again").click();
  await until("the files are back", async () => (await rows(page).count()) === 150);

  // No part is wider than the window, and the keyboard reaches all parts in order.
  for (const width of [1440, 800, 390]) {
    await page.setViewportSize({ width, height: 800 });
    const wide = await page.evaluate(() => {
      const right = document.getElementById("start").clientWidth;
      return [...document.querySelectorAll("#start *")].filter((e) => e.getBoundingClientRect().right > right + 0.5).map((e) => `${e.tagName} ${e.className}`);
    });
    assert.deepEqual(wide, [], `parts outside the window at ${width}`);
  }
  await page.close();
  page = await show();
  await rows(page).first().waitFor();
  const reached = [];
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press("Tab");
    reached.push(await page.evaluate(() => document.activeElement.value || document.activeElement.innerText || document.activeElement.getAttribute("aria-label")));
  }
  assert.deepEqual(reached.slice(0, 4), ["Document", "Spreadsheet", "Presentation", "Search files by name"]);
  assert.match(reached[5], /^file 000/);

  // A phone has the files, and no new file.
  const phone = await show({ userAgent: PHONE, viewport: { width: 390, height: 800 } });
  await phone.getByText("open Office on a computer").waitFor();
  assert.equal(await phone.locator("#start .kinds").count(), 0);

  // The box cannot make the file: the buttons work again. Then one double click makes one file.
  await page.route("**/api/office/new", (route) => route.fulfill({ status: 500, json: { error: "new_file_failed" } }));
  await button(page, "Document").click();
  await page.getByText("The file could not be made. Try again.").waitFor();
  await page.unroute("**/api/office/new");
  await button(page, "Document").dblclick();
  await page.waitForFunction(() => location.hash.includes("Untitled"));
  await page.waitForSelector("#document iframe");
  assert.equal(await page.title(), "Untitled document.docx");
  assert.deepEqual(fs.readdirSync(dev.desktop).filter((n) => /^Untitled/.test(n)), ["Untitled document.docx"]);
  for (const name of fs.readdirSync(dev.desktop)) if (/^file \d/.test(name)) fs.rmSync(abs(name));
  for (const name of fs.readdirSync(keep)) fs.renameSync(path.join(keep, name), abs(name));
};

/** The file in the address of the Office app. */
const pathIn = (url) => decodeURIComponent(new URLSearchParams(url.split("#")[1]).get("path"));

/** Chooses an entry in the menu File of the office editor. */
async function fileMenu(page, entry) {
  let frame;
  await until("the office editor", async () => (frame = page.frames().find((f) => /\/main\/index/.test(f.url()))) && (await frame.getByText("File", { exact: true }).first().isVisible()), 40_000);
  await sleep(1_500);
  await frame.getByText("File", { exact: true }).first().click();
  await frame.locator(".fm-btn:visible", { hasText: entry }).first().click();
  return frame;
}

// Create New makes a file of the same kind in a new desktop window, and a phone does not have it.
tests.create = async () => {
  for (const type of ["docx", "xlsx", "pptx"]) reset(type, `open.${type}`);
  const before = new Set(fs.readdirSync(dev.desktop));
  for (const [type, name] of [["docx", "Untitled document"], ["xlsx", "Untitled spreadsheet"], ["pptx", "Untitled presentation"]]) {
    const w = await open(await context(), `open.${type}`, { ready: false });
    await w.page.evaluate(() => {
      window.opened = [];
      window.newFloatWindow = (config) => window.opened.push(config);
    });
    await fileMenu(w.page, "Create New");
    await until("a new window", () => w.page.evaluate(() => window.opened.length === 1));
    const [made] = fs.readdirSync(dev.desktop).filter((n) => n.endsWith(type) && !before.has(n));
    assert.match(made, new RegExp(`^${name}( \\d+)?\\.${type}$`));
    before.add(made);
    const [config] = await w.page.evaluate(() => window.opened);
    assert.match(config.url, /^office-app\/index\.html#root=desktop&path=/);
    assert.equal(pathIn(config.url), made);
    assert.equal(await w.page.title(), `open.${type}`, "the open file stays");
    await w.page.close();
  }
};

// Rename: the file, the address, the panel, and a second window of the file get the new name, and no edit is lost.
tests.rename = async () => {
  for (const name of ["old.docx", "Plan 2027.docx", "Plan 2027 2.docx", "taken.docx"]) fs.rmSync(abs(name), { force: true });
  reset("docx", "old.docx");
  const w = await open(await context(), "old.docx", { relay: { send: () => ({ sessionId: "chat-1" }) } });
  const other = await open(await context(), "old.docx");
  await w.suggest({ place: "15", old: "the provider", new: "our provider" });
  const rename = async (name) => {
    await fileMenu(w.page, "Rename");
    await sleep(800);
    await w.page.keyboard.press("ControlOrMeta+a");
    await w.page.keyboard.type(name);
    if (process.env.SHOTS) await w.page.screenshot({ path: path.join(process.env.SHOTS, "rename.png") });
    await w.page.keyboard.press("Enter");
  };
  await rename("Plan 2027");
  await until("the new name", () => fs.existsSync(abs("Plan 2027.docx")) && !fs.existsSync(abs("old.docx")));
  for (const x of [w, other]) {
    await until("the new address", async () => (await x.page.title()) === "Plan 2027.docx" && pathIn(x.page.url()) === "Plan 2027.docx");
    await until("the companion can read the file", async () => (await x.tool("read")).ok);
  }
  assert.equal(await w.page.locator("#notice").isVisible(), false);
  const card = w.cards.filter({ hasText: "our provider" });
  await until("the suggestion stays", async () => (await card.count()) === 1);
  await button(card, "Approve").click();
  await card.waitFor({ state: "detached" });
  await until("the edit is in the renamed file", () => /because our provider/.test(part("Plan 2027.docx", "word/document.xml").replace(/<[^>]+>/g, "")), 30_000);
  assert.equal(fs.existsSync(abs("old.docx")), false, "a save does not bring the old name back");

  // The chat goes on with the new file.
  await w.page.locator("#panel textarea").fill("Hello");
  await w.page.keyboard.press("Enter");
  await until("the message", () => w.sent().length === 1);
  assert.deepEqual([w.sent()[0].app.scope, w.sent()[0].app.label], ["desktop:Plan 2027.docx", "Plan 2027.docx"]);
  await other.page.close();
  await w.close("Plan 2027.docx");
  assert.deepEqual(fs.readdirSync(dev.desktop).filter((n) => /^old|^Plan 2027.*your version/.test(n)), []);
};

// The desktop reads the address of an Office window that changed its file, for a reload of the desktop.
tests.windows = async () => {
  reset("docx", "brief.docx");
  const page = await (await context()).newPage();
  await page.route("**/office-app/desktop.html", (route) => route.fulfill({ contentType: "text/html", body: '<div class="floatWindow"><iframe src="/office-app/index.html"></iframe></div>' }));
  await page.goto(`${dev.origin}/office-app/desktop.html`);
  await page.locator("iframe").contentFrame().locator(".file", { hasText: "brief.docx" }).click();
  const source = fs.readFileSync(new URL("../arozos/web-overlays-vanilla/aroz-desktop-window-session.js", import.meta.url), "utf8");
  const currentUrl = /function currentUrl[\s\S]*?\n  }\n/.exec(source)[0];
  const url = await page.evaluate((code) => new Function(`${code}; return currentUrl(document.querySelector("iframe"))`)(), currentUrl);
  assert.equal(url, "/office-app/index.html#root=desktop&path=brief.docx");
};

let failed = 0;
for (const [name, run] of Object.entries(tests)) {
  if (only.length && !only.includes(name)) continue;
  try {
    if (!process.env.OFFICE_DEV_API) {
      await fetch(`${dev.origin}/joshu/api/office/setting`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ changes: "ask" }) });
    }
    await run();
    console.log(`PASS ${name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL ${name}\n${err.stack}`);
    if (process.env.SHOTS) for (const [i, p] of contexts.flatMap((c) => c.pages()).entries()) await p.screenshot({ path: path.join(process.env.SHOTS, `fail-${name}-${i}.png`) }).catch(() => undefined);
  }
  for (const c of contexts) await c.close();
  contexts = [];
}
await browser.close();
dev.stop();
process.exit(failed ? 1 : 0);
