#!/usr/bin/env node
/**
 * Page test of the logins screen of jWeb (change saved-logins, spec saved-logins, requirements
 * "The logins screen lists and removes saved logins", "The owner adds a login in the logins
 * screen", and "The owner imports logins from the Chrome passwords file"). It runs offline with
 * no browser: the page module takes its elements and its calls as arguments, and the page files
 * are checked as text. The check in a real browser at two widths is a manual step of the change
 * (preview with a mock server).
 *
 *   npm run test:jweb-logins
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createLoginsPanel, LOGINS_ELEMENT_IDS, websiteLabel } from "../public/jweb-logins.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => readFileSync(path.join(root, file), "utf8");
const settle = async () => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

class FakeElement extends EventTarget {
  constructor(tag = "div") {
    super();
    this.tagName = tag.toUpperCase();
    this.hidden = false;
    this.disabled = false;
    this.textContent = "";
    this.className = "";
    this.value = "";
    this.checked = false;
    this.children = [];
    this.attributes = {};
  }
  setAttribute(name, value) {
    this.attributes[name] = value;
  }
  replaceChildren(...nodes) {
    this.children = nodes;
  }
  click() {
    this.dispatchEvent(new Event("click"));
  }
  focus() {}
}

/** All the text of an element and of the elements in it. */
const textOf = (el) => [el.textContent, ...el.children.map(textOf)].join(" ").trim();
const find = (el, test) => (test(el) ? [el] : []).concat(el.children.flatMap((child) => find(child, test)));
const buttonOf = (el, label) => find(el, (node) => node.tagName === "BUTTON" && node.textContent === label)[0];

const PASSWORD = "Page-pw-2k9x!one";

/** A box in memory behind the calls of the page. It records each call. */
function fakeBox(initial = []) {
  const box = {
    logins: initial.map((login) => ({ ...login })),
    calls: [],
    uploadAnswer: null,
    fail: {},
  };
  const step = (name, args) => {
    box.calls.push([name, args]);
    if (box.fail[name]) throw new Error(box.fail[name]);
  };
  box.api = {
    list: async () => {
      step("list");
      return box.logins.map(({ id, website, username }) => ({ id, website, username }));
    },
    add: async (login) => {
      step("add", login);
      const website = `https://${login.address.replace(/^https?:\/\//, "")}`;
      const at = box.logins.findIndex((row) => row.website === website && row.username === login.username);
      if (at >= 0) box.logins.splice(at, 1);
      box.logins.push({ id: `vault_${box.calls.length}`, website, username: login.username });
      return { login: { website, username: login.username }, replaced: at >= 0 };
    },
    remove: async (id) => {
      step("remove", id);
      box.logins = box.logins.filter((row) => row.id !== id);
    },
    upload: async (file) => {
      step("upload", file.name);
      return box.uploadAnswer;
    },
    importRows: async (token, indexes) => {
      step("importRows", { token, indexes });
      for (const index of indexes) {
        const row = box.uploadAnswer.rows[index];
        box.logins = box.logins.filter((login) => !(login.website === row.website && login.username === row.username));
        box.logins.push({ id: `vault_i${index}`, website: row.website, username: row.username });
      }
      return { saved: indexes.length, failed: 0 };
    },
    cancelImport: async (token) => {
      step("cancelImport", token);
    },
  };
  return box;
}

function buildPanel(box) {
  const els = Object.fromEntries(Object.keys(LOGINS_ELEMENT_IDS).map((name) => [name, new FakeElement()]));
  els.importFile.files = [];
  const panel = createLoginsPanel({ els, api: box.api, createElement: (tag) => new FakeElement(tag) });
  return { els, panel };
}

assert.equal(websiteLabel("https://www.harborsupply.example"), "www.harborsupply.example");
assert.equal(websiteLabel("https://shop.example.com:8443"), "shop.example.com:8443");

