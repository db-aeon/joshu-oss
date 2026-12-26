#!/usr/bin/env npx tsx
/**
 * Tests the desktop app Apps (change public-apps) in a real browser: the words and the buttons for each
 * state, and the happy path of the manual with the real routes of the Joshu API. The test stands in for
 * the jChat relay and for the companion, so it needs no model. It needs Google Chrome.
 *
 * Usage: npm run test:public-apps-window. With SHOTS=<folder>, it also saves screenshots.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { chromium } from "playwright-core";

import { APP_ICONS } from "../packages/public-app-service/src/shared/appIcons.ts";
import { passcodeMatches } from "../packages/public-app-service/src/shared/secrets.ts";
import { appView, failureText, shareText } from "../apps/public-apps/src/appsView.ts";
import { JChatSessionIndex } from "../src/jchat/sessionIndex.ts";
import { OwnerPromptStore } from "../src/ownerPrompts/store.ts";
import { PublicAppRegistry } from "../src/publicApps/registry.ts";
import { registerPublicAppRoutes } from "../src/publicApps/routes.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// ---- the words and the buttons ----

const row = { name: "a", title: "A", address: "https://a", state: "preview", access: null, has_passcode: false, has_code: true, answering: true, failing: false, visitors_today: 1 };
assert.deepEqual([appView({ ...row, has_code: false }, "Mina").status, appView({ ...row, has_code: false }, "Mina").canPutOnline], ["Building", false]);
assert.equal(appView({ ...row, state: "online" }, "Mina").note, "1 person opened it today.");
assert.equal(appView({ ...row, state: "online", failing: true }, "Mina").askForFix, true);
assert.deepEqual([appView({ ...row, failing: true }, "Mina").status, appView({ ...row, failing: true }, "Mina").askForFix], ["Not working", true]);
assert.equal(appView({ ...row, state: "offline" }, "Mina").canPreview, false);
assert.equal(shareText("https://a", "x-y-1"), "https://a\nPasscode: x-y-1");
assert.equal(failureText(401, { error: "desktop_session_required" }), "Sign in to your desktop again, then try once more.");
assert.equal(failureText(500, {}), "The box could not do that. Try again in a moment.");

// ---- a box with the real routes ----

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "public-apps-window-"));
const registry = new PublicAppRegistry(path.join(dir, "apps.json"));
const chats = new JChatSessionIndex(path.join(dir, "state"));
const appsRoot = path.join(dir, "apps");
const desktop = path.join(dir, "Desktop");
fs.mkdirSync(desktop);
const shortcut = () => fs.readdirSync(desktop).map((f) => fs.readFileSync(path.join(desktop, f), "utf8").split("\n").slice(1, 4));
const status = { version: 1, updatedAt: "", pid: 1, host: { ok: true, checkedAt: "" }, apps: {} };
const server = express();
const router = express.Router();
registerPublicAppRoutes(router, {
  apiKey: "key",
  registry,
  store: new OwnerPromptStore(path.join(dir, "prompts.json")),
  appsRoot,
  desktopRoot: () => desktop,
  chats,
  isJChatSession: () => true,
  addresses: { kind: "apps_domain", claim: async (name) => ({ ok: true, hostname: `maya-${name}.box.example.com` }), release: async () => ({ ok: true }) },
  serviceStatus: () => status,
  verifyDesktopSession: async () => true,
  verifyOwner: async () => true,
});
router.get("/api/instance/identity", (_req, res) => void res.json({ name: "Mina", owner: { displayName: "Maya" } }));
server.use("/joshu", router);
const dist = path.join(root, "dist", "public-apps-app");
assert.ok(fs.existsSync(path.join(dist, "index.html")), "run npm run build:public-apps first");
assert.deepEqual(fs.readdirSync(dist, { recursive: true }).filter((f) => f.endsWith(".png")), [], "the build holds no picture of an icon");
server.use("/public-apps", express.static(dist));
// The shared icon set, at the address where the desktop serves it (scripts/apply_arozos_joshu_theme.py).
server.use("/img/tango", express.static(path.join(root, "arozos", "tango-icons")));
// A stand-in for the desktop: a page with the function that draws its icons again.
server.get("/desktop", (_req, res) => void res.type("html").send('<script>refreshes = []; function refresh(done, noFlash) { refreshes.push(noFlash); }</script><iframe src="/public-apps/index.html" width="1000" height="700"></iframe>'));
const listening = await new Promise((resolve) => {
  const s = server.listen(0, "127.0.0.1", () => resolve(s));
});
const origin = `http://127.0.0.1:${listening.address().port}`;
const companion = (method, route, body) =>
  fetch(`${origin}/joshu/api/public-apps${route}`, { method, headers: { authorization: "Bearer key", "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());
const writeCode = (name) => fs.writeFileSync(path.join(appsRoot, name, "app", "joshu-app.json"), "{}");

// An app from before the desktop app Apps: no title, online with a passcode.
await companion("POST", "", { name: "pallet-calculator" });
writeCode("pallet-calculator");
await registry.setOnline("pallet-calculator", "passcode");
status.apps["pallet-calculator"] = { running: true, answering: true, failing: false, starts: 1, restartNonce: 0, visitorsToday: 2 };

const browser = await chromium.launch({ channel: "chrome", headless: !process.env.HEADED });
const errors = [];
let sessions = 0;

async function openWindow(options = {}) {
  const context = await browser.newContext({ viewport: { width: 1180, height: 760 }, permissions: ["clipboard-read", "clipboard-write"], ...options });
  context.setDefaultTimeout(8_000);
  const page = await context.newPage();
  page.on("pageerror", (e) => errors.push(e.message));
  const frames = [];
  let emit;
  await page.routeWebSocket("**/joshu/api/jchat/ws", (ws) => {
    emit = (event) => ws.send(JSON.stringify(event));
    ws.onMessage((data) => {
      const frame = JSON.parse(data);
      frames.push(frame);
      let result = {};
      if (frame.op === "find") result = { sessionId: chats.lastOfFile(frame.app.id, frame.app.scope) };
      if (frame.op === "open") result = { running: false, generation: 1 };
      if (frame.op === "transcript") result = { rows: [] };
      if (frame.op === "send") {
        const sessionId = frame.sessionId ?? `chat-${++sessions}`;
        chats.add(sessionId, frame.app);
        result = { sessionId };
      }
      ws.send(JSON.stringify({ id: frame.id, ok: true, result }));
    });
    emit({ event: "relay.ready" });
  });
  await page.goto(`${origin}/public-apps/index.html`);
  return { page, context, frames, emit: (event) => emit(event) };
}
const shot = async (page, name) => {
  if (!process.env.SHOTS) return;
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(process.env.SHOTS, `${name}.png`) });
};

