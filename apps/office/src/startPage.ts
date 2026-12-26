/**
 * The Office start page (change office-new-files): the owner starts a new file, or finds a file of
 * the Desktop by its name and its kind. It shows when the Office app opens without a file.
 */
import "./startPage.css";

import type { OpenTarget } from "../../shared/fileOpen.js";
import {
  emptyText,
  FILE_KINDS,
  fileLook,
  filesUrl,
  folderLabel,
  makeNewFile,
  modifiedLabel,
  NEW_FILES,
  targetFromListedFile,
  type FileKind,
  type FileLook,
  type ListedFile,
} from "./editorRequest.js";

/** A short wait after the last letter, so that a fast typist sends one request. */
const SEARCH_WAIT_MS = 150;

const svg = (paths: string): string =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
const LOOKS: Record<FileLook, string> = {
  document: svg('<path d="M5 5h14M5 10h14M5 15h14M5 20h8"/>'),
  spreadsheet: svg('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M3 15h18M10 4v16"/>'),
  presentation: svg('<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M12 16v4M8 20h8M8 12V9M12 12V7.5M16 12v-2"/>'),
};
const SEARCH_ICON = svg('<circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/>');

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
}

function tile(look: FileLook): HTMLElement {
  const el = element("span", "tile");
  el.dataset.look = look;
  el.innerHTML = LOOKS[look];
  return el;
}

export interface StartPageOptions {
  /** A phone shows files only: the office editor of ONLYOFFICE Community cannot edit there. */
  phone: boolean;
  open: (target: OpenTarget) => void;
}

export function showStartPage(page: HTMLElement, { phone, open }: StartPageOptions): void {
  page.replaceChildren(phone ? phoneNote() : newFiles(open), ...fileFinder(page, open));
  page.style.display = "block";
}

function phoneNote(): HTMLElement {
  const section = element("section", "new");
  section.append(element("h1", "", "Your files"), element("p", "phone", "To make or edit a file, open Office on a computer."));
  return section;
}

function newFiles(open: (target: OpenTarget) => void): HTMLElement {
  const section = element("section", "new");
  const kinds = element("div", "kinds");
  const status = element("p", "status");
  const buttons = NEW_FILES.map(({ kind, label }) => {
    const button = element("button");
    button.type = "button";
    button.append(tile(kind), element("span", "", label));
    button.addEventListener("click", async () => {
      // One click makes one file: the buttons are off until the box answers.
      for (const b of buttons) b.disabled = true;
      status.removeAttribute("role");
      status.textContent = "Making the file...";
      const made = await makeNewFile(kind);
      if (made.target) {
        open(made.target);
        return;
      }
      for (const b of buttons) b.disabled = false;
      status.setAttribute("role", "alert");
      status.textContent = made.error;
      button.focus();
    });
    return button;
  });
  kinds.append(...buttons);
  section.append(element("h1", "", "Start a new file"), kinds, status);
  return section;
}

function fileRow(file: ListedFile, open: (target: OpenTarget) => void): HTMLElement {
  const item = element("li");
  const button = element("button", "file");
  button.type = "button";
  const folder = element("span", "folder", folderLabel(file));
  folder.title = folder.textContent!;
  const name = element("span", "name", file.name);
  name.title = file.name;
  const time = element("time", "", modifiedLabel(file.modified));
  time.dateTime = file.modified;
  button.append(tile(fileLook(file.name)), name, folder, time);
  button.addEventListener("click", () => open(targetFromListedFile(file)));
  item.append(button);
  return item;
}

function fileFinder(page: HTMLElement, open: (target: OpenTarget) => void): HTMLElement[] {
  const find = element("form", "find");
  find.addEventListener("submit", (event) => event.preventDefault());
  const search = element("label", "search");
  search.innerHTML = SEARCH_ICON;
  const input = element("input");
  input.type = "search";
  input.placeholder = "Search by name";
  input.setAttribute("aria-label", "Search files by name");
  input.autocomplete = "off";
  input.spellcheck = false;
  search.append(input);

  const filter = element("fieldset", "filter");
  filter.setAttribute("aria-label", "Kind of file");
  for (const { kind, label } of FILE_KINDS) {
    const choice = element("label");
    const radio = element("input");
    radio.type = "radio";
    radio.name = "kind";
    radio.value = kind;
    radio.checked = kind === "";
    radio.addEventListener("change", () => void load(true));
    choice.append(radio, element("span", "", label));
    filter.append(choice);
  }
  find.append(search, filter);

  const section = element("section", "list");
  const rows = element("ul");
  const empty = element("p", "empty");
  empty.setAttribute("role", "status");
  const end = element("div");
  section.append(rows, empty, end);

  let request = 0;
  let loading = false;
  let received = 0;
  let more = false;
  const shown = new Set<string>();

  const problem = (text: string): void => {
    const again = element("button", "", "Try again");
    again.type = "button";
    again.addEventListener("click", () => void load(shown.size === 0));
    empty.replaceChildren(text, again);
    empty.hidden = false;
  };

  /** Loads the first page for a new search or kind, or the next page at the end of the list. */
  async function load(first: boolean): Promise<void> {
    const mine = ++request;
    loading = true;
    const text = input.value.trim();
    const kind = (find.elements.namedItem("kind") as RadioNodeList).value as FileKind;
    if (first && shown.size === 0) {
      empty.textContent = "Looking for files on the Desktop...";
      empty.hidden = false;
    }
    const res = await fetch(filesUrl({ search: text, kind, offset: first ? 0 : received }), { credentials: "same-origin" }).catch(() => null);
    const body = (await res?.json().catch(() => null)) as { files?: ListedFile[]; more?: boolean; error?: string } | null;
    // The owner typed more in the meantime.
    if (mine !== request) return;
    loading = false;
    if (!res?.ok || !Array.isArray(body?.files)) {
      more = false;
      if (first) {
        rows.replaceChildren();
        shown.clear();
      }
      problem(body?.error === "desktop_session_required" ? "Sign in to the desktop again to see your files." : "The list of files could not be loaded.");
      return;
    }
    if (first) {
      rows.replaceChildren();
      shown.clear();
      received = 0;
    }
    received += body.files.length;
    more = body.more === true;
    for (const file of body.files) {
      // A file that changed between two pages moves to the top, so the next page can repeat a file.
      const id = `${file.root}:${file.path}`;
      if (shown.has(id)) continue;
      shown.add(id);
      rows.append(fileRow(file, open));
    }
    empty.hidden = shown.size > 0;
    if (shown.size === 0) empty.textContent = emptyText(text, kind);
    nextPage();
  }

  /** The end of the list comes near, so the owner never waits for the next page. */
  function nextPage(): void {
    if (more && !loading && end.getBoundingClientRect().top < page.getBoundingClientRect().bottom + 800) void load(false);
  }
  page.addEventListener("scroll", nextPage, { passive: true });
  window.addEventListener("resize", nextPage);

  let wait = 0;
  input.addEventListener("input", () => {
    window.clearTimeout(wait);
    wait = window.setTimeout(() => void load(true), SEARCH_WAIT_MS);
  });
  void load(true);
  return [find, section];
}