// --- Scenario "Owner looks at the list": the website and the username of each login, and no password.
{
  const box = fakeBox([
    { id: "vault_a", website: "https://news.example.org", username: "sam" },
    { id: "vault_b", website: "https://www.harborsupply.example", username: "sam@example.com" },
  ]);
  const { els, panel } = buildPanel(box);
  await panel.open();
  assert.equal(els.listView.hidden, false);
  assert.equal(els.addView.hidden, true);
  assert.equal(els.importView.hidden, true);
  assert.equal(els.empty.hidden, true);
  assert.equal(els.rows.children.length, 2);
  assert.match(textOf(els.rows.children[0]), /^news\.example\.org\s+sam\s+Remove$/);
  assert.match(textOf(els.rows.children[1]), /^www\.harborsupply\.example\s+sam@example\.com\s+Remove$/);
  assert.equal(find(els.rows, (node) => node.tagName === "INPUT").length, 0, "the list has no field that could hold a password");

  // --- Scenario "Owner removes a login": Remove asks first, and Cancel keeps the login.
  buttonOf(els.rows.children[1], "Remove").click();
  assert.match(
    textOf(els.rows.children[1]),
    /^Remove the login of sam@example\.com for www\.harborsupply\.example\? Your companion then sends you a link the next time that this website asks for a sign-in\./,
  );
  assert.ok(!box.calls.some(([name]) => name === "remove"), "the first click removes nothing");
  buttonOf(els.rows.children[1], "Cancel").click();
  assert.match(textOf(els.rows.children[1]), /^www\.harborsupply\.example\s+sam@example\.com\s+Remove$/);
  buttonOf(els.rows.children[1], "Remove").click();
  buttonOf(els.rows.children[1], "Remove").click();
  await settle();
  assert.deepEqual(box.calls.filter(([name]) => name === "remove"), [["remove", "vault_b"]]);
  assert.equal(els.rows.children.length, 1);
  assert.equal(els.message.textContent, "Removed the login of sam@example.com for www.harborsupply.example.");
  assert.equal(els.message.hidden, false);
}

// --- An empty list says how to get a login.
{
  const box = fakeBox();
  const { els, panel } = buildPanel(box);
  await panel.open();
  assert.equal(els.empty.hidden, false);
  assert.equal(els.rows.children.length, 0);

  // --- Scenario "Owner adds a login at the desktop".
  els.addBtn.click();
  assert.equal(els.addView.hidden, false);
  assert.equal(els.listView.hidden, true);
  els.addView.dispatchEvent(new Event("submit"));
  await settle();
  assert.match(els.addError.textContent, /^Type the address of the website/);
  els.addAddress.value = "www.harborsupply.example";
  els.addView.dispatchEvent(new Event("submit"));
  await settle();
  assert.match(els.addError.textContent, /^Type the username and the password\.$/);
  assert.ok(!box.calls.some(([name]) => name === "add"), "a form with an empty field is not sent");
  els.addUsername.value = "sam@example.com";
  els.addPassword.value = PASSWORD;
  els.addView.dispatchEvent(new Event("submit"));
  await settle();
  assert.deepEqual(box.calls.filter(([name]) => name === "add"), [
    ["add", { address: "www.harborsupply.example", username: "sam@example.com", password: PASSWORD }],
  ]);
  assert.equal(els.listView.hidden, false);
  assert.equal(els.message.textContent, "Saved the login of sam@example.com for www.harborsupply.example.");
  assert.match(textOf(els.rows.children[0]), /^www\.harborsupply\.example\s+sam@example\.com\s+Remove$/);
  // The typed password does not stay on the page.
  assert.equal(els.addPassword.value, "");
  assert.ok(!textOf(els.rows).includes(PASSWORD) && !els.message.textContent.includes(PASSWORD));

  // The box refuses an address that is not a website: the form stays and says what to type.
  els.addBtn.click();
  els.addAddress.value = "amazon";
  els.addUsername.value = "sam";
  els.addPassword.value = PASSWORD;
  box.fail.add = "invalid_address";
  els.addView.dispatchEvent(new Event("submit"));
  await settle();
  assert.equal(els.addView.hidden, false);
  assert.match(els.addError.textContent, /^Type the address of the website, for example www\.example\.com\.$/);
  // Cancel clears the typed password.
  els.addCancel.click();
  assert.equal(els.addPassword.value, "");
  assert.equal(els.listView.hidden, false);
}

