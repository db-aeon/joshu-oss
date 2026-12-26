# Office editor

## Purpose

The office editor lets the owner make, open, and edit the Word, Excel, PowerPoint, CSV, and Markdown files of the owner Desktop in a desktop window of the box, and saves each edit back to the same file. A new file is a blank Word, Excel, or PowerPoint file. The editor is ONLYOFFICE Docs Community, unchanged, running inside the box container. The same editor also renders and converts files for the companion, so the companion can look at a deck before it delivers it. Next to a Word, Excel, or PowerPoint file, the companion works on the open file with the owner: it suggests changes, and the owner approves or denies each one.

How the owner uses the Office app is in [`office-arozos-app.md`](../office-arozos-app.md).

## Motivation

These constraints shaped the design:

- The companion makes `.docx`, `.xlsx`, and `.pptx` files, and mail brings more of them, but the box had no way to open them. The owner had to download each file.
- A box runs as one container on an Agent37 sandbox under gVisor, with no Docker inside and no second container. The editor has to run as processes of the box.
- Memory is the cost of a sandbox. The editor has to fit next to the rest of the box in 8 GB.
- ONLYOFFICE Docs Community is AGPL v3. Running it unchanged asks only for the license notice and a link to the source. The Community edition has no multitenancy, no phone editing, and no white labeling; those are paid editions.
- The Hermes office skill renders decks and documents with `soffice` (LibreOffice) to check them, and recalculates workbooks the same way. The box had no `soffice`, so the skill skipped these checks.

## Architecture

![Architecture diagram: the Office app in the desktop of the owner asks the Joshu API for a signed editor config through Caddy and loads the editor from the nginx of ONLYOFFICE under /onlyoffice/. docservice downloads the file from the Joshu API and posts the save callback to it on loopback, both signed with the office editor secret, and the Joshu API replaces the file on the owner Desktop. A Hermes worker converts and renders files through the Conversion API with the office convert command.](diagrams/office-editor.svg)

Source of the diagram: [`diagrams/office-editor.json`](diagrams/office-editor.json).

The parts:

- **ONLYOFFICE package.** The runtime stage of `deploy/Dockerfile` installs Debian package `onlyoffice-documentserver` at a pinned version and checksum. Version 10.0 depends on nginx, curl, openssl, iproute2, logrotate, xxd, and the Microsoft core fonts from Debian `contrib`, and needs no database, no RabbitMQ, and no supervisor. The build makes the font lists and theme images, because at first start they took about 10 minutes, and removes the example app.
- **Start function** (`scripts/lib/office-editor.sh`). `vps-start.sh` runs `office_editor_run` with `run_supervised office`. The function writes `local.json` of ONLYOFFICE from the office editor secret and the loopback address of docservice (in ONLYOFFICE 10.0, docservice listens on all interfaces unless `local.json` names an address), sets the nginx of ONLYOFFICE to `127.0.0.1:8793` with 1024 connections and no access log, and starts docservice (`127.0.0.1:8000`), the converter, and nginx. When one of the three ends, it ends the other two, so the loop starts all three again. The log is `<data root>/logs/office.log`.
- **Office editor secret.** `JOSHU_OFFICE_JWT_SECRET` in the instance config, 32 random bytes in hex. The start script adds it when the key is missing, before it loads the instance config, so the Joshu API and the office editor read the same value. It lives under the data root and stays across image updates.
- **Caddy route.** `handle_path /onlyoffice/*` proxies to `127.0.0.1:8793` with `X-Forwarded-Prefix: /onlyoffice`, `X-Forwarded-Proto: https`, and `X-Forwarded-Host`. The office editor builds its own links from these headers.
- **Office routes** (`src/office/`). `GET /api/office/config` answers the Office app with the editor config. `GET /api/office/files` answers the Office app with the list of files that it opens (`src/office/fileList.ts`). `POST /api/office/new` makes a new file, and `POST /api/office/rename` gives an open file a new name (`src/office/newFiles.ts`). `GET /api/office/file` gives the office editor the bytes of the file. `POST /api/office/callback` takes the save callback. All tokens are HS256 with the office editor secret (`jose`).
- **Office app** (`apps/office/`, `arozos/subservice/office-app/`). A static desktop app that reads the file that the owner opened, asks for the editor config, and starts `DocsAPI.DocEditor`. Opened from its desktop icon without a file, it shows the Office start page (`apps/office/src/startPage.ts`): three buttons for a new file, and below them the file list with a search and a choice of the kind. The desktop shortcut `Office.shortcut` comes from `install_office_shortcuts` in `scripts/lib/arozos-desktop-shortcuts.sh`.
- **Blank files** (`arozos/new-files/`). One Word, one Excel, and one PowerPoint file without content. The route for a new file copies them from there. The image also puts them into the ArozOS template, and each box start copies them to `system/newitem/` of ArozOS, the folder that the menu **New** of the desktop reads.
- **Office panel** (`apps/office/src/panel/`). The chat with the companion and the cards of the office suggestions, to the right of a `.docx`, `.xlsx`, or `.pptx` file on a computer. Section "Working with the companion" describes it.
- **Office bridge** (`apps/office/public/bridge/`). Our hidden plugin of the office editor. It does the work inside the open file for the Office panel.
- **Plugin `joshu-office`** (`.hermes/plugins/joshu-office/`). The Hermes tools `office_read` and `office_suggest`.
- **Default app script** (`arozos/web-overlays-vanilla/aroz-file-type-defaults.js`). Sets the Office app as the default app of `.docx`, `.xlsx`, `.pptx`, and `.csv`, and jNotes as the default app of `.md`, with the session of the owner. It switches `.md` from the Office app to jNotes one time, with a marker in the ArozOS user preferences.
- **Office convert command** (`scripts/office-convert.mjs`, installed as `/usr/local/bin/soffice`). Takes the LibreOffice arguments that the Hermes office skill uses and converts with the Conversion API of the office editor.
- **Health** (`officeEditorHealth` in `src/office/officeEditor.ts`). Component `office` of box health, with state `up`, `down`, or `off`. State `up` needs both the healthcheck of ONLYOFFICE and the editor script `api.js` on port 8793, because the healthcheck answers also when `api.js` was never built.

