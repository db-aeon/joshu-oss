/**
 * The browser list of jWeb (spec shared-browser, change worker-browsers).
 *
 * On Browser Use Cloud, each worker and each run of a Hermes cron job has its own worker browser.
 * The browser list shows one row for each worker browser: the title of the Kanban task or the
 * name of the Hermes cron job, the site of the page, and a mark when the browser waits for the
 * owner in a browser handoff. A click on a row puts that browser in the live view. The first row,
 * "Shared browser", is the return control. The list is hidden when no worker browser runs.
 *
 * The module takes its elements and its calls as arguments, so the page test runs it with no
 * browser.
 *
 * @param {object} deps
 * @param {HTMLElement} deps.listEl      The whole list. Hidden when no worker browser runs.
 * @param {HTMLElement} deps.rowsEl      The parent of the rows of the worker browsers.
 * @param {HTMLElement} deps.returnBtn   The row "Shared browser".
 * @param {(tag: string) => HTMLElement} deps.createElement
 * @param {() => Promise<Array<{name: string, label: string, site: string, handoff: boolean}>>} deps.loadBrowsers
 * @param {(name: string) => void} deps.show   Puts a browser in the live view. "" is the shared browser.
 * @param {(text: string) => void} deps.note   Shows one short line to the owner.
 */
export function createBrowserList({ listEl, rowsEl, returnBtn, createElement, loadBrowsers, show, note }) {
  let browsers = [];
  /** Name of the worker browser in the live view. "" is the shared browser. */
  let viewing = "";

  const text = (cls, value) => {
    const el = createElement("span");
    el.className = cls;
    el.textContent = value;
    return el;
  };

  /** Row element of each worker browser, by name. A poll keeps the element, so a click or the
   *  keyboard focus of the owner is not lost when the list is read again. */
  const rowEls = new Map();

  const rowFor = (browser) => {
    let row = rowEls.get(browser.name);
    if (!row) {
      row = createElement("button");
      row.type = "button";
      row.addEventListener("click", () => select(browser.name));
      rowEls.set(browser.name, row);
    }
    const shape = JSON.stringify([browser.label, browser.site, Boolean(browser.handoff)]);
    if (row.shape !== shape) {
      row.shape = shape;
      row.className = browser.handoff ? "browser-row waits" : "browser-row";
      const parts = [text("browser-row-label", browser.label)];
      if (browser.site) parts.push(text("browser-row-site", browser.site));
      if (browser.handoff) parts.push(text("browser-row-mark", "Waits for you"));
      row.replaceChildren(...parts);
      row.title = browser.handoff
        ? `${browser.label}: your companion waits for you in this browser.`
        : `${browser.label}: your companion is working in this browser.`;
    }
    row.setAttribute("aria-pressed", browser.name === viewing ? "true" : "false");
    return row;
  };

  const render = () => {
    listEl.hidden = browsers.length === 0;
    returnBtn.setAttribute("aria-pressed", viewing ? "false" : "true");
    const rows = browsers.map(rowFor);
    for (const name of [...rowEls.keys()]) {
      if (!browsers.some((browser) => browser.name === name)) rowEls.delete(name);
    }
    const shown = rowsEl.children;
    const same = shown.length === rows.length && rows.every((row, index) => shown[index] === row);
    if (!same) rowsEl.replaceChildren(...rows);
  };

  const select = (name) => {
    if (name === viewing) return;
    viewing = name;
    show(name);
    render();
  };

  /** The worker browser in the live view stopped: the live view returns to the shared browser. */
  const stopped = () => {
    if (!viewing) return;
    const row = browsers.find((browser) => browser.name === viewing);
    browsers = browsers.filter((browser) => browser.name !== viewing);
    viewing = "";
    show("");
    note(
      row
        ? `The work "${row.label}" ended, and its browser closed. This is the shared browser again.`
        : "The work ended, and its browser closed. This is the shared browser again.",
    );
    render();
  };

  const refresh = async () => {
    let rows;
    try {
      rows = await loadBrowsers();
    } catch {
      // A failed read keeps the last list. The next poll reads again.
      return;
    }
    const wasViewing = browsers.find((browser) => browser.name === viewing);
    browsers = Array.isArray(rows) ? rows.filter((row) => row && typeof row.name === "string" && row.name) : [];
    if (viewing && !browsers.some((browser) => browser.name === viewing)) {
      if (wasViewing) browsers.push(wasViewing);
      stopped();
      return;
    }
    render();
  };

  returnBtn.addEventListener("click", () => select(""));
  render();
  return { refresh, stopped, viewing: () => viewing };
}