// --- Scenario "Owner picks three of forty websites", with the mark "already saved", the count of
// skipped rows, and the line that tells the owner to delete the file.
{
  const box = fakeBox([{ id: "vault_s", website: "https://site07.example.com", username: "sam07" }]);
  box.uploadAnswer = {
    token: "token-1",
    skipped: 2,
    rows: Array.from({ length: 40 }, (_, index) => {
      const n = String(index).padStart(2, "0");
      return { index, website: `https://site${n}.example.com`, username: `sam${n}`, saved: index === 7 };
    }),
  };
  const { els, panel } = buildPanel(box);
  await panel.open();
  els.importBtn.click();
  assert.equal(els.importView.hidden, false);
  assert.equal(els.importList.hidden, true, "no list before a file is picked");
  assert.equal(els.importGo.disabled, true);

  await panel.pickFile({ name: "Chrome Passwords.csv", size: 4_000 });
  assert.equal(els.importList.hidden, false);
  assert.equal(els.importSummary.textContent, "The file has 40 logins. Tick the websites that your companion may use.");
  assert.equal(els.importRows.children.length, 40);
  assert.match(textOf(els.importRows.children[3]), /^site03\.example\.com\s+sam03$/);
  assert.match(textOf(els.importRows.children[7]), /^site07\.example\.com\s+sam07\s+already saved$/);
  assert.equal(find(els.importRows, (node) => node.textContent === "already saved").length, 1);
  assert.equal(
    els.importSkipped.textContent,
    "2 rows are not in the list, because they have no website address, no username, or no password.",
  );
  assert.equal(els.importSkipped.hidden, false);
  assert.equal(els.importGo.disabled, true, "Import waits for a tick");
  assert.ok(!JSON.stringify(box.uploadAnswer).includes("password"), "the list of the file has no password");

  // The filter keeps the ticks.
  const tick = (index, on = true) => {
    const row = find(els.importRows, (node) => node.tagName === "LI").find((li) => textOf(li).startsWith(`site${String(index).padStart(2, "0")}.`));
    const boxEl = find(row, (node) => node.tagName === "INPUT")[0];
    boxEl.checked = on;
    boxEl.dispatchEvent(new Event("change"));
  };
  tick(3);
  assert.equal(els.importGo.disabled, false);
  els.importFilter.value = "site2";
  els.importFilter.dispatchEvent(new Event("input"));
  assert.equal(els.importRows.children.length, 10);
  tick(21);
  els.importFilter.value = "";
  els.importFilter.dispatchEvent(new Event("input"));
  assert.equal(els.importRows.children.length, 40);
  assert.equal(find(els.importRows, (node) => node.tagName === "INPUT" && node.checked).length, 2);
  tick(7);
  tick(12);
  tick(12, false);

  els.importGo.click();
  await settle();
  assert.deepEqual(box.calls.filter(([name]) => name === "importRows"), [["importRows", { token: "token-1", indexes: [3, 7, 21] }]]);
  assert.equal(els.listView.hidden, false);
  assert.equal(
    els.message.textContent,
    "Saved 3 logins. Now delete the passwords file from your computer, because it holds all your passwords in plain text.",
  );
  assert.deepEqual(
    els.rows.children.map((row) => textOf(row).split(/\s+/)[0]),
    ["site03.example.com", "site07.example.com", "site21.example.com"],
  );
  assert.ok(!box.calls.some(([name]) => name === "cancelImport"), "an import needs no cancel");

  // --- Scenario "Owner closes the list without an import": the box drops the rows at once.
  box.uploadAnswer = { ...box.uploadAnswer, token: "token-2" };
  els.importBtn.click();
  await panel.pickFile({ name: "Chrome Passwords.csv", size: 4_000 });
  assert.equal(els.importList.hidden, false);
  panel.close();
  await settle();
  assert.deepEqual(box.calls.filter(([name]) => name === "cancelImport"), [["cancelImport", "token-2"]]);
  assert.equal(els.importList.hidden, true);
  assert.equal(els.importRows.children.length, 0);

  // Cancel does the same.
  box.uploadAnswer = { ...box.uploadAnswer, token: "token-3", skipped: 1, rows: box.uploadAnswer.rows.slice(0, 1) };
  els.importBtn.click();
  await panel.pickFile({ name: "Chrome Passwords.csv", size: 4_000 });
  assert.equal(els.importSummary.textContent, "The file has 1 login. Tick the websites that your companion may use.");
  assert.equal(els.importSkipped.textContent, "1 row is not in the list, because it has no website address, no username, or no password.");
  assert.equal(els.importFilter.hidden, true, "a short list needs no search");
  els.importCancel.click();
  await settle();
  assert.equal(box.calls.filter(([name]) => name === "cancelImport").length, 2);
  assert.equal(els.listView.hidden, false);

  // The list is older than 10 minutes: the box threw the file away, and the screen asks for it again.
  box.uploadAnswer = { ...box.uploadAnswer, token: "token-4" };
  els.importBtn.click();
  await panel.pickFile({ name: "Chrome Passwords.csv", size: 4_000 });
  find(els.importRows, (node) => node.tagName === "INPUT")[0].checked = true;
  find(els.importRows, (node) => node.tagName === "INPUT")[0].dispatchEvent(new Event("change"));
  box.fail.importRows = "import_expired";
  els.importGo.click();
  await settle();
  assert.equal(els.importError.textContent, "Your box threw the file away after 10 minutes. Pick the file again.");
  assert.equal(els.importList.hidden, true);

  // A file that is too large is not sent, and a file that is not a passwords file gets a plain line.
  const uploads = box.calls.filter(([name]) => name === "upload").length;
  await panel.pickFile({ name: "movie.csv", size: 6 * 1024 * 1024 });
  assert.equal(box.calls.filter(([name]) => name === "upload").length, uploads);
  assert.match(els.importError.textContent, /^The file is larger than 5 megabytes/);
  box.fail.upload = "not_a_passwords_file";
  await panel.pickFile({ name: "notes.csv", size: 100 });
  assert.match(els.importError.textContent, /^This file is not a Chrome passwords file\./);
}