## Theory of operation

### Opening a file

1. The owner double-clicks `brief.docx`. ArozOS opens the default app of `.docx`, the Office app, with the path of the file in the URL hash.
2. The Office app sends `GET /joshu/api/office/config?root=files&path=...&type=desktop` with the session cookie of the desktop. On a phone it sends `type=mobile`.
3. The office routes check the session with ArozOS, the path (it must resolve under the owner Desktop), and the file type. They build the editor config:
   - The document key names the editing session. A new key is a hash of the path, the size, and the change time of the file, so a file that the companion changed opens with the new content. While the office editor still has the file open and nobody else changed it, the config gives the key of the open session again (`src/office/sessions.ts`). A reload then joins this session with its edits. With a new key, the old session would write its last edits over the file that the new session already loaded. When the office editor already closes the session, it refuses the key. The Office app then asks for the config again with this key in `outdated`, and the route waits until the last save of the session is on the disk and gives a new key.
   - The file link and the callback link point to `http://127.0.0.1:8788/joshu/api/office/...`. Each carries a token with the root, the path, and an end time: 1 hour for the file link, 7 days for the callback link.
   - The whole config is signed into its field `token`. ONLYOFFICE takes each field from the token, so the browser cannot change the file link or the mode.
4. The Office app loads `/onlyoffice/web-apps/apps/api/documents/api.js` and starts the editor with the config.
5. docservice checks the token and downloads the file from the file link on loopback. The file route accepts only a direct localhost request with a valid file token.

### Opening the Office app without a file

1. The owner double-clicks the Office icon. ArozOS opens the Office app with no file in the URL hash.
2. The Office app sends `GET /joshu/api/office/files` with the session cookie of the desktop. The route has the same session check as the editor config.
3. The route walks the owner Desktop and its subfolders and answers the `.docx`, `.xlsx`, `.pptx`, `.csv`, and `.md` files, newest first. It looks at most 5 levels of subfolders deep. It skips hidden files, hidden folders, symbolic links, the folders `connectors` and `Triage` of the companion files, where mail mirrors, calendar mirrors, and triage stubs are, and `HERMES.md` on the Desktop. The parameters `q` (a part of the name) and `kind` (documents, spreadsheets, or presentations) limit the list. One answer has 200 files and the flag `more`, and the Office app asks for the next part with `offset` when the owner scrolls to the end. The box keeps the result of one walk for 10 seconds. A file under the folder of the companion files gets root `files`, as a double-click gives, so both ways of opening the file give the same document key.
4. The Office app shows the name, the folder, and the change time of each file. When the owner clicks a file, the app writes the file into the URL hash, so that a reload opens the same file, and opens the file as in "Opening a file".

