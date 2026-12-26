# ArozOS desktop shortcuts and app names

Joshu renames desktop labels and Joshu-owned subservices while keeping stock ArozOS modules working. This doc records **where names live**, the **`.shortcut` file format** (easy to get wrong), and how install scripts refresh icons on disk.

## Two sources of truth

| What | Where | Used for |
|------|--------|----------|
| **Module registry name** | `arozos/subservice/<id>/moduleInfo.json` → `"Name"` | Subservice registration, start menu, float window title, `openModule()` for Joshu apps |
| **Desktop label + launch target** | `.shortcut` files on the user desktop and `system/desktop/template/` | Icon text under the glyph (`ShortcutName`), which module opens (`ShortcutPath`) |

Stock ArozOS apps (File Manager, System Setting, Trash Bin) are **not** Joshu subservices. Only their **desktop shortcuts** and **glyph paths** are customized under `img/joshu/`. The built-in module names stay `File Manager`, `System Setting`, and `Trash Bin`.

### Hidden stock modules

Joshu does **not** expose a set of stock ArozOS apps in the start menu / Module List. Registration is skipped in `vendor/arozos/src/mod/modules/module.go` (`HiddenModules`, part of `patches/arozos/joshu-core.patch`):

Browser, Clock, Image Paste, IoT Hub, Management Gateway, Manga, **MDEditor** and **NotepadA** (the Joshu app **jNotes** owns these types), Memo, Music, Serverless, Speedtest, Tasks Scheduler, Timer, Unit Tester, Video (Media web app — not Video Player), Web Builder, Web Downloader.

The list also holds the stock apps that upstream added between the pins `8894ffe` and `e3819d1`, so that the upstream update did not change the apps the owner sees:

AGI Forge, AI Chat, Arozcast, Audio Studio, Calculator, Calendar, Chatspace, Cine Studio, CronDemo, Dashboard, Docker Manager, Docs, FFmpeg Factory, GitApp, MeetRoom, Movie, Musicify, Notes, OTP Authenticator, PDF Tool, Pixel Studio, Productivity, Raw Editor, Reminders, SQLite Admin, Sheets, Slides, Terminal, Text, Zip File Manager.

The list also holds seven older stock apps that an owner does not use: 3D Model Viewer, Camera, Gcode Viewer, OfficeViewer (the **Office** app owns `.docx`, `.xlsx`, `.pptx`, and `.csv`), OnScreenKeyboard, Paint, and Recorder.

Code Studio stays shown, because it is the only app of the box for code files such as `.py`, `.js`, and `.json`. Code Studio also lists `.md`, `.txt`, `.csv`, and `.html`, but jNotes stays the default app for `.md`, the Office app for `.csv`, and HTML Viewer is the default app for `.html` and `.htm` (`aroz-file-type-defaults.js`). Photo stays shown, because it is the only app of the box that opens image files, and the same script makes it the default app of `.png`, `.jpg`, `.jpeg`, `.gif`, and `.webp`. Photo has no desktop icon, because its gallery shows only the folder named `Photo`. File Manager, System Setting, Trash Bin, PDF Viewer, Audio Player, Video Player, and Zip Extractor also stay shown, because they open files or run the desktop. The test `npm run test:arozos-hidden-apps` checks both lists.

