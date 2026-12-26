#!/usr/bin/env node
/**
 * Checks each box app against the parts of docs/design/box-ui/README.md that code can check:
 *
 * 1. Each app in apps/ is on the box UI tokens, or it is in NOT_MOVED. So a new app starts on the tokens.
 * 2. No source file sets a color value, so every color comes from a token.
 * 3. No source file sets a duration, so reduced motion stops each motion. A spinner is a loop with its own class.
 * 4. Nothing loads a font or a stylesheet from a server outside the box.
 * 5. No app on the tokens uses an older chat panel. The chat is the one of packages/jchat.
 *
 * Usage: npm run test:box-ui-rules
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The apps that still have the jōshu v1 style. Remove an app from the list when it moves. Never add a new app. */
const NOT_MOVED = [
  "boss-mode",
  "connectors",
  "excalidraw", // Only its media viewer is on the tokens.
  "file-brain-viewer",
  "hindsight-viewer",
  "jmail",
  "jterm",
  "md-editor",
  "research",
  "safety-settings",
  "schedules",
  "telephone",
  "welcome",
];
/** Folders in apps/ that are not an app. */
const NOT_AN_APP = ["shared"];

const COLOR = /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(|\boklch\(|\bhwb\(/;
const TIMED =
  /\b(?:animation|transition)(?:-duration|-delay)?:[^;]*?(?<![\w-])\d*\.?\d+m?s\b|\b(?:duration|delay)-(?:\d|\[)|(?<![\w-])animate-(?!spin\b|none\b)\w|\btransition(?:-all|-colors|-opacity|-shadow|-transform)?(?=["'` ])/;
const OTHER_SERVER = /fonts\.googleapis\.com|fonts\.gstatic\.com|<link[^>]+href="https?:/;
const OLD_CHAT = /JoshuAgentChatPanel|JChatCopilotThread|@joshu\/jchat-ui\/jchat\w*\.css/;

for (const bad of ["  transition: color 200ms;", "  animation: a .2s;", '"duration-200"', '"hover:transition-colors x"', '"animate-pulse"']) assert.match(bad, TIMED);

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
}

/** The text without comments, with the same line numbers. */
function code(file) {
  return fs.readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, (comment) => comment.replace(/[^\n]/g, " "));
}

const apps = fs.readdirSync(path.join(root, "apps"), { withFileTypes: true }).filter((entry) => entry.isDirectory() && fs.existsSync(path.join(root, "apps", entry.name, "src")) && !NOT_AN_APP.includes(entry.name)).map((entry) => entry.name);
for (const name of NOT_MOVED) assert.ok(apps.includes(name), `apps/${name} is gone, so remove it from NOT_MOVED`);

const problems = [];
const moved = apps.filter((name) => !NOT_MOVED.includes(name));
const folders = [path.join(root, "packages/jchat/src")];
for (const name of moved) {
  const dir = path.join(root, "apps", name);
  const files = walk(path.join(dir, "src"));
  if (!files.some((file) => /@joshu\/design-system\/box-ui\/tokens\.css|@joshu\/jchat\/jchat\.css/.test(fs.readFileSync(file, "utf8")))) {
    problems.push(`apps/${name} does not import the box UI tokens`);
  }
  folders.push(dir);
}

let checked = 0;
for (const folder of folders) {
  const files = folder.includes(`${path.sep}apps${path.sep}`) ? [...walk(path.join(folder, "src")), path.join(folder, "index.html")] : walk(folder);
  for (const file of files.filter((name) => /\.(tsx?|css|html)$/.test(name) && fs.existsSync(name))) {
    checked += 1;
    code(file).split("\n").forEach((line, index) => {
      const at = `${path.relative(root, file)}:${index + 1}`;
      if (COLOR.test(line.replace(/https?:\/\/\S+/g, ""))) problems.push(`${at} sets a color value: ${line.trim()}`);
      if (/\.(tsx|css)$/.test(file) && TIMED.test(line)) problems.push(`${at} has a motion that is not on the tokens: ${line.trim()}`);
      if (OTHER_SERVER.test(line)) problems.push(`${at} loads a font or a stylesheet from outside the box`);
      if (OLD_CHAT.test(line)) problems.push(`${at} uses an older chat panel, not the chat of packages/jchat`);
    });
  }
}

assert.ok(checked > 30, "the sources are found");
assert.deepEqual(problems, [], "docs/design/box-ui/README.md");
console.log(`test-box-ui-rules: ok (${["packages/jchat", ...moved.map((name) => `apps/${name}`)].join(", ")})`);
