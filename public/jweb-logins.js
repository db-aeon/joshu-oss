/**
 * The logins screen of jWeb (change saved-logins, spec saved-logins).
 *
 * The screen lists the saved logins with their website and username, and no password. The owner
 * adds a login, imports logins from the passwords file that Chrome exports, and removes a login.
 * No call of this module gets a password back from the box.
 *
 * The module takes its elements and its calls as arguments, so the page test runs it with no
 * browser.
 *
 * @param {object} deps
 * @param {Record<string, HTMLElement>} deps.els   The elements of the screen (see `LOGINS_ELEMENT_IDS`).
 * @param {(tag: string) => HTMLElement} deps.createElement
 * @param {object} deps.api
 * @param {() => Promise<Array<{id: string, website: string, username: string}>>} deps.api.list
 * @param {(login: {address: string, username: string, password: string}) => Promise<{login: {website: string, username: string}, replaced: boolean}>} deps.api.add
 * @param {(id: string) => Promise<unknown>} deps.api.remove
 * @param {(file: Blob) => Promise<{token: string, skipped: number, rows: Array<{index: number, website: string, username: string, saved: boolean}>}>} deps.api.upload
 * @param {(token: string, indexes: number[]) => Promise<{saved: number, failed: number}>} deps.api.importRows
 * @param {(token: string) => Promise<unknown>} deps.api.cancelImport
 */

/** The ids of the elements of the screen in index.html, by the name that this module uses. */
export const LOGINS_ELEMENT_IDS = {
  message: "logins-message",
  listView: "logins-list-view",
  empty: "logins-empty",
  rows: "logins-rows",
  addBtn: "logins-add",
  importBtn: "logins-import",
  addView: "logins-add-view",
  addAddress: "logins-add-address",
  addUsername: "logins-add-username",
  addPassword: "logins-add-password",
  addError: "logins-add-error",
  addSave: "logins-add-save",
  addCancel: "logins-add-cancel",
  importView: "logins-import-view",
  importFile: "logins-import-file",
  importPick: "logins-import-pick",
  importError: "logins-import-error",
  importList: "logins-import-list",
  importSummary: "logins-import-summary",
  importFilter: "logins-import-filter",
  importRows: "logins-import-rows",
  importSkipped: "logins-import-skipped",
  importGo: "logins-import-go",
  importCancel: "logins-import-cancel",
};

/** Largest passwords file that the box takes (src/savedLoginsImport.ts). */
const IMPORT_MAX_BYTES = 5 * 1024 * 1024;

const DELETE_FILE_LINE =
  "Now delete the passwords file from your computer, because it holds all your passwords in plain text.";