// --- A box that does not answer: the screen says so and keeps working.
{
  const box = fakeBox();
  box.fail.list = "HTTP 503";
  const { els, panel } = buildPanel(box);
  await panel.open();
  assert.equal(els.message.textContent, "The logins did not load. Try again in a minute.");
}

// --- The page files.
const html = read("public/index.html");
const app = read("public/app.js");
const css = read("public/styles.css");
for (const id of Object.values(LOGINS_ELEMENT_IDS)) {
  assert.match(html, new RegExp(`id="${id}"`), `index.html has #${id}`);
}
// The **Logins** button is in the header of jWeb, before Settings.
const header = html.slice(html.indexOf('class="chrome-tools"'), html.indexOf("</header>"));
assert.match(header, /id="open-logins"[\s\S]*?<span class="chrome-tool-label">Logins<\/span>/);
assert.ok(header.indexOf('id="open-logins"') < header.indexOf('id="open-settings"'));
const dialog = html.slice(html.indexOf('id="logins-modal"'), html.indexOf("<script"));
assert.match(dialog, /role="dialog"[\s\S]*aria-labelledby="logins-title"/);
assert.match(dialog, /id="logins-add" type="button">Add</);
assert.match(dialog, /id="logins-import" type="button">Import from Chrome</);
assert.match(dialog, /id="logins-import-go" type="button" class="btn-primary" disabled>Import</);
// The one password field is the field of the Add form, and the browser does not fill it by itself.
assert.equal((dialog.match(/type="password"/g) ?? []).length, 1);
assert.match(dialog, /id="logins-add-password" type="password" autocomplete="new-password"/);
// The line that tells the owner to delete the file is on the import view, before the import.
assert.match(dialog, /delete the file\s+from your computer, because it holds all your passwords in plain text/);
assert.match(dialog, /It never sees a password\./);
// The wiring: the routes of the box, and the file as the body of the upload.
assert.match(app, /createLoginsPanel\(/);
assert.match(app, /loginsCall\("api\/logins\/import\/upload", \{ method: "POST", headers: \{ "Content-Type": "text\/csv" \}, body: file \}\)/);
assert.match(app, /e\.key === "Escape" && els\.loginsModal && !els\.loginsModal\.hidden\) closeLoginsModal\(\)/);
assert.doesNotMatch(app + read("public/jweb-logins.js"), /localStorage|sessionStorage|console\.log/, "the page keeps and logs no login");
for (const cls of ["logins-panel", "logins-row", "logins-row-site", "logins-row-user", "logins-row-mark", "logins-import-rows", "logins-error", "logins-message"]) {
  assert.match(css, new RegExp(`\\.${cls}\\b`), `styles.css has .${cls}`);
}

console.log("ok — jWeb logins screen");