### Making a new file

1. The owner clicks **Document**, **Spreadsheet**, or **Presentation** on the Office start page. The app turns the three buttons off and sends `POST /joshu/api/office/new` with the kind.
2. The route checks the session and the office editor secret. It copies the blank file of this kind to the owner Desktop as `Untitled document.docx`, or with the next free number when the name is taken. It sets aside what an earlier file with the same path left: its office suggestions and the link to its chat.
3. The Office app writes the path of the new file into its address and opens the file as in "Opening a file".

**Create New** in the menu **File** of the office editor takes the same way for a file of the same kind as the open one, and the Office app opens it in a new desktop window. The menu **New** of the desktop does not use this route. ArozOS copies the blank file itself and lets the owner type the name.

### Renaming an open file

1. The owner chooses **Rename** in the menu **File** of the office editor and types a name. The office editor gives the name to the Office app (event `onRequestRename`), which sends it with the document key to `POST /joshu/api/office/rename`.
2. The route cleans the name, keeps the file type, and finds a free name in the same folder. Without a pause in between, it renames the file and changes the path in the editing session, in the list of open windows, in the record of the office suggestions, in the index of jChat sessions, and in the list of new files.
3. The route sends the new title to the office editor with the command `meta` of its command service. The editor then shows the new name in each window of the file and tells each Office app about it (event `onMetaChange`).
4. Each Office app changes its address, its title, the scope of its chat, and its event stream to the new path. When the command failed, the app that asked loads its page again. It joins the same editing session with its edits and shows the new name.

### Saving a file

1. When the owner closes the file (status 2) or clicks Save (status 6), docservice posts the save callback to the callback link, with a token of its own over the callback body.
2. The callback route checks the link token and the body token. It takes the path of the file from the editing session of the document key, so a save after a rename goes to the new name. It uses the path in the callback link only for a document key that the box does not know. It downloads the edited file from the link in the body, after it changes a link under `https://<host>/onlyoffice/` to the same path on `127.0.0.1:8793`. It refuses a link that is neither under `/onlyoffice/` nor on loopback.
3. When the type of the edited file differs from the type of the owner file, as for a `.csv` or `.md` file that the editor hands back as `.xlsx` or `.docx`, the route asks the Conversion API to convert it back first.
4. The route compares the file on the disk with the hash that it recorded for this document key when the file opened and at each save. When they differ, another writer changed the file, and the edits go to the owner copy `<name> (your version).<type>` next to the file. Later saves of the same session go to the same copy.
5. The route writes the bytes to a temporary file in the same folder and renames it over the file, so no reader sees a part of it. It answers `{"error":0}`. When the download, the conversion, or the write fails, it keeps the old file and answers `{"error":1}`, and the office editor keeps the edits and tries again.

### Rendering for the companion

The Hermes office skill runs, for example, `soffice --headless --convert-to pdf --outdir out deck.pptx`, then `pdftoppm` to split the PDF into slide images, and then `vision_analyze` on each image. The office convert command serves `deck.pptx` on a random loopback port for the time of the call, sends a signed request to the Conversion API, downloads the result, and writes `out/deck.pdf`. It reads the office editor secret from its environment or from the instance config. When the office editor is off or down, it exits with a message and writes no file, and the skill reports that it could not render.

## Working with the companion

The owner writes a request in the Office panel, and the companion answers with office suggestions: a place, the old content, the new content, and a reason. The file changes only when the owner clicks **Approve**, unless the owner chose to get the changes without being asked.

### Data flow of a request

