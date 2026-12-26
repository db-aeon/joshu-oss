# Office (ArozOS desktop app)

**Office** makes new Word, Excel, and PowerPoint files, and opens the Word, Excel, PowerPoint, CSV, and Markdown files of the owner Desktop (`.docx`, `.xlsx`, `.pptx`, `.csv`, `.md`) in the office editor, ONLYOFFICE Docs Community, which runs on the box. The owner edits the file in the desktop window, and the box saves it back to the same file. Next to a Word, Excel, or PowerPoint file, the Office panel is a chat with the companion, which suggests changes that the owner approves or denies. The design and the reasons are in [`technical-reference/office-editor.md`](technical-reference/office-editor.md).

## Stack

| Layer | Path |
|-------|------|
| Desktop UI | `apps/office/` → `dist/office-app/` → `arozos/subservice/office-app/app/` |
| ArozOS subservice | `arozos/subservice/office-app/` (module name `Office`) |
| Office routes | `src/office/` → `/joshu/api/office/config`, `/joshu/api/office/files`, `/joshu/api/office/new`, `/joshu/api/office/rename`, `/joshu/api/office/file`, `/joshu/api/office/callback`, and the routes of the Office panel (`src/office/panelRoutes.ts`) |
| Office panel | `apps/office/src/panel/`, with the chat of jChat from `packages/jchat` ([`technical-reference/jchat.md`](technical-reference/jchat.md)) |
| Office bridge | `apps/office/public/bridge/`, a hidden plugin of the office editor ([README](../apps/office/public/bridge/README.md)) |
| Tools of the companion | Hermes plugin `.hermes/plugins/joshu-office/` (`office_read`, `office_suggest`) and skill `arozos/subservice/office-app/skills/office-gui/` |
| Office start page | `apps/office/src/startPage.ts` and `startPage.css` |
| Blank files | `arozos/new-files/` → `system/newitem/` of ArozOS at each box start |
| Desktop shortcut | `Office.shortcut`, icon `arozos/icons/office.png` → `img/joshu/office.png` (see [`arozos-desktop-shortcuts.md`](arozos-desktop-shortcuts.md)) |
| Office editor | ONLYOFFICE Docs Community, started by `scripts/lib/office-editor.sh`; Caddy serves it under `/onlyoffice/` |
| Default app script | `arozos/web-overlays-vanilla/aroz-file-type-defaults.js` |
| Office convert command | `scripts/office-convert.mjs`, installed as `/usr/local/bin/soffice` |

The app folder is `office-app`, not `office`, and the office editor is under `/onlyoffice/`, not `/office/`. ArozOS ships its own office apps (Docs, Sheets, Slides) under `/Office/`, and Caddy matches paths without regard to case, so `/office/` would take their requests.

## Behavior

