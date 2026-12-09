# Office (ArozOS desktop app)

**Office** opens the Word, Excel, PowerPoint, CSV, and Markdown files of the owner Desktop (`.docx`, `.xlsx`, `.pptx`, `.csv`, `.md`) in the office editor, ONLYOFFICE Docs Community, which runs on the box. The owner edits the file in the desktop window, and the box saves it back to the same file. The design and the reasons are in [`technical-reference/office-editor.md`](technical-reference/office-editor.md).

## Stack

| Layer | Path |
|-------|------|
| Desktop UI | `apps/office/` → `dist/office-app/` → `arozos/subservice/office-app/app/` |
| ArozOS subservice | `arozos/subservice/office-app/` (module name `Office`) |
| Office routes | `src/office/` → `/joshu/api/office/config`, `/joshu/api/office/files`, `/joshu/api/office/file`, `/joshu/api/office/callback` |
| Desktop shortcut | `Office.shortcut`, icon `arozos/icons/office.png` → `img/joshu/office.png` (see [`arozos-desktop-shortcuts.md`](arozos-desktop-shortcuts.md)) |
| Office editor | ONLYOFFICE Docs Community, started by `scripts/lib/office-editor.sh`; Caddy serves it under `/onlyoffice/` |
| Default app script | `arozos/web-overlays-vanilla/aroz-office-defaults.js` |
| Office convert command | `scripts/office-convert.mjs`, installed as `/usr/local/bin/soffice` |

The app folder is `office-app`, not `office`, and the office editor is under `/onlyoffice/`, not `/office/`. ArozOS ships its own office apps (Docs, Sheets, Slides) under `/Office/`, and Caddy matches paths without regard to case, so `/office/` would take their requests.

## Behavior

- **Opening a file.** When the owner double-clicks one of the five file types, the desktop opens the Office app. The Office app asks `GET /joshu/api/office/config` for the editor config of the file and loads the editor with it. The config holds a file link and a save link on `127.0.0.1`, and the office editor secret signs all of it.
- **Opening the app from its icon.** The desktop has an Office icon. Opened without a file, the Office app lists the Word, Excel, PowerPoint, CSV, and Markdown files of the owner Desktop and its subfolders, newest first, with the folder and the change time of each. A click on a file opens it. The list (`GET /joshu/api/office/files`) looks at most 5 levels of subfolders deep, skips hidden files, hidden folders, and symbolic links, and shows at most the 200 newest files. The app says so when a limit cut the list. The app offers no new blank file.
- **Default app.** After the desktop loads, `aroz-office-defaults.js` makes the Office app the default app of the five file types, when the type has no default yet or its default is one of the ArozOS office apps (Docs, Sheets, Slides). For `.md`, it also replaces jNotes one time for each owner. It keeps a marker of that switch in the ArozOS user preferences (key `joshu/office/md-default-switched`), so the switch happens once in all browsers. After the switch, a default that the owner chooses, jNotes included, stays. The owner can still open a file with another app from the file manager.
- **Saving.** The office editor saves when the owner closes the file, or when the owner clicks Save. It posts the save callback to the box, and the box downloads the edited file and replaces the file in one step.
- **CSV and Markdown.** ONLYOFFICE edits these two types with loss. A `.csv` file keeps the values of the first sheet only, and a `.md` file keeps only what Markdown can hold, so front matter and some layout can change. The box writes the file back in its own type, with the same name: when the office editor hands back an `.xlsx` or `.docx` file, the box converts it back first. To keep every part of a Markdown note, open it in jNotes.
- **Phones.** On a phone, the office editor opens the file for viewing only. The Community edition has no phone editing.
- **The companion.** The companion keeps making files with its own tools. Its office skill renders a deck or a document with `soffice` (the office convert command) and looks at each page before it delivers the file. See [`hermes-integration.md`](hermes-integration.md#disabled-skills-product-denylist).

## Operations

- **Turn it off:** set `JOSHU_OFFICE_EDITOR=0` in the instance config and restart the box. The box then starts no office editor, box health reports component `office` as `off`, and `soffice` exits with an error.
- **Health:** `GET /joshu/api/instance/health` has component `office` with state `up`, `down`, or `off`. It never changes `healthy`.
- **Logs:** `<data root>/logs/office.log`, or `scripts/box-diagnostics.mjs` with `logs source=office`.
- **Memory:** about 0.4 GB with one file open.
- **Only in single-container mode.** A box on a Compose host has no office editor.
