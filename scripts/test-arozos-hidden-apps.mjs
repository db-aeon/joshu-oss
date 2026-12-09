#!/usr/bin/env node
/**
 * The Joshu patch of ArozOS hides the stock apps that an owner does not use (`HiddenModules` in
 * `src/mod/modules/module.go`), and keeps the stock apps that the box needs, for example Code
 * Studio, the only app of the box for code files (spec arozos-desktop).
 *
 * Usage: npm run test:arozos-hidden-apps
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const patchPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "patches", "arozos", "joshu-core.patch");
const patch = fs.readFileSync(patchPath, "utf8");

const start = patch.indexOf("+var HiddenModules = map[string]bool{");
assert.ok(start >= 0, "the patch defines HiddenModules");
const end = patch.indexOf("+}", start);
const hidden = new Set(
  [...patch.slice(start, end).matchAll(/^\+\t"([^"]+)":\s+true,/gm)].map((match) => match[1]),
);

const mustHide = ["3D Model Viewer", "Gcode Viewer", "Camera", "OfficeViewer", "OnScreenKeyboard", "Paint", "Recorder"];
for (const name of mustHide) {
  assert.ok(hidden.has(name), `${name} must be in HiddenModules`);
}

const mustShow = ["Code Studio", "File Manager", "System Setting", "Trash Bin", "PDF Viewer", "Audio Player", "Video Player", "Zip Extractor"];
for (const name of mustShow) {
  assert.ok(!hidden.has(name), `${name} must not be in HiddenModules`);
}

console.log(`test:arozos-hidden-apps — ${hidden.size} stock apps hidden, ${mustShow.length} kept`);