- **Opening a file.** When the owner double-clicks a Word, Excel, PowerPoint, or CSV file, or chooses Office for a Markdown file, the desktop opens the Office app. The Office app asks `GET /joshu/api/office/config` for the editor config of the file and loads the editor with it. The config holds a file link and a save link on `127.0.0.1`, and the office editor secret signs all of it.
- **Opening the app from its icon.** The desktop has an Office icon. Opened without a file, the Office app shows the Office start page. It has three parts from top to bottom: the buttons **Document**, **Spreadsheet**, and **Presentation** for a new file; a search field and the choice **All**, **Documents**, **Spreadsheets**, or **Presentations**, which stay in view while the owner scrolls; and the list of files, newest first, with the folder and the change time of each. The page uses the box UI tokens, follows the light or dark look of the computer, and works with the keyboard alone. On a phone, the page has no buttons for a new file.
- **The file list.** `GET /joshu/api/office/files` takes a part of the name (`q`), a kind (`kind`), and a start (`offset`), and answers with 200 files at a time. It looks at most 5 levels of subfolders deep. It skips hidden files, hidden folders, symbolic links, mail mirrors, calendar mirrors, triage stubs, and `HERMES.md`.
- **New files.** A button on the Office start page puts a blank file on the owner Desktop, for example `Untitled document.docx`, and opens it in the same window. **File**, **Create New** in an open file does the same in a new window, with the kind of the open file. The menu **New** of the desktop has the same three blank files.
- **Renaming.** **File**, **Rename** in an open file gives the file a new name in its folder. The type stays. When the name is taken, the new name gets a number. The edits, the suggestions, and the chat stay with the file. A rename of an open file on the desktop does not tell Office, so the next save writes a file with the old name.
- **A first draft.** The companion can write a draft into a blank Word file. Each title, heading, and paragraph of the draft is a suggestion.
- **Default app.** After the desktop loads, `aroz-file-type-defaults.js` makes the Office app the default app of `.docx`, `.xlsx`, `.pptx`, and `.csv`, when the type has no default yet or its default is one of the ArozOS office apps (Docs, Sheets, Slides). The default app of `.md` is jNotes ([`jnotes-arozos-app.md`](jnotes-arozos-app.md)). Where the Office app was the default app of `.md`, the script replaces it one time for each owner. It keeps a marker of that switch in the ArozOS user preferences (key `joshu/jnotes/md-default-switched`), so the switch happens once in all browsers. After the switch, a default that the owner chooses, the Office app included, stays. The owner can still open a file with another app from the file manager.
- **Saving.** The office editor saves when the owner closes the file, or when the owner clicks Save. It posts the save callback to the box, and the box downloads the edited file and replaces the file in one step.
- **CSV and Markdown.** ONLYOFFICE edits these two types with loss. A `.csv` file keeps the values of the first sheet only, and a `.md` file keeps only what Markdown can hold, so front matter and some layout can change. The office editor does not get the folder of the file, so it shows no image that a `.md` file links to, and a save replaces the image link with a placeholder. The box writes the file back in its own type, with the same name: when the office editor hands back an `.xlsx` or `.docx` file, the box converts it back first. To keep every part of a Markdown note, open it in jNotes.
- **Phones.** On a phone, the office editor opens the file for viewing only. The Community edition has no phone editing.
- **The Office panel.** When the owner opens a `.docx`, `.xlsx`, or `.pptx` file on a computer, the Office panel shows to the right of the file. The owner writes what to change, and the companion reads the open file and makes office suggestions: the place, the old and the new content or format, and a reason. **Approve** puts the change into the file, and **Deny** leaves the old content. A click on a suggestion shows its place in the file. In a Word file, the suggestion also shows as a tracked change with the name of the companion. In Excel and PowerPoint, the file changes only at Approve, and a suggested formula shows its old and new result. A button hides the panel, and the browser remembers the choice. The companion cannot approve a suggestion. The chat is the one of jChat, with step cards, files, stop, and edit. Each file has its own chat, which comes back when the owner opens the file again, and which jChat lists with the name of the file.
- **Changes without a question.** The owner can choose in the Safety app, setting **Changes in Office**, or in the menus next to **Approve** and **Deny**, that the companion makes changes without asking or makes none. The panel lists each change that is in the file, and **Undo** puts the old version back. See [the setting](technical-reference/office-editor.md#the-setting-changes-in-office).
- **Open suggestions.** The box keeps them in `<Joshu state>/office/suggestions/`, so they are in the panel when the owner opens the file again. A record goes away 90 days after the last open of its file, or when the file is gone for 30 days.
- **Another writer.** When the companion or a scheduled job writes a file while the owner has it open, Office shows a notice, and the edits of the owner go into a copy next to the file, `<name> (your version).<type>`. The check works for all five file types.
- **The companion outside of the panel.** The companion keeps making files with its own tools. Its office skill renders a deck or a document with `soffice` (the office convert command) and looks at each page before it delivers the file. See [`hermes-integration.md`](hermes-integration.md#disabled-skills-product-denylist).

## Operations

- **Turn it off:** set `JOSHU_OFFICE_EDITOR=0` in the instance config and restart the box. The box then starts no office editor, box health reports component `office` as `off`, and `soffice` exits with an error.
- **Health:** `GET /joshu/api/instance/health` has component `office` with state `up`, `down`, or `off`. It never changes `healthy`.
- **Use:** `<Joshu state>/office/use.jsonl` has one line for each new file (kind `created`), the first open of a new file on a later day (`reopened`), each opened file, each request in the panel, and each suggestion, decision, and undo, with the time, the file type, and the kind. It holds no file name and no text.
- **Local test:** `scripts/office-dev-server.mjs` serves the app with a real office editor in a container. `npm run test:office-bridge` and `npm run test:office-panel` run against it. `npm run test:office-panel -- start create rename windows` checks the Office start page, new files, and renaming. With `OFFICE_DEV_API`, the companion of a Joshu API answers in the panel, and the server also has jChat under `/hermes-chat/`.
- **Logs:** `<data root>/logs/office.log`, or `scripts/box-diagnostics.mjs` with `logs source=office`.
- **Memory:** about 0.4 GB with one file open.
- **Only in single-container mode.** A box on a Compose host has no office editor.
