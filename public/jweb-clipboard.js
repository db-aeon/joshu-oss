/**
 * Paste and Copy of jWeb.
 *
 * Paste reads the clipboard of the owner's computer and sends the text to the focused field of the
 * page in the shared browser. Copy reads the selection of that page and writes it to the clipboard
 * of the owner's computer. When the browser of the owner refuses clipboard access, a one-line box
 * takes the paste keys (or shows the text to copy), and the box hides again after the paste.
 *
 * The function takes its page elements, the clipboard, and the two server calls as arguments, so
 * `scripts/test-jweb-controls.mjs` runs it without a browser.
 */

export const CLIPBOARD_NOTES = {
  empty: "The clipboard has no text. Copy the text on this computer first, then click Paste.",
  pasteFailed: "The paste did not work. Click a field in the page, then try again.",
  copied: "Copied.",
  nothingSelected: "Select text in the page first, then click Copy.",
  copyFailed: "The copy did not work. Try again.",
};

const BOX_LABELS = {
  paste: "Paste here",
  copy: "Copy this text",
};

export function createClipboardControls({
  pasteBtn,
  copyBtn,
  box,
  boxInput,
  boxLabel,
  boxClose,
  clipboard,
  ClipboardItemCtor,
  insertText,
  readSelection,
  note = () => {},
}) {
  let boxMode = "";

  function hideBox() {
    boxMode = "";
    box.hidden = true;
    boxInput.value = "";
  }

  function showBox(mode, text = "") {
    boxMode = mode;
    boxLabel.textContent = BOX_LABELS[mode];
    boxInput.value = text;
    boxInput.readOnly = mode === "copy";
    box.hidden = false;
    boxInput.focus();
    if (mode === "copy") boxInput.select();
  }

  /** Sends text to the focused field of the page in the shared browser. */
  async function pasteText(text) {
    if (!text) {
      note(CLIPBOARD_NOTES.empty);
      return false;
    }
    try {
      await insertText(text);
      return true;
    } catch (err) {
      console.warn("[jweb] paste failed:", err?.message || err);
      note(CLIPBOARD_NOTES.pasteFailed);
      return false;
    }
  }

  async function paste() {
    let text;
    try {
      if (!clipboard || typeof clipboard.readText !== "function") throw new Error("no clipboard access");
      text = await clipboard.readText();
    } catch {
      // The browser of the owner refused, or has no clipboard access: the owner pastes into the box.
      showBox("paste");
      return false;
    }
    return pasteText(text);
  }

  async function copy() {
    let text = "";
    let empty = false;
    const selection = Promise.resolve()
      .then(() => readSelection())
      .then((value) => {
        text = typeof value === "string" ? value : "";
        if (!text) {
          empty = true;
          throw new Error("nothing selected");
        }
        return text;
      });
    try {
      if (ClipboardItemCtor && clipboard && typeof clipboard.write === "function") {
        // Safari allows a clipboard write only inside the click. An item with a promise keeps the
        // write inside the click while the page selection comes from the server.
        const item = new ClipboardItemCtor({
          "text/plain": selection.then((value) => new Blob([value], { type: "text/plain" })),
        });
        await clipboard.write([item]);
      } else {
        const value = await selection;
        if (!clipboard || typeof clipboard.writeText !== "function") throw new Error("no clipboard access");
        await clipboard.writeText(value);
      }
      note(CLIPBOARD_NOTES.copied);
      return true;
    } catch (err) {
      await selection.catch(() => undefined);
      if (empty) {
        note(CLIPBOARD_NOTES.nothingSelected);
      } else if (text) {
        // The browser of the owner refused the write: show the text, and the owner copies it with the keys.
        showBox("copy", text);
      } else {
        console.warn("[jweb] copy failed:", err?.message || err);
        note(CLIPBOARD_NOTES.copyFailed);
      }
      return false;
    }
  }

  pasteBtn.addEventListener("click", () => void paste());
  copyBtn.addEventListener("click", () => void copy());
  boxClose.addEventListener("click", hideBox);

  boxInput.addEventListener("paste", (event) => {
    if (boxMode !== "paste") return;
    const text = event.clipboardData?.getData("text/plain") ?? "";
    event.preventDefault();
    hideBox();
    void pasteText(text);
  });
  boxInput.addEventListener("copy", () => {
    // Let the browser copy the selected text first, then hide the box.
    if (boxMode === "copy") setTimeout(hideBox, 0);
  });
  boxInput.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      hideBox();
      return;
    }
    if (event.key === "Enter" && boxMode === "paste") {
      // The owner typed the text into the box.
      event.preventDefault();
      const text = boxInput.value;
      hideBox();
      if (text) void pasteText(text);
    }
  });

  return { paste, copy, pasteText, hideBox, boxMode: () => boxMode };
}