**HTML Viewer** is a Joshu app without a desktop icon and without a line in the app list, because it only opens files. It is not a subservice. The theme script copies it from `arozos/web-overlays-vanilla/HTML Viewer/` to `web/HTML Viewer/`, and ArozOS registers it from its `init.agi` at start. [System overview](technical-reference/system-overview.md#design-decisions) tells how its sandbox works. `npm run test:html-viewer` tests the app.

We hide a stock app with `HiddenModules` and do not delete its folder from the image. The build copies the upstream `web/` folder whole, so a deleted folder would have to be deleted again at each move to a newer ArozOS commit, and a hidden app does not register, so the owner never sees it.

To show one of these apps, remove its line from `HiddenModules` and rebuild the patch ([`patches/arozos/README.md`](../patches/arozos/README.md)).

Assets stay on disk; they simply never register. Use Joshu **Schedules** instead of stock Tasks Scheduler.

Joshu-owned apps update **both** `moduleInfo.json` and shortcuts. Subservice directory names (`joshu/`, `hermes-chat/`, …) stay unchanged; only the registered `"Name"` and shortcut content change.

## Current jōshu display names (May 2026)

| Desktop label | `moduleInfo.json` `"Name"` | Shortcut filename (keep for layout) | Subservice dir |
|---------------|----------------------------|-------------------------------------|----------------|
| jWeb | jWeb | `jWeb.shortcut` | `arozos/subservice/joshu/` |
| jChat | jChat | `jChat.shortcut` | `arozos/subservice/hermes-chat/` |
| jWhiteboard | jWhiteboard | `jWhiteboard.shortcut` | `arozos/subservice/excalidraw/` |
| jNotes | jNotes | `jNotes.shortcut` | `arozos/subservice/md-editor/` |
| Office | Office | `Office.shortcut` (opened without a file, the app shows the Office start page with new files and the Desktop files that it opens) | `arozos/subservice/office-app/` |
| Memory | Memory | `Memory.shortcut` | `arozos/subservice/hindsight-viewer/` |
| File Brain | File Brain | `File Brain.shortcut` | `arozos/subservice/file-brain-viewer/` |
| jMail | jMail | `jMail.shortcut` | `arozos/subservice/jmail/` |
| Connectors | Connectors | `Connectors.shortcut` | `arozos/subservice/connectors/` |
| Safety | Safety | `Safety.shortcut` | `arozos/subservice/safety-settings/` |
| Schedules | Schedules | `Schedules.shortcut` | `arozos/subservice/schedules/` |
| Welcome | Welcome | `Welcome.shortcut` | `arozos/subservice/welcome/` |
| jTerm | jTerm | `jTerm.shortcut` | `arozos/subservice/jterm/` |
| Telephone | Telephone | `Telephone.shortcut` | `arozos/subservice/telephone/` |
| Multiplayer | Multiplayer | `Multiplayer.shortcut` | `arozos/subservice/boss-mode/` |
| Research | Research | `Research.shortcut` | `arozos/subservice/research/` |
| Apps | Apps | `Apps.shortcut` | `arozos/subservice/public-apps/` |
| Hermes Admin | *(url shortcut)* | `Hermes Admin.shortcut` | Compose host: `https://hermes-admin.<customer-domain>/`; single-container mode, which has no Hermes Admin host, and local dev: Joshu proxy at `/joshu/hermes-admin/` (`JOSHU_HERMES_DASHBOARD_DIRECT=false`). A box that Joshu runs (`CONTROL_PLANE_URL` and `JOSHU_INSTANCE_ID` set) has no such shortcut (`hermes_admin_shortcut_hidden` in `scripts/lib/arozos-desktop-shortcuts.sh`); a self-hosted box keeps it |
| Files | *(stock)* `File Manager` | `File Manager.shortcut` | — |
| Settings | *(stock)* `System Setting` | `System Setting.shortcut` | — |
| Trash | *(stock)* `Trash Bin` | `Trash Bin.shortcut` | — |

In-app HTML titles (`apps/*/index.html`, shell `<h1>`) should match the desktop label where users see them.

## `.shortcut` file format (four lines)

Plain text, one field per line:

```text
<ShortcutType>
<ShortcutName>
<ShortcutPath>
<ShortcutImage>
```

Example — **jChat** (Joshu subservice; name and path are the same):

```text
module
jChat
jChat
img/joshu/chat.png
```

Example — **Files** (stock module; label differs from module name):

```text
module
Files
File Manager
img/joshu/file-manager.png
```

Example of a shortcut to a web address (type `url`), here the shortcut of a public app:

```text
url
Pallet calculator
https://pallet-calculator.apps.example.com
img/desktop/app_icon/accessories-calculator.png
```

A double-click opens the address in a window of the desktop, with a white background behind the page. The right-click menu has "Open in New Tab". On a phone, the shortcut is on the page "Desktop" of the home screen and opens a new tab.

### Line order matters

ArozOS maps the file roughly as:

- **Line 2 → `ShortcutName`** — text under the icon (`.launchIconText`).
- **Line 3 → `ShortcutPath`** — passed to `openModule()` and matched against installed modules (`vendor/arozos/src/web/desktop.html`).

For Joshu apps, lines 2 and 3 are usually **identical** (the new `moduleInfo.json` name).

For **stock** shortcuts, line 2 is the **friendly label** (`Files`, `Settings`, `Trash`) and line 3 must remain the **stock module name** (`File Manager`, `System Setting`, `Trash Bin`). Swapping these lines breaks launch (e.g. `openModule("Files")`) while the old label can still appear if the desktop layout points at an old filename.

Reference templates upstream: `vendor/arozos/src/system/desktop/template/*.shortcut` (lines 2 and 3 were the same before jōshu relabeling).

## Where shortcuts are installed

| Path | Purpose |
|------|---------|
| `${AROZ_DATA}/system/desktop/template/*.shortcut` | New user desktops |
| `${AROZ_DATA}/files/users/*/Desktop/*.shortcut` | Existing users (refreshed every prepare) |

Local dev: `AROZ_DATA` defaults to `.local/arozos-data` (`scripts/dev-arozos.sh`). Sandbox image: `/var/lib/arozos` (`deploy/scripts/vps-start.sh`).

Install helpers live in `scripts/lib/arozos-desktop-shortcuts.sh` (`install_all_joshu_desktop_shortcuts`), sourced from:

- `scripts/dev-arozos.sh` — local prepare
- `deploy/scripts/vps-start.sh` — VPS container boot
- `deploy/scripts/vps-start.sh` — VPS / Docker boot (required; shortcuts are not baked into the image alone)

Each helper:

1. Writes the template shortcut.
2. Overwrites the same filename on every user `Desktop/`.
3. For renames, **`rm -f`** old `.shortcut` files (e.g. `Joshu Browser.shortcut` → `jWeb.shortcut`) so duplicates and broken layout entries do not linger.

The shortcut of a public app has another way. The owner adds it with **Add to desktop** in the desktop app **Apps**, and the Joshu API writes `Desktop/public-app-<name>.shortcut` (`src/publicApps/desktopShortcut.ts`). No template and no start script knows it. See [public apps](technical-reference/public-apps.md#the-shortcut-on-the-desktop).

## When an open desktop shows a change

- A new or a removed file shows within 15 seconds. The desktop asks for a hash of the file names, not of the contents.
- A new name or a new picture inside a shortcut shows when the desktop loads again, or when a window of the desktop calls `window.parent.refresh(undefined, true)`. The Joshu patch draws the changed icon again at the same place. Upstream ArozOS adds a second icon.
- ArozOS puts the name of a shortcut into the page as HTML. Code that writes a name from a person into a shortcut must take out tags and character codes (`shortcutLabel` in `src/publicApps/desktopShortcut.ts`).

## Desktop layout persistence

Icon **positions** are stored in ArozOS user data, keyed by **shortcut filename** (e.g. `File Manager.shortcut`). Renaming only the file to `Files.shortcut` without updating layout can leave ghosts or stale labels.

**Stock apps:** keep canonical filenames (`File Manager.shortcut`, …) and change **lines 2–4 inside the file** only.

**Joshu apps:** safe to rename the `.shortcut` file when install scripts remove the old name and rewrite all user desktops.

After shortcut changes: **hard-refresh** the desktop (Cmd+Shift+R) or re-login. Restart `npm run dev:arozos` so `prepare_arozos_data` runs install helpers and rsyncs `moduleInfo.json` into `.local/arozos-data/subservice/`.

## Checklist: rename a desktop app

1. **`moduleInfo.json`** — set `"Name"` (Joshu subservices only).
2. **`scripts/dev-arozos.sh` and `deploy/scripts/vps-start.sh`** — update `*_SHORTCUT_CONTENT` and the matching `install_*_shortcuts` function (path, `rm` old files).
3. **App bundle** — `apps/<app>/index.html` and in-app title if shown.
4. **Icons** — `arozos/icons/` → `web/img/joshu/` and `arozos/desktop-icons/` → `web/img/desktop/` via `apply_arozos_joshu_theme.py`, from this repository only (required for Joshu desktop shortcuts). Shared icon set (the full Tango library and our own icons): `arozos/tango-icons/` and `arozos/tango-icons-joshu/` → `web/img/tango/`. See [Tango icon pipeline](design/README.md#tango-icon-pipeline).
5. **Docs / README** — user-facing names.
6. **Restart** — `npm run dev:arozos`; confirm boot log `Subservice Registered: <Name>`.
7. **Verify** — double-click opens the app; label matches line 2 of the shortcut file on disk.

## Checklist: remove a desktop app

A box keeps the app folder and the desktop shortcut of an app after the image stops shipping the app, because the start copies the subservices of the image into the ArozOS data folder with `rsync -a` and never deletes a folder. So a removal needs a cleanup step on the box.

1. **Code**: delete `apps/<app>/` and `arozos/subservice/<dir>/`, and remove the app from `deploy/Dockerfile`, `scripts/dev-arozos.sh`, the `build:*` scripts of `package.json`, and `JOSHU_AROZ_SUBSERVICE_IDS` in `scripts/lib/arozos-desktop-shortcuts.sh`.
2. **Shortcut**: remove the `*_SHORTCUT_CONTENT` line and the `install_*_shortcuts` function of the app.
3. **Cleanup on the box**: add `"<dir>:<shortcut file>"` to `JOSHU_AROZ_RETIRED_DESKTOP_APPS` in the same file. At each start, `remove_retired_joshu_desktop_apps` deletes the app folder `subservice/<dir>/` and the shortcut file from the desktop template and from each owner Desktop. It does not touch any other file on the owner Desktop, and it does not delete the saved data of the app.
4. **Companion**: remove the module and its aliases from `.hermes/plugins/joshu-desktop/validate.py`, `packages/app-agent/src/desktopActions.ts`, and `packages/voice-realtime/src/desktopModules.ts`.

The retired desktop apps so far are jMovie (`jmovie`, removed on 2026-11-29) and the placeholder app "Movie" (`placeholder-movie`). `bash scripts/test-arozos-retired-apps.sh` checks the cleanup step.

Quick local repair without full restart (stock shortcuts only):

```bash
AROZ_DATA=".local/arozos-data"
printf '%s' $'module\nFiles\nFile Manager\nimg/joshu/file-manager.png\n' \
  > "${AROZ_DATA}/files/users/<user>/Desktop/File Manager.shortcut"
```

## Desktop label typography

Visible labels are enabled in `arozos/web-overlays-vanilla/aroz-vanilla-shell.css` (`.launchIcon .launchIconText`):

- **Work Sans**, 12px, white text
- Tight dark edge via multi-offset `text-shadow` (macOS-style on wallpaper)
- The label wraps to two lines and ends with "..." when the name is longer. Hover and select do not change the label.
- When a label is cut, the icon gets a browser tooltip (`title`) with the full name. A name that fits gets no tooltip. The CSS hides the ArozOS info card (`#fileDescriptor`), so the tooltip is the only thing that shows on hover.
- `aroz-desktop-icon-tooltips.js` puts the full file name in the label. ArozOS cuts long names before it renders them, so the script reads the name from the icon's `filename` attribute. A shortcut keeps its `ShortcutName`. The script also guards folder glyph `src` against thumbnail overwrites.

Deploy overlay after CSS/JS edits:

```bash
python3 scripts/apply_arozos_joshu_theme.py .local/arozos-data/web
```

## Troubleshooting

| Symptom | Likely cause |
|---------|----------------|
| Stock icon shows old name, does not open | Lines 2/3 swapped in `.shortcut`, or desktop still has removed `Files.shortcut` while layout references `File Manager.shortcut` |
| Joshu app 404 under `/joshu/` | Subservice not registered; check `.local/arozos-data/subservice/<id>/.disabled` and `Subservice Registered:` in logs |
| Label unchanged after edit | Browser cache; shortcut not rewritten on user Desktop; refresh desktop |
| Duplicate icons | Old `.shortcut` not removed by install helper |
| Folder icon flashes blue then turns tan | Thumbnail loader overwrote folder `src` (fixed in vendor `desktop.html`; hard-refresh) |
| Icons look stretched / oval | Stale `aroz-paper-shell.css` or thumbnail without `object-fit: contain` — re-run apply script and hard-refresh |

## Related docs

- Doc index + naming table: [`docs/README.md`](README.md)
- Design / icons / theme: [`docs/design/README.md`](design/README.md)
- Local stack: [`docs/local-installation.md`](local-installation.md)
- jChat: [`docs/hermes-chat-arozos-app.md`](hermes-chat-arozos-app.md)
- jMail: [`docs/jmail-arozos-app.md`](jmail-arozos-app.md)
- Connectors (OAuth, multi-Gmail): [`docs/connectors-arozos-app.md`](connectors-arozos-app.md)
- Safety (action guard, owner SMS): [`docs/safety-settings-arozos-app.md`](safety-settings-arozos-app.md)
- Schedules (Hermes cron): [`docs/schedules-arozos-app.md`](schedules-arozos-app.md)
- VPS boot + shortcut refresh: [`docs/hitl-camofox-notes.md`](hitl-camofox-notes.md)
