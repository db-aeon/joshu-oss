#!/usr/bin/env node
/**
 * Tests: the jChat window takes its look from the box UI tokens (change jchat-box-ui).
 *
 * 1. No source file of the window sets a color value, so every color comes from a token.
 * 2. The window loads no font or stylesheet from a server outside the box (no Google Fonts).
 * 3. The stylesheet imports Tailwind, then the box UI tokens, then the theme, then the two fonts.
 * 4. The font tokens name the Fontsource variable fonts that the window bundles.
 * 5. jChat sets data-theme from the dark mode setting of the computer and follows a change.
 *
 * Usage: npm run test:jchat-box-ui
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const app = path.join(root, "apps/hermes-chat");

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
}

const sources = [...walk(path.join(app, "src")), path.join(app, "index.html")].filter((file) => /\.(tsx?|css|html)$/.test(file));
assert.ok(sources.length > 10, "the jChat sources are found");

// 1. No color value outside the tokens.
const COLOR = /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(|\boklch\(|\bhwb\(/;
for (const file of sources) {
  const lines = fs.readFileSync(file, "utf8").split("\n");
  lines.forEach((line, index) => {
    const code = line.replace(/https?:\/\/\S+/g, "");
    assert.ok(!COLOR.test(code), `${path.relative(root, file)}:${index + 1} sets a color value: ${line.trim()}`);
  });
}

// 2. Nothing loads from a server outside the box.
for (const file of sources) {
  const text = fs.readFileSync(file, "utf8");
  assert.ok(!/fonts\.googleapis\.com|fonts\.gstatic\.com/.test(text), `${path.relative(root, file)} loads Google Fonts`);
  assert.ok(!/<link[^>]+href="https?:/.test(text), `${path.relative(root, file)} links a stylesheet outside the box`);
}
const main = fs.readFileSync(path.join(app, "src/main.tsx"), "utf8");
assert.ok(!/@joshu\/design-system\/(typography|tokens)\.css/.test(main), "main.tsx no longer imports the jōshu v1 stylesheets");

// 3. The import order of docs/design/box-ui/README.md.
const css = fs.readFileSync(path.join(app, "src/app.css"), "utf8");
const order = [
  '@import "tailwindcss"',
  '@import "@joshu/design-system/box-ui/tokens.css"',
  '@import "@joshu/design-system/box-ui/theme.css"',
  '@import "@fontsource-variable/inter',
  '@import "@fontsource-variable/jetbrains-mono',
];
let last = -1;
for (const needle of order) {
  const at = css.indexOf(needle);
  assert.ok(at > last, `app.css imports ${needle} in the order of the box UI design document`);
  last = at;
}

// 4. The font tokens name the bundled variable fonts.
const tokens = fs.readFileSync(path.join(root, "packages/design-system/box-ui/tokens.css"), "utf8");
for (const pkg of ["inter", "jetbrains-mono"]) {
  const fontCss = fs.readFileSync(path.join(root, `node_modules/@fontsource-variable/${pkg}/wght.css`), "utf8");
  const family = fontCss.match(/font-family:\s*'([^']+)'/)?.[1];
  assert.ok(family, `@fontsource-variable/${pkg} names its font family`);
  assert.ok(tokens.includes(`"${family}"`), `the font tokens name "${family}"`);
}

// 5. data-theme follows the dark mode setting of the computer.
const { followComputerTheme } = await import("../apps/hermes-chat/src/theme.ts");
const listeners = [];
const query = { matches: false, addEventListener: (_type, fn) => listeners.push(fn), removeEventListener: () => undefined };
globalThis.window = { matchMedia: () => query };
const element = { dataset: {} };
followComputerTheme(element);
assert.equal(element.dataset.theme, "light");
query.matches = true;
listeners.forEach((fn) => fn());
assert.equal(element.dataset.theme, "dark", "jChat switches to dark when the setting changes");

console.log("test-jchat-box-ui: ok");