/** The website of a saved login as the owner reads it: the address without `https://`. */
export function websiteLabel(website) {
  return String(website || "").replace(/^https:\/\//, "");
}

const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;

export function createLoginsPanel({ els, api, createElement }) {
  let logins = [];
  /** Id of the saved login whose row asks "Remove?". */
  let confirmId = "";
  /** The list of the picked passwords file: { token, rows, skipped, ticked }. Null when no file is picked. */
  let pending = null;
  let busy = false;

  const make = (tag, className, text) => {
    const el = createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  };
  const button = (label, className, onClick) => {
    const el = make("button", className, label);
    el.type = "button";
    el.addEventListener("click", onClick);
    return el;
  };
  const say = (el, text) => {
    el.textContent = text;
    el.hidden = !text;
  };
  const showView = (name) => {
    els.listView.hidden = name !== "list";
    els.addView.hidden = name !== "add";
    els.importView.hidden = name !== "import";
  };

  // ---- The list of saved logins ----

  const renderList = () => {
    els.empty.hidden = logins.length > 0;
    els.rows.replaceChildren(
      ...logins.map((login) => {
        const row = make("li", "logins-row");
        const site = websiteLabel(login.website);
        if (confirmId === login.id) {
          row.className = "logins-row confirming";
          row.replaceChildren(
            make(
              "p",
              "logins-row-question",
              `Remove the login of ${login.username} for ${site}? Your companion then sends you a link the next time that this website asks for a sign-in.`,
            ),
            button("Remove", "logins-row-remove", () => void remove(login)),
            button("Cancel", "btn-ghost", () => {
              confirmId = "";
              renderList();
            }),
          );
          return row;
        }
        const removeBtn = button("Remove", "btn-ghost logins-row-remove", () => {
          confirmId = login.id;
          renderList();
        });
        removeBtn.setAttribute("aria-label", `Remove the login of ${login.username} for ${site}`);
        // The website and the username wrap inside their own part, so **Remove** stays on the first line of a narrow pane.
        const text = make("span", "logins-row-text");
        text.replaceChildren(make("span", "logins-row-site", site), make("span", "logins-row-user", login.username));
        row.replaceChildren(text, removeBtn);
        return row;
      }),
    );
  };

  const refresh = async () => {
    try {
      logins = await api.list();
    } catch {
      say(els.message, "The logins did not load. Try again in a minute.");
      return;
    }
    renderList();
  };

  const remove = async (login) => {
    if (busy) return;
    busy = true;
    try {
      await api.remove(login.id);
      // The question of the row already told what the removal does.
      say(els.message, `Removed the login of ${login.username} for ${websiteLabel(login.website)}.`);
    } catch {
      say(els.message, "The login was not removed. Try again in a minute.");
    }
    busy = false;
    confirmId = "";
    await refresh();
  };

  // ---- Add a login ----

  const clearAddForm = () => {
    els.addAddress.value = "";
    els.addUsername.value = "";
    els.addPassword.value = "";
    say(els.addError, "");
  };

  const add = async () => {
    if (busy) return;
    const address = els.addAddress.value.trim();
    const username = els.addUsername.value.trim();
    const password = els.addPassword.value;
    if (!address) return say(els.addError, "Type the address of the website, for example www.example.com.");
    if (!username || !password) return say(els.addError, "Type the username and the password.");
    busy = true;
    els.addSave.disabled = true;
    try {
      const result = await api.add({ address, username, password });
      const site = websiteLabel(result.login.website);
      clearAddForm();
      showView("list");
      say(
        els.message,
        result.replaced
          ? `Replaced the saved login of ${result.login.username} for ${site}.`
          : `Saved the login of ${result.login.username} for ${site}.`,
      );
      await refresh();
    } catch (err) {
      say(
        els.addError,
        err?.message === "invalid_address"
          ? "Type the address of the website, for example www.example.com."
          : "The login was not saved. Try again in a minute.",
      );
    } finally {
      busy = false;
      els.addSave.disabled = false;
    }
  };

  // ---- Import from Chrome ----

  const dropPending = () => {
    if (!pending) return;
    const { token } = pending;
    pending = null;
    // The box drops the rows at once. Without this call, it drops them after 10 minutes.
    Promise.resolve(api.cancelImport(token)).catch(() => undefined);
  };

  const renderImport = () => {
    els.importList.hidden = !pending;
    els.importGo.disabled = busy || !pending || pending.ticked.size === 0;
    if (!pending) {
      els.importRows.replaceChildren();
      return;
    }
    say(
      els.importSummary,
      pending.rows.length > 0
        ? `The file has ${count(pending.rows.length, "login", "logins")}. Tick the websites that your companion may use.`
        : "The file has no login with a website address, a username, and a password.",
    );
    say(
      els.importSkipped,
      pending.skipped > 0
        ? `${count(pending.skipped, "row is", "rows are")} not in the list, because ${pending.skipped === 1 ? "it has" : "they have"} no website address, no username, or no password.`
        : "",
    );
    els.importFilter.hidden = pending.rows.length <= 10;
    const filter = els.importFilter.value.trim().toLowerCase();
    els.importRows.replaceChildren(
      ...pending.rows
        .filter((row) => !filter || `${row.website} ${row.username}`.toLowerCase().includes(filter))
        .map((row) => {
          const item = make("li", "logins-row");
          const label = make("label", "logins-import-row");
          const box = createElement("input");
          box.type = "checkbox";
          box.checked = pending.ticked.has(row.index);
          box.addEventListener("change", () => {
            if (box.checked) pending.ticked.add(row.index);
            else pending.ticked.delete(row.index);
            els.importGo.disabled = busy || pending.ticked.size === 0;
          });
          const parts = [box, make("span", "logins-row-site", websiteLabel(row.website)), make("span", "logins-row-user", row.username)];
          if (row.saved) {
            const mark = make("span", "logins-row-mark", "already saved");
            mark.title = "Import replaces the saved password with the password of the file.";
            parts.push(mark);
          }
          label.replaceChildren(...parts);
          item.replaceChildren(label);
          return item;
        }),
    );
  };

  const pickFile = async (file) => {
    if (!file || busy) return;
    dropPending();
    say(els.importError, "");
    if (file.size > IMPORT_MAX_BYTES) {
      say(els.importError, "The file is larger than 5 megabytes, so it is not a Chrome passwords file. Pick the file that Chrome exported.");
      renderImport();
      return;
    }
    busy = true;
    try {
      const answer = await api.upload(file);
      pending = { token: answer.token, rows: answer.rows, skipped: answer.skipped, ticked: new Set() };
      els.importFilter.value = "";
    } catch (err) {
      say(
        els.importError,
        err?.message === "not_a_passwords_file" || err?.message === "empty_file" || err?.message === "file_too_large"
          ? "This file is not a Chrome passwords file. In Chrome, choose Export passwords, and pick that file."
          : "The file did not load. Try again in a minute.",
      );
    }
    busy = false;
    renderImport();
  };

  const importTicked = async () => {
    if (!pending || busy || pending.ticked.size === 0) return;
    const { token, ticked } = pending;
    busy = true;
    renderImport();
    try {
      const result = await api.importRows(token, [...ticked].sort((a, b) => a - b));
      pending = null;
      busy = false;
      showView("list");
      const failed = result.failed > 0 ? ` ${count(result.failed, "login was", "logins were")} not saved.` : "";
      say(els.message, `Saved ${count(result.saved, "login", "logins")}.${failed} ${DELETE_FILE_LINE}`);
      renderImport();
      await refresh();
    } catch (err) {
      pending = null;
      busy = false;
      say(
        els.importError,
        err?.message === "import_expired"
          ? "Your box threw the file away after 10 minutes. Pick the file again."
          : "The logins were not saved. Pick the file again.",
      );
      renderImport();
    }
  };

  // ---- Wiring ----

  els.addBtn.addEventListener("click", () => {
    say(els.message, "");
    clearAddForm();
    showView("add");
    els.addAddress.focus?.();
  });
  els.addCancel.addEventListener("click", () => {
    clearAddForm();
    showView("list");
  });
  els.addView.addEventListener("submit", (event) => {
    event.preventDefault?.();
    void add();
  });
  els.importBtn.addEventListener("click", () => {
    say(els.message, "");
    say(els.importError, "");
    showView("import");
    renderImport();
  });
  els.importPick.addEventListener("click", () => els.importFile.click?.());
  els.importFile.addEventListener("change", () => {
    const file = els.importFile.files?.[0];
    // The same file can be picked again after an error.
    els.importFile.value = "";
    void pickFile(file);
  });
  els.importFilter.addEventListener("input", renderImport);
  els.importGo.addEventListener("click", () => void importTicked());
  els.importCancel.addEventListener("click", () => {
    dropPending();
    say(els.importError, "");
    showView("list");
    renderImport();
  });

  /** The owner opens the screen: the list, read again from the box. */
  const open = async () => {
    confirmId = "";
    say(els.message, "");
    showView("list");
    renderList();
    await refresh();
  };

  /** The owner closes the screen: a typed password and a picked file do not stay. */
  const close = () => {
    clearAddForm();
    dropPending();
    renderImport();
  };

  showView("list");
  return { open, close, pickFile };
}
