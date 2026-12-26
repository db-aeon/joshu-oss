# Office bridge

The office bridge is a plugin of the office editor (ONLYOFFICE Docs Community). It has no window. The Office panel is our own page next to the editor, and it asks the bridge to read the open file, to make and show an office suggestion, to apply a decision of the owner, and to undo a change. How the parts work together is in section "Working with the companion" of [`docs/technical-reference/office-editor.md`](../../../../docs/technical-reference/office-editor.md).

## Whose code this is

Project Aeon wrote the office bridge, and it ships unchanged on each box. It has the license of this repository (`LICENSE`), and the public source is under GNU AGPL version 3. ONLYOFFICE itself is not changed: the signed editor config names `config.json` of this folder, and the editor loads the plugin from there.

## Files

| File | What it does |
|------|--------------|
| `config.json` | Describes the plugin: type `system`, no window, for Word, Excel, and PowerPoint files |
| `index.html` | Loads the plugin library of the editor and `bridge.js` |
| `bridge.js` | The operations: `read`, `selection`, `suggest`, `restore`, `show`, `status`, `decide`, `undo`, `clean`, and `save` |

The page sends `{ to: "joshu-office-bridge", n, op, args }` with `postMessage`, and the bridge answers `{ to: "joshu-office-panel", n, result, error }`. The bridge takes a message only from the same origin and only from the page around the editor. It runs one operation at a time.

## Editor functions outside the documented plugin interface

The bridge uses the documented plugin interface (`callCommand`, `executeMethod`, and the `Api` object) for almost all of its work. These functions are not documented, so an update of ONLYOFFICE can change them without notice:

| Function | Why the bridge needs it | When it is missing |
|----------|-------------------------|--------------------|
| `Asc.editor.isCellEdited` | Tells whether the owner types in an Excel cell | Approve goes on as if no cell is open |
| `Asc.editor.asc_closeCellEditor` | Ends the typing and keeps the text of the owner | Approve asks the owner to press Enter in the cell first |
| `Asc.editor.asc_Save`, `asc_setIsForceSaveOnUserSave`, and `isDocumentModified` | Save the file soon after a decision | The file is saved when the owner closes it |
| `Asc.editor.asc_findCell`, `asc_getCellInfo`, and `asc_setCellAlign` | Read and clear the alignment of an Excel cell, which the documented functions can only set | The card does not name the old alignment, and Undo leaves the alignment |

The bridge depends on two more behaviors. A part of a text that the bridge takes out as JSON (`ToJSON`) and puts back (`FromJSON`) keeps its exact format. And while the editor loads, saves, or makes a copy of the file, it does not run a command and answers `undefined`. The bridge then tries again for up to 15 seconds.

## Before you change `ONLYOFFICE_VERSION`

Run the two tests with a container of the new version. `scripts/office-dev-server.mjs` tells how to start the container.

```bash
JOSHU_OFFICE_JWT_SECRET=<secret of the container> npm run test:office-bridge
```

```bash
npm run build:office-app && JOSHU_OFFICE_JWT_SECRET=<secret of the container> npm run test:office-panel
```

CI does not run these tests, because they need the container and Google Chrome.