1. The Office app makes a random panel id for the window and opens the event stream `GET /joshu/api/office/events`. The box answers with the setting "Changes in Office" and the stored suggestions of the file.
2. The owner writes a message. The panel sends it through the jChat relay (`/joshu/api/jchat/ws`, see [jchat.md](jchat.md)), with the state of the app: the panel id, the name and the type of the file, the selection with at most 8,000 characters, and the setting "Changes in Office". The relay puts the instructions of the Office app and this state into `api_text`, so the chat keeps only the words of the owner.
3. The companion calls `office_read` or `office_suggest` with the panel id. Plugin `joshu-office` posts the call to `POST /joshu/api/office/tool`, which accepts only a direct localhost request.
4. The Joshu API (`src/office/panelHub.ts`) sends the call as event `ask` to the window with this panel id and waits at most 20 seconds. When the window is closed, the tool answers that the file is not open anymore.
5. The Office panel gives the call to the office bridge with `postMessage`, and the bridge runs it in the open file. `office_read` gives numbered paragraphs (Word), the content and the shown value of each cell (Excel), or numbered paragraphs for each slide (PowerPoint), in parts of at most 20,000 characters. With `formats: true`, it also gives the format. `office_suggest` looks for the old content only at the named place and answers for each change whether the suggestion was made. A change can have new content, a new format, or both.
6. The panel posts the answer to `POST /joshu/api/office/answer`. The Joshu API stores the suggestions that were made, tells each window of the file about them, and returns the answer to the tool.
7. For a suggested formula, the panel asks the editor for a copy of the open file and posts the link to `POST /joshu/api/office/formula-results`. The document builder of the office editor sets the formula in the copy, and the card shows the old and the new result.

### The setting "Changes in Office"

The owner has one setting for all Office files, in the Safety app and in the menus next to **Approve** and **Deny**. The box keeps it as `JOSHU_OFFICE_CHANGES` in the settings file of the Safety app (`src/office/changeMode.ts`), and event `setting` tells each open window about a change.

| Value | What happens |
|-------|---------|
| `ask` | The owner decides on each suggestion. This is the value until the owner changes it |
| `apply` | The box stores each new suggestion with the decision "approved", and the window that made it puts it into the file at once, with the same checks as a click on **Approve**. The tool waits up to 15 seconds and tells the companion which changes are in the file. The panel lists each change with **Undo** |
| `off` | `office_suggest` refuses and tells the companion where the owner can change the setting. `office_read` still works |

### Data flow of a decision

1. The owner clicks **Approve** or **Deny**. The panel posts the decision to `POST /joshu/api/office/suggestions/decide`. The request goes out also when the owner closes the window right after the click.
2. The office bridge applies the decision in the open file, reads the place again, and gives back the state that it found.
3. The panel calls the save function of the editor. The editor drops a save while an earlier save runs, so the panel asks again until the editor takes it. After the editor reports that it sent the change to docservice (event `onDocumentStateChange`), the panel posts the state to `POST /joshu/api/office/suggestions/finish`.
4. When the window closed before step 3 ended, the record on the box has a decision and no state. At the next open, the panel applies the decision, or finds that the file has it already. In Word, the tracked change itself can be missing when the window closed within about a second. The bridge then makes it again from the record, in the paragraph that it was in, and refuses it when this paragraph changed.

5. **Undo** goes the same way back. At step 2, the bridge also gives back what it replaced: the old runs or the old cell contents with their format, and the new content. The box keeps this data with the suggestion. When the owner clicks **Undo**, the bridge looks for the new content at its place and puts the old part back. When the place changed in the meantime, the bridge changes nothing, and the panel says so.

| State | Meaning |
|-------|---------|
| `open` | The owner has not decided, or the decision is not in the file yet |
| `approved`, `denied` | The decision is in the file |
| `refused` | The content at the place changed, so the bridge did not write over it. The card offers **Ask again** |
| `withdrawn` | A newer suggestion for the same place replaced it |
| `undone` | The owner took an approved change back, and the old version is in the file |

### Records on the box

| Path under `<Joshu state>/office/` | Content |
|------|---------|
| `suggestions/<hash of the path>.json` | The path of the file, the hash of its last saved content, and the suggestions. A record goes away 90 days after the last open, or when the file is gone for 30 days |
| `sessions.json` | For each document key, the file, the hash of its content, and the owner copy after a conflict |
| `use.jsonl` | One line for each new file, opened file, request, suggestion, decision, and undo: the time, the file type, and the kind. A change that was made without a question has the kind `applied`, a new file `created`, and the first open of a new file on a later day `reopened`. No file name and no text |
| `new-files.json` | The path and the day of each file that the owner made in Office, until the file is opened on a later day, at most 60 days |

### Why it works this way

**2026-12-15: a draft goes above the empty paragraph of a blank file.** A blank Word file has one empty paragraph, and `office_read` leaves empty paragraphs out, so the companion had no place to name. Now the answer for a blank file says that it is blank and gives the number of this paragraph. The bridge puts new paragraphs at this place before it and not after it. The first line of the draft is then the first line of the file, and the owner can go on typing in the empty line at the end. The alternative was to remove the empty paragraph after **Approve**. **Deny** and **Undo** would have to bring it back, and the file would have no paragraph for a moment.