try {
  const w = await openWindow();
  const { page } = w;
  const button = (name) => page.getByRole("button", { name, exact: true });
  const chat = page.getByRole("complementary");
  const name = page.getByLabel("Name of the app");

  // The app from before is in the list with a name for people, at the same address.
  await page.getByText("https://maya-pallet-calculator.box.example.com").waitFor();
  assert.equal(await name.inputValue(), "Pallet calculator");
  await page.getByText("2 people opened it today.").waitFor();
  assert.equal(await page.getByRole("link", { name: "Open app" }).getAttribute("href"), "https://maya-pallet-calculator.box.example.com");
  await shot(page, "1-online");

  // Open app opens a new tab, also when the window is a frame of the desktop, and the window stays.
  await w.context.route("https://maya-pallet-calculator.box.example.com/**", (r) => r.fulfill({ contentType: "text/html", body: "<h1>The app</h1>" }));
  await page.evaluate(() => document.body.append(Object.assign(document.createElement("iframe"), { id: "desktop-window", src: location.href, width: 1000, height: 700 })));
  for (const place of [page, page.frameLocator("#desktop-window")]) {
    const [tab] = await Promise.all([w.context.waitForEvent("page"), place.getByRole("link", { name: "Open app" }).first().click()]);
    await tab.getByText("The app").waitFor();
    assert.equal(page.url(), `${origin}/public-apps/index.html`);
    await tab.close();
  }
  await page.evaluate(() => document.getElementById("desktop-window").remove());

  // Rename in place. Escape keeps the old name.
  await name.fill("Pallets for the warehouse");
  await name.press("Enter");
  await page.getByRole("navigation").getByText("Pallets for the warehouse").waitFor();
  assert.equal((await registry.get("pallet-calculator")).hostname, "maya-pallet-calculator.box.example.com");
  await name.fill("Something else");
  await name.press("Escape");
  await page.waitForTimeout(200);
  assert.equal(await name.inputValue(), "Pallets for the warehouse");
  assert.equal((await registry.get("pallet-calculator")).title, "Pallets for the warehouse");

  // The owner picks an icon (change public-app-icons).
  const iconButton = button("Change the icon");
  const iconOf = (place) => place.locator("img").first().getAttribute("src");
  const before = await iconOf(iconButton);
  await iconButton.click();
  const picker = page.getByRole("group", { name: "Pick an icon" });
  assert.equal(await picker.getByRole("button", { pressed: true }).getAttribute("aria-label"), "Windows");
  const count = Object.keys(APP_ICONS).length;
  await page.waitForFunction((n) => [...document.querySelectorAll("[aria-label='Pick an icon'] img")].filter((i) => i.complete && i.naturalWidth > 0).length === n, count);
  assert.equal(new Set(await picker.locator("img").evaluateAll((all) => all.map((i) => i.src))).size, count, "each icon has a picture of its own");
  await shot(page, "1b-pick-an-icon");
  await page.keyboard.press("Escape");
  await picker.waitFor({ state: "detached" });
  await iconButton.click();
  await picker.getByRole("button", { name: "Calculator" }).click();
  await picker.waitFor({ state: "detached" });
  assert.equal((await registry.get("pallet-calculator")).icon, "accessories-calculator");
  assert.notEqual(await iconOf(iconButton), before);
  assert.equal(await iconOf(page.getByRole("navigation").getByRole("listitem").first()), await iconOf(iconButton), "the list shows it too");

  assert.equal(await iconOf(iconButton), "/img/tango/apps/accessories-calculator.png");

  // Add to desktop (change public-app-desktop-shortcut). The button says what the next click does.
  await button("Add to desktop").click();
  await button("Remove from desktop").waitFor();
  const address = "https://maya-pallet-calculator.box.example.com";
  assert.deepEqual(shortcut(), [["Pallets for the warehouse", address, "img/desktop/app_icon/accessories-calculator.png"]]);
  await shot(page, "1c-on-the-desktop");
  // In a window of the desktop, each change shows on the desktop at once, and nothing else draws it again.
  const other = await w.context.newPage();
  await other.goto(`${origin}/desktop`);
  const framed = other.frameLocator("iframe");
  const refreshes = (n) => other.waitForFunction((count) => refreshes.length === count && refreshes.every((r) => r === true), n);
  await framed.getByRole("button", { name: "Remove from desktop" }).click();
  await framed.getByRole("button", { name: "Add to desktop" }).waitFor();
  assert.deepEqual(shortcut(), []);
  await refreshes(1);
  await framed.getByRole("button", { name: "Add to desktop" }).click();
  await refreshes(2);
  await framed.getByLabel("Name of the app").fill("Warehouse");
  await framed.getByLabel("Name of the app").press("Enter");
  await refreshes(3);
  assert.deepEqual(shortcut(), [["Warehouse", address, "img/desktop/app_icon/accessories-calculator.png"]]);
  await framed.getByRole("button", { name: "New passcode" }).click();
  await framed.getByRole("button", { name: "Cancel" }).click();
  await framed.getByLabel("Name of the app").fill("Pallets for the warehouse");
  await framed.getByRole("button", { name: "Take offline" }).click();
  await framed.getByText("Nobody can open it now.").waitFor();
  assert.equal(await framed.getByRole("button", { name: /desktop/ }).count(), 0, "no button while the app is offline");
  assert.deepEqual(shortcut(), []);
  await framed.getByRole("button", { name: "Put online" }).click();
  await framed.getByRole("button", { name: "Remove from desktop" }).waitFor();
  assert.deepEqual(shortcut(), [["Pallets for the warehouse", address, "img/desktop/app_icon/accessories-calculator.png"]]);
  await other.close();
  // A shortcut that the owner deleted on the desktop.
  for (const file of fs.readdirSync(desktop)) fs.rmSync(path.join(desktop, file));
  await page.reload();
  await button("Add to desktop").click();
  await button("Remove from desktop").waitFor();

  // A click by mistake does not open an online app to everybody.
  await page.getByLabel("Who gets in").selectOption("anyone");
  await page.getByText("Let anyone with the address open this app?").waitFor();
  assert.equal((await registry.get("pallet-calculator")).access, "passcode");
  await button("Cancel").click();
  assert.equal(await page.getByLabel("Who gets in").inputValue(), "passcode");
  await button("New passcode").click();
  await button("Make one for me").click();
  await page.getByText("The passcode is").waitFor();
  await shot(page, "2-new-passcode");

  // The owner types a passcode (change own-app-passcode). One that is too short changes nothing.
  const own = page.getByLabel("Your own passcode");
  const isPasscode = async (typed) => passcodeMatches(typed, (await registry.get("pallet-calculator")).passcode);
  await button("Choose your own").click();
  assert.equal(await own.evaluate((el) => el === document.activeElement), true, "the owner can type at once");
  assert.equal(await button("Use this passcode").isDisabled(), true);
  await own.fill("1234");
  await own.press("Enter");
  await page.getByText("A passcode has 6 to 60 characters. Extra spaces and hyphens do not count.").waitFor();
  assert.equal(await own.inputValue(), "1234", "the owner can correct it");
  assert.equal(await isPasscode("1234"), false);
  await shot(page, "2-own-passcode");
  await own.fill("Blue Pallets");
  await button("Use this passcode").click();
  await page.getByText("The passcode is Blue Pallets").waitFor();
  assert.equal(await isPasscode("blue-pallets"), true);
  await button("Copy address and passcode").click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "https://maya-pallet-calculator.box.example.com\nPasscode: Blue Pallets");
  await button("New passcode").click();
  await own.press("Escape");
  await own.waitFor({ state: "detached" });
  assert.equal(await isPasscode("Blue Pallets"), true, "Escape keeps the passcode");
  await button("Take offline").click();
  await page.getByText("Nobody can open it now.").waitFor();
  await button("Put online").click();
  await page.getByText("2 people opened it today.").waitFor();

  // A click on a button while the name is not saved yet: both happen.
  await name.fill("Pallets");
  await button("Take offline").click();
  await page.getByText("Nobody can open it now.").waitFor();
  assert.deepEqual([(await registry.get("pallet-calculator")).title, (await registry.get("pallet-calculator")).state], ["Pallets", "offline"]);
  await name.fill("Pallets for the warehouse");
  await button("Put online").click();
  await page.getByText("2 people opened it today.").waitFor();

  // New app starts empty, also when an earlier chat under New app made no app.
  chats.add("old-chat", { id: "public-apps", scope: "new app", label: "New app" });

  // New app: the chat makes it, and the window stays with this chat.
  await button("New app").click();
  await page.getByRole("heading", { name: "New app" }).waitFor();
  await shot(page, "3-new-app");
  const composer = chat.locator("textarea").first();
  assert.equal(await composer.evaluate((el) => el === document.activeElement), true, "the owner can type at once");
  await composer.fill("Build me a shipping calculator.");
  await composer.press("Enter");
  await page.waitForFunction(() => document.body.innerText.includes("Build me a shipping calculator."));
  const sent = w.frames.find((f) => f.op === "send");
  assert.equal(sent.sessionId, undefined, "a new chat");
  assert.deepEqual([sent.app.id, sent.app.scope, sent.app.state], ["public-apps", "new app", { view: "new app" }]);
  w.emit({ event: "message.start", sessionId: "chat-1", payload: {} });
  const made = await companion("POST", "", { name: "shipping-calculator", title: "Shipping calculator", session_id: "chat-1" });
  assert.equal(made.app.title, "Shipping calculator");
  await page.getByText("Mina is building this app.").waitFor({ timeout: 8_000 });
  assert.equal(await name.inputValue(), "Shipping calculator");
  assert.equal(await chat.getByText("Build me a shipping calculator.").count(), 1, "the chat stays");
  assert.equal(await button("Put online").count(), 0);
  await shot(page, "4-building");
  writeCode("shipping-calculator");
  w.emit({ event: "message.delta", sessionId: "chat-1", payload: { text: "The shipping calculator is ready. Open the preview, try it, and tell me what to change." } });
  w.emit({ event: "message.complete", sessionId: "chat-1", payload: { status: "ok", text: "The shipping calculator is ready. Open the preview, try it, and tell me what to change." } });

  // Open preview, then Put online with a choice of who gets in, then one copy with the address and the passcode.
  // The hostname is not real, so the test looks at the request of the new tab and not at its page.
  const link = page.getByRole("link", { name: "Open preview" });
  assert.match(await link.getAttribute("rel"), /noreferrer/, "the app gets no hold of the desktop window");
  const opened = w.context.waitForEvent("request", (r) => r.url().startsWith("https://maya-shipping-calculator.box.example.com/?__joshu_preview="));
  const [preview] = await Promise.all([w.context.waitForEvent("page"), link.click()]);
  await opened;
  await preview.close();
  await button("Put online").click();
  await shot(page, "5-who-gets-in");
  await button("Only people with the passcode").click();
  const passcode = await page.locator("main code").first().innerText();
  await button("Copy address and passcode").click();
  await button("Copied").waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), `https://maya-shipping-calculator.box.example.com\nPasscode: ${passcode}`);
  await shot(page, "6-put-online");
  // The passcode is there after a look at another app, until the owner is done with it.
  await page.getByRole("navigation").getByText("Pallets for the warehouse").click();
  await page.getByRole("navigation").getByText("Shipping calculator").click();
  assert.equal(await page.locator("main code").first().innerText(), passcode);
  await button("Done").click();
  assert.equal(await page.locator("main code").count(), 0);

  // The next message says which app is open.
  await composer.fill("Make it blue.");
  await composer.press("Enter");
  await page.waitForFunction(() => document.body.innerText.includes("Make it blue."));
  const next = w.frames.filter((f) => f.op === "send").at(-1);
  assert.deepEqual([next.sessionId, next.app.scope, next.app.state.app.title, next.app.state.app.state], ["chat-1", "shipping-calculator", "Shipping calculator", "online"]);

  // Another app has another chat, and the first one comes back.
  await page.getByRole("navigation").getByText("Pallets for the warehouse").click();
  await chat.getByText("Tell Mina what to change in Pallets for the warehouse.").waitFor();
  await page.getByRole("navigation").getByText("Shipping calculator").click();
  await page.waitForTimeout(300);
  assert.equal(w.frames.filter((f) => f.op === "open").at(-1).sessionId, "chat-1");

  // An app that does not start: one click asks the companion.
  status.apps["shipping-calculator"] = { running: false, answering: false, failing: true, starts: 5, restartNonce: 0, visitorsToday: 0 };
  await page.reload();
  await page.getByRole("navigation").getByText("Shipping calculator").click();
  await button("Ask Mina to fix it").click();
  await page.waitForFunction(() => document.body.innerText.includes("Please find out why and fix it."));

  // Delete asks one time.
  await button("Delete app").click();
  await page.getByText("Delete Shipping calculator and what people typed into it?").waitFor();
  await shot(page, "7-delete");
  assert.ok(await registry.get("shipping-calculator"));
  await button("Delete app").click();
  await page.getByRole("navigation").getByText("Shipping calculator").waitFor({ state: "detached" });
  assert.equal(await registry.get("shipping-calculator"), null);
  assert.equal(await name.inputValue(), "Pallets for the warehouse");
  await w.context.close();

  // A narrow window: the chat takes the place of the list and covers nothing of the app. A phone: the list, the app, and the chat take turns.
  const narrow = await openWindow({ viewport: { width: 800, height: 700 }, colorScheme: "dark" });
  await narrow.page.getByLabel("Name of the app").waitFor();
  assert.equal(await narrow.page.getByRole("complementary").count(), 0);
  await shot(narrow.page, "8-narrow-dark");
  await narrow.page.getByRole("button", { name: "Ask Mina" }).click();
  await narrow.page.getByRole("complementary").waitFor();
  const coversNothing = async (page, label) => {
    const app = await page.getByRole("main").first().boundingBox();
    const chatBox = await page.getByRole("complementary").boundingBox();
    assert.ok(app.x + app.width <= chatBox.x + 1, `${label}: the chat covers the app`);
    assert.equal(await page.evaluate(() => { const m = document.querySelector("main"); return m.scrollWidth > m.clientWidth; }), false, `${label}: the app page is too wide`);
  };
  await coversNothing(narrow.page, "800 px");
  await shot(narrow.page, "8b-narrow-chat-dark");
  await narrow.page.getByRole("button", { name: "Your apps" }).click();
  await narrow.page.getByRole("navigation").waitFor();
  assert.equal(await narrow.page.getByRole("complementary").count(), 0);
  await narrow.context.close();
  // The size of the Apps window on a laptop: all three parts side by side.
  const laptop = await openWindow({ viewport: { width: 880, height: 730 }, colorScheme: "dark" });
  await laptop.page.getByRole("complementary").waitFor();
  await laptop.page.getByRole("navigation").waitFor();
  await laptop.page.getByLabel("Name of the app").waitFor();
  await coversNothing(laptop.page, "880 px");
  await shot(laptop.page, "8c-laptop-dark");
  await laptop.context.close();
  const phone = await openWindow({ viewport: { width: 375, height: 740 }, hasTouch: true });
  await phone.page.getByRole("navigation").getByText("Pallets for the warehouse").click();
  await phone.page.getByLabel("Name of the app").waitFor();
  await shot(phone.page, "9-phone");
  assert.equal(await phone.page.evaluate(() => document.documentElement.scrollWidth), 375, "nothing is wider than the phone");
  for (const el of await phone.page.locator("main button:visible, main a:visible, main select:visible").all()) {
    const box = await el.boundingBox();
    assert.ok(box.height >= 40, `${await el.innerText()} is ${box.height} pixels high`);
  }
  await phone.page.getByRole("button", { name: "Ask Mina" }).click();
  await phone.page.getByRole("button", { name: "Hide the panel" }).click();
  await phone.page.getByRole("button", { name: "Your apps" }).click();
  await phone.page.getByRole("button", { name: "New app" }).waitFor();
  await phone.context.close();

  // A box with no apps starts with New app.
  await companion("DELETE", "/pallet-calculator");
  const empty = await openWindow();
  await empty.page.getByRole("heading", { name: "Make an app for other people" }).waitFor();
  await shot(empty.page, "10-empty");
  await empty.context.close();
  assert.deepEqual(errors, []);
  console.log("test-public-apps-window: ok");
} finally {
  await browser.close();
  listening.close();
  listening.closeAllConnections();
  fs.rmSync(dir, { recursive: true, force: true });
}
process.exit(0);
