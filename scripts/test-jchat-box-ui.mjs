#!/usr/bin/env node
/**
 * Tests: jChat and the Office panel take their look from the box UI tokens (change jchat-box-ui). Both use the
 * chat of packages/jchat.
 *
 * scripts/test-box-ui-rules.mjs checks the rules that count for each box app: no color, no duration, and no font
 * server outside the tokens.
 *
 * 1. The stylesheet imports Tailwind, then the box UI tokens, then the theme, then the two fonts.
 * 2. The font tokens name the Fontsource variable fonts that the window bundles.
 * 3. jChat sets data-theme from the dark mode setting of the computer and follows a change.
 * 4. Each word of a streamed answer fades in with the duration and the easing of the tokens, and not with reduced
 *    motion. A finished answer has no animation. A name of a file in code is a desktop link while the answer streams.
 * 5. The chat has two motions of its own (change jchat-motion).
 *
 * Usage: npm run test:jchat-box-ui
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const app = path.join(root, "apps/hermes-chat");
const chat = path.join(root, "packages/jchat/src");
const office = path.join(root, "apps/office");

// 1. jChat does not load the older style.
const main = fs.readFileSync(path.join(app, "src/main.tsx"), "utf8");
assert.ok(!/@joshu\/design-system\/(typography|tokens)\.css/.test(main), "main.tsx no longer imports the jōshu v1 stylesheets");

// The import order of docs/design/box-ui/README.md.
const css = fs.readFileSync(path.join(chat, "jchat.css"), "utf8");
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
  assert.ok(at > last, `jchat.css imports ${needle} in the order of the box UI design document`);
  last = at;
}

for (const file of [path.join(app, "src/app.css"), path.join(office, "src/panel/officePanel.css")]) {
  assert.match(fs.readFileSync(file, "utf8"), /@import "@joshu\/jchat\/jchat\.css"/, `${path.relative(root, file)} uses the look of the shared chat`);
}

// 2. The font tokens name the bundled variable fonts.
const tokens = fs.readFileSync(path.join(root, "packages/design-system/box-ui/tokens.css"), "utf8");
for (const pkg of ["inter", "jetbrains-mono"]) {
  const fontCss = fs.readFileSync(path.join(root, `node_modules/@fontsource-variable/${pkg}/wght.css`), "utf8");
  const family = fontCss.match(/font-family:\s*'([^']+)'/)?.[1];
  assert.ok(family, `@fontsource-variable/${pkg} names its font family`);
  assert.ok(tokens.includes(`"${family}"`), `the font tokens name "${family}"`);
}

// 3. data-theme follows the dark mode setting of the computer.
const { followComputerTheme } = await import("../packages/jchat/src/theme.ts");
const listeners = [];
const query = { matches: false, addEventListener: (_type, fn) => listeners.push(fn), removeEventListener: () => undefined };
globalThis.window = { matchMedia: () => query };
const element = { dataset: {} };
followComputerTheme(element);
assert.equal(element.dataset.theme, "light");
query.matches = true;
listeners.forEach((fn) => fn());
assert.equal(element.dataset.theme, "dark", "jChat switches to dark when the setting changes");

// 4. The words of a streamed answer fade in. Node cannot load the stylesheets that the chat imports, so skip them.
registerHooks({
  resolve: (specifier, context, next) =>
    specifier.endsWith(".css") ? { url: "data:text/javascript,", shortCircuit: true } : next(specifier, context),
});
const { createElement } = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { Markdown } = await import("../packages/jchat/src/parts.tsx");
const answer = (streaming) => renderToStaticMarkup(createElement(Markdown, { text: "Reading three emails", streaming }));
const words = answer(true).match(/<span data-sd-animate[^>]*>/g) ?? [];
assert.equal(words.length, 3, "each word of a streamed answer is animated");
for (const word of words) assert.match(word, /--sd-easing:var\(--ui-ease-out\)/, "a word uses the easing of the tokens");
assert.ok(!answer(false).includes("data-sd-animate"), "a finished answer has no animation");
assert.ok(!answer(true).includes("--sd-delay"), "no word waits for the word before it");
// Streamdown sets its own duration to 0 when the next words arrive, so the rule must not read that duration.
for (const part of ["[data-sd-animate]", "[data-sd-animate-marker]::marker"]) {
  assert.ok(css.includes(`.jc-md ${part} {\n  animation-duration: var(--ui-duration-medium);\n}`), `${part} takes its duration from the token`);
}
assert.match(tokens, /prefers-reduced-motion: reduce\)[\s\S]*--ui-duration-medium: 0ms/, "with reduced motion, the words show at once");

// While an answer streams, the words of a name in code are in parts of their own. The name is still one desktop link.
const { JChatUiContext } = await import("../packages/jchat/src/jchatContext.ts");
const { locateDesktopItem } = await import("../packages/jchat/src/desktopLookup.ts");
const file = { name: "Projects/harbor plan.md", item: { kind: "file", path: "user:/Desktop/Projects/harbor plan.md" } };
globalThis.fetch = async () => Response.json({ found: [file] });
await locateDesktopItem(file.name);
const named = createElement(Markdown, { text: `It is in \`${file.name}\` now`, streaming: true });
const html = renderToStaticMarkup(createElement(JChatUiContext.Provider, { value: { running: true } }, named));
assert.match(html, /<a [^>]*title="Open this file on your desktop"[^>]*><code[^>]*><span data-sd-animate/, "a name in code is a link while the answer streams");

// 5. The motions of the chat.
assert.equal((css.match(/@keyframes/g) ?? []).length, 2, "the two motions of jchat.css: a card that arrives, and the done check");

console.log("test-jchat-box-ui: ok");