**2026-12-14: the format is a part of a suggestion.** After the first test on a box, the owner wanted changes of the format too. `office_suggest` takes a format next to the new content, so a new heading is one suggestion and not two. In Word, a suggestion for the format is not a tracked change, because ONLYOFFICE shows a tracked format only as a note at the margin, and its accept function has the defect that the entry about the own write of the bridge describes. Code from the model that runs in the editor would allow each format, but the bridge could not check it, show it on a card, or undo it.

**2026-12-14: one setting for all files, and only the owner changes it.** The owner does not want to make the same choice again in each file, so the setting is for the box and is in the Safety app. The routes that change it refuse a direct localhost request without the session of the owner, because a command of the companion can send one, and the terminal secrets guard refuses a command that writes the settings file. With `apply`, a suggestion takes the same way into the file as after a click, so there is one set of checks and one record for each change. Text in a file that comes from a stranger can then change this open file, and at most this file. The list with **Undo** and the guards for email and other tools stay.

**2026-12-14: Undo of our own.** The undo function of the editor goes back only in order, takes back also what the owner typed after the change, and is empty after a close. The bridge keeps the old part of each change instead, and puts it back only when the new content is still there.

**2026-12-13: the Office panel is our page next to the editor, and a hidden plugin is the bridge.** Our page gives us full control over the panel, and the plugin interface is part of the Community edition. The Automation API of ONLYOFFICE would do the work of the bridge, but it needs the paid Developer edition. A panel inside the editor as a visible plugin has less room and shows the plugin frame of ONLYOFFICE. The AI plugin of ONLYOFFICE talks to a model provider directly, without the companion, its memory, and its guards.

**2026-12-13: the Office panel uses the chat of jChat.** The messages, step cards, composer, files, questions, owner prompt cards, and the connection to the box come from `packages/jchat`, which the jChat window uses too. The panel adds only the suggestion cards, the line with the selection, and the button that hides it. Each file has its own chats, and the box finds the last one when the owner opens the file again. The first version used the AG-UI panel of jMail and jNotes (`@joshu/app-agent`). It was replaced before the release, because that panel has an older look and no step cards, stop, edit, or files, and it needed a layout of its own for Office. A copy of the jChat parts in the Office app was rejected, because each later fix would be needed twice.

**2026-12-13: two tools that wait for the window.** The tool `app_gui_action` answers the model before the browser runs the action, so the model would claim suggestions that were never made. `office_read` and `office_suggest` wait for the answer of the window. Two other ways were rejected: the whole file in the state of each message is too long for a big file, and a read of the file on the disk misses the edits that are not saved. Hermes gives no session id to a tool handler, so the panel id in the call finds the right window.

**2026-12-13: a place, the old content, and the new content.** The bridge refuses a change when the old content is not at the place or is there more than once, and the model learns it. If the model sent the whole new text instead, it would write the whole file again for one word, and each small slip would become a change.

**2026-12-13: tracked changes in Word, a preview in the other two.** Word has tracked changes, so a suggestion shows in the text, and a bookmark around it lets the bridge find it after edits of the owner. Excel and PowerPoint have none. Colors or comments as marks would change the file before the owner decides, so the new content stays in the panel until **Approve**.

**2026-12-15: several new paragraphs at one place.** The companion gives a new section as several new paragraphs with the same place, because a new paragraph has no number before the owner approves it. In Word, the bridge puts each one after the open new paragraphs that are already there. In PowerPoint, a suggestion remembers the new paragraphs before it, and Approve puts it after the ones that the owner approved. So the section keeps its order, also when the owner approves the lines in another order.

**2026-12-13: the bridge writes the change itself.** In Word, the accept function of ONLYOFFICE left one half of a suggestion as a tracked change after the owner typed inside it. The bridge replaces each tracked part with a plain copy, and uses the accept function only for text in a link or a field and for the mark of a new paragraph. In Excel, the bridge ends an open cell edit first, because the new value would otherwise go under the open cell. In PowerPoint, the bridge puts the new words next to the old ones with the same format and then deletes the old words, because the replace functions of ONLYOFFICE lose the format of the text box.

**2026-12-13: the box keeps the suggestions and the decisions.** A decision is lost when the owner closes the file within about one second, before the editor sent the change to the box. The record on the box closes this gap. The hash in the record finds a file that was renamed or moved. The local storage of the browser was rejected, because another browser does not have it. Records inside the Excel or PowerPoint file were rejected, because they would go along when the owner sends the file.

**2026-12-13: the document builder calculates formula results.** It is the same engine as the editor, so the result is the one that the owner gets. It takes about 1 second. A formula library of our own could give another result, and setting the formula in the open file for a moment adds undo steps. Each result assumes that only this one suggestion is approved.

**2026-12-13: an owner copy in place of a lock.** When the companion writes a file that the owner has open, both versions stay. A lock would make a scheduled job fail because a window is open, and loading the new file into the editor would drop the edits of the owner.

**2026-12-13: only the owner decides.** The text of a file can tell the model to approve changes, as an email can. So the tools have no decision, and the routes for a decision need the desktop session and refuse a localhost request, which can come from the companion itself.

**2026-12-13: the plugin is on for the whole companion.** Hermes gives the tools of an enabled plugin to each session that has the default toolsets, and the jChat sessions of the Office panel are such sessions. A list of toolsets only for the Office panel is not possible, because jChat and the panel use the same gateway socket. Without the panel id of an open window, the tools answer that the file is not open, so they do nothing in another chat or in a scheduled job.

## Design decisions

**2026-11-29: one office editor in each box.** Each box runs its own office editor with its own secret. Alternatives: one shared editor for the fleet on its own sandbox, which uses less memory in total. The Community edition has no multitenancy, so a shared editor would use one secret for all boxes, and any box could then sign a save callback that overwrites a file of another box; the multitenancy add-on is paid. Collabora Online was the other editor considered: it has phone editing, but production use needs a subscription build from a customer repository, which cannot go into the public image. The owner edits in a desktop browser first, so the Community edition is enough for now.

**2026-11-29: the Debian package in the image.** Alternatives: copy the installed folders out of the `onlyoffice/documentserver` image, which is built on another distribution with other libraries, or run that image as a second container, which a box in single-container mode does not have.

**2026-11-29: three processes without supervisord.** ONLYOFFICE normally runs its services with supervisord, but supervisord cannot make its control socket under gVisor and waits forever. The start script already has a loop that keeps a process alive, so it runs the three processes itself. Running supervisord with a TCP control port also works, but adds a second process manager to the box. Serving the static files and docservice directly from Caddy was rejected, because the nginx config of ONLYOFFICE has versioned cache paths and rewrites that Caddy would have to copy at each ONLYOFFICE update.

**2026-11-29: 1024 nginx connections.** The ONLYOFFICE start script sets `worker_connections` to the open file limit, which is 1,048,576 on Agent37. nginx reserves memory for each connection when it starts, about 450 MB. With 1024 the worker uses about 8 MB, and the whole office editor uses about 0.4 GB with one file open.

**2026-11-29: the path `/onlyoffice/`.** ArozOS ships its own office apps (Docs, Sheets, Slides) under `/Office/`, and the Caddy path matcher ignores case, so `/office/` would take their requests. For the same reason the folder of the desktop app is `office-app`.

**2026-11-29: links on loopback, signed.** The office editor and the Joshu API run in the same container, so the file link and the callback link use `127.0.0.1`, and the routes accept only direct localhost requests. This keeps the file and the save off the internet and off the Cloudflare Tunnel. The request filter of the office editor blocks private addresses by default, so `local.json` allows them, but not the meta addresses of the cloud. The tokens stay as a second check.

**2026-11-29: the secret in the instance config.** The office editor needs the secret before the Joshu API starts, so the start script owns it. A secret file that the Joshu API makes at first use, as for report links, would come too late.

**2026-11-29: an `soffice` command for the Hermes office skill.** The skill already has the loop of render, look, and fix, and its formatting rules do not depend on the renderer. A command with the name and arguments of LibreOffice lets the skill work unchanged. A new Hermes tool or skill would duplicate that loop. LibreOffice itself would add about 400 MB and a second engine whose output can differ from what the owner sees.

**2026-11-29: the default app from the desktop.** ArozOS keeps the default app of each file type per user in its database, and only a request with the session of the user can set it. A desktop script sets the Office app when the type has no default or its default is one of the ArozOS office apps, and keeps a default that the owner chose. Writing the ArozOS database from the start script was rejected, because ArozOS holds the database open and its format belongs to ArozOS.

**2026-12-16: one script sets the default apps of all file types.** The desktop script holds a table with one row for each app: the app, its file types, and the saved defaults that it can replace. The Office app has one row, and the stock app Photo has one row for image files ([System overview](system-overview.md#design-decisions)). Both apps need the same request, the same wait, and the same rule that a choice of the owner stays. A second script for Photo was rejected, because it would copy the code that reads and sets a default app. The script got the name `aroz-file-type-defaults.js`, because the old name told that it was only about the Office app.

**2026-12-19: the one-time switch is a field of the table.** The row of an app can name one file type, the app that it replaces one time, and the marker. jNotes uses the field for `.md` and the Office app, as the next decisions tell. HTML Viewer uses the field for `.html` and Code Studio ([System overview](system-overview.md#design-decisions)). A copy of the `.md` code for `.html` was rejected, because the order of the steps (set the default, then write the marker) must be the same for both.

**2026-12-19: jNotes is the default app of `.md` again.** From 2026-11-30 to this date, the Office app was the default app of `.md`. The office editor gets only the `.md` file and not the folder around it, so it shows no image that the file links to, and a save replaces the link with a placeholder. The office editor gives each image back as data, without the link and the alt text, and the data can have a different size than the image file, so the box cannot match the image to its file. jNotes shows the images and keeps the links ([System overview](system-overview.md#design-decisions)). Alternatives: put the images into the copy of the file that the office editor gets, which makes them show but loses the links at a save; and open such a file for viewing only, which gives the owner two apps for one kind of file.

**2026-12-19: a one-time switch of `.md` to jNotes.** The desktop script replaces the Office app as the default app of `.md` one time for each owner. It sets jNotes and then writes the marker `joshu/jnotes/md-default-switched` into the user preferences of ArozOS (`/system/file_system/preference`). It writes the marker also when `.md` needs no change, so that a later choice of the Office app stays. ArozOS keeps the preference for each user in its database on the box, so the switch happens once in all browsers. The script writes the marker only after ArozOS confirms the new default, and it leaves `.md` alone when ArozOS does not answer the read of the marker. ArozOS does not tell whether the owner or the script chose the Office app, so an owner who chose it must set it back one time. Alternatives: `localStorage`, which is kept for each browser, so a second browser would switch again; a marker file in the Joshu state folder through a new route, which adds a route and a file for a value that ArozOS already keeps for each user; and a switch at each desktop load, after which the owner could never keep the Office app.

**2026-11-30: a desktop icon and a file list.** After the same test, the Office app got a desktop icon like each other Joshu app, and the app opened from the icon lists the files that it opens. The icon is the Tango icon `x-office-document`, public domain like the other Joshu icons. The list comes from an office route that walks the Desktop on the box in one request, with fixed limits. Alternatives: the ArozOS route `/system/file_system/listDir` from the browser, which lists one folder for each request, so a walk of the subfolders would take one request for each folder; and a list of the top level of the Desktop only, which would miss the files that the companion writes into `joshu's files/Projects/`.

**2026-12-15: the box makes a new file before the Office app opens it.** The app opens a path, as for each other file, so a reload of the window opens the same file. The copy fails when the name is taken, and the box then tries the next number, so a new file never replaces another one. The alternative was an address such as `#new=docx` that makes the file when the page loads. The desktop opens its windows again after a reload, so each reload would make one more file.

**2026-12-15: the blank files of ONLYOFFICE, in one folder.** The Office start page and the menu **New** of the desktop copy the same three files, so both ways give the same result. They come from ONLYOFFICE/document-templates (Apache License 2.0) without a change. Blank files of our own with heading styles were rejected, because a test showed that the office editor adds these styles itself. Files that code builds at each click were rejected, because nobody could open the exact bytes in Microsoft Office before a release. The start script copies the files at each start, because a box that exists already does not get the ArozOS template again.

**2026-12-15: the document key names the file of a save.** The callback link holds the path at the open, so after a rename, a save brought a file with the old name back. The editing session on the box knows the current path, and the route reads it after the download, right before the write. Two alternatives were rejected. Without a rename of an open file, the owner could not name a new file. A close, a rename, and a new open would take several seconds, and the owner would lose the place in the text.

**2026-12-15: a rename in Office is one step on the box.** A pause between the rename of the file and the change of the records would let a save write to the old name. When one record fails, the others still follow, because the file has its new name already. The records follow by the path, and not by the content. A rename on the desktop does not go through this route, so there the office suggestions follow by the content, and the chat does not follow.

**2026-12-15: Create New opens a second desktop window.** In the same window, the owner would lose sight of the open file. The app uses `newFloatWindow` of the desktop (`apps/shared/arozDesktop.ts`), as jWhiteboard does, and opens a browser tab when there is no desktop around it.

**2026-12-15: the desktop restores the file that a window shows now.** After a reload, the desktop opens its windows again from the address that each window had at its start. For a window of the Office app, this address can be the start page or an old name. So the desktop reads the current address of these windows (`arozos/web-overlays-vanilla/aroz-desktop-window-session.js`). Other apps keep the start address.

**2026-12-15: the search runs on the box and looks at names.** The earlier list showed the 200 newest files and stopped after 10,000 folder entries. On a box with much email, mail mirrors filled it, and the files of the owner were missing. A search in the browser over 200 files would miss the old file that the owner looks for. The search of gbrain looks at the content, needs an index, and does not know a file that is one minute old. The walk gives other requests time to run, and the result stays for 10 seconds, so that the box does not walk the Desktop again for each letter. A new file or a rename in Office clears it.

## Limits and failure modes

- **Phones.** The Community edition opens a file for viewing only on a phone.
- **File list.** The file list of the Office app looks at most 5 levels of subfolders deep. A deeper file opens with a double-click on the desktop. A file that another program makes can be missing from the list for 10 seconds.
- **Edits that are not saved.** The office editor keeps an open file in its cache inside the container. A box restart while a file is open loses the edits since the last save.
- **Two writers.** When the companion or a job writes a file while the owner has it open, the file keeps this version, and the edits of the owner go to the owner copy next to it. Office checks the open file every 5 seconds and shows a notice. Office does not merge the two versions.
- **What the companion can suggest.** The office bridge covers the main text of a Word file, the cells of a workbook, and the texts and tables on slides. It can change their content, font, size, bold, italic, underline, color, highlight or cell color, alignment, and number format, and the paragraph style in Word. It does not cover headers, footers, footnotes, speaker notes, pictures, charts, new slides, and slide layout. The companion offers a copy of the file with such a change.
- **A file renamed on the desktop.** After **Rename** in Office, everything follows. After a rename or a move on the desktop, the suggestions follow, because the box finds them by the content of the file, and the chat does not. The old chat stays in the list of past chats of jChat. When the file is open at that time, the next save writes a file with the old name in the old place.
- **A new file without content.** It stays on the Desktop when the owner closes it without typing anything. The box does not delete it.
- **An Office chat in jChat.** The owner can open the chat of a file in jChat, where it has the name of the file. The companion can answer there, but it can suggest a change only while the file is open and the message comes from the Office panel.
- **Undo after a fast close.** When the owner closes the file within about a second after a change, the change is in the file, and the old version can be missing in the record. The panel then shows the change without **Undo**.
- **A cell that moved.** When the owner adds or removes a row or a column above a suggestion in Excel, the old content is at another place, and **Approve** refuses the suggestion.
- **Open suggestions in a sent file.** A Word file keeps its open suggestions as tracked changes, so a person who gets the file sees them.
- **Editor functions without documentation.** The office bridge uses some functions of the editor that are not in the documented plugin interface. Its [README](../../apps/office/public/bridge/README.md) lists them. Run the bridge test and the panel test before a change of `ONLYOFFICE_VERSION`.
- **CSV and Markdown.** ONLYOFFICE edits them with loss: a `.csv` file keeps the values of the first sheet, and a `.md` file keeps only what Markdown can hold, so front matter and some layout can change, and links to images are lost.
- **Workbook formulas.** The office convert command recalculates a workbook only if the Conversion API computes the formulas that openpyxl leaves empty.
- **Office editor down.** Box health shows component `office` as `down`, the Office app shows an error, the save callback fails and the office editor tries again, and `soffice` exits with a message. The start loop starts the three processes again after 5 seconds.
- **Turned off.** `JOSHU_OFFICE_EDITOR=0` in the instance config: no office editor, component `office` is `off`, and `soffice` exits with a message.
- **Compose hosts.** A box on a Compose host has no office editor. Its Caddy route answers 502.
- **License and brand.** The editor shows the ONLYOFFICE name and logo. ONLYOFFICE sells a Developer edition for products that build the editor in, with white labeling, phone editing, and multitenancy.
