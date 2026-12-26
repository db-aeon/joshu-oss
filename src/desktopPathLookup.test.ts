import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

import { locateDesktopPath } from "./desktopPathLookup.js";

const usersRoot = fs.mkdtempSync(path.join(os.tmpdir(), "joshu-locate-"));
const desktopRoot = path.join(usersRoot, "owner", "Desktop");
const filesRoot = path.join(desktopRoot, "joshu's files");
const roots = { desktopRoot, filesRoot, joshuFilesDirName: "joshu's files" };
const write = (file: string, text = "x") => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
write(path.join(filesRoot, "Projects", "harbor client", "plan.md"));
write(path.join(desktopRoot, "deck.pptx"));
write(path.join(desktopRoot, "jMail.shortcut"), "module\njMail\njMail\nimg/joshu/mail.png\n");
write(path.join(desktopRoot, "Web.shortcut"), "url\nWeb\nhttps://example.com\nx.png\n");
write(path.join(usersRoot, "other", "Desktop", "secret.md"));
after(() => fs.rmSync(usersRoot, { recursive: true, force: true }));

test("each way to write a file finds the same file", () => {
  const item = { path: "user:/Desktop/joshu's files/Projects/harbor client/plan.md", kind: "file" };
  for (const name of [
    "Projects/harbor client/plan.md",
    "joshu's files/Projects/harbor client/plan.md",
    "joshu\u2019s files/Projects/harbor client/plan.md",
    "Desktop/joshu's files/Projects/harbor client/plan.md",
    "~/Desktop/joshu's files/Projects/harbor client/plan.md",
    "user:/Desktop/joshu's files/Projects/harbor client/plan.md",
    "joshu://Projects/harbor client/plan.md",
    "Projects / harbor client / plan.md",
    "joshu's%20files/Projects/harbor%20client/plan.md",
    path.join(filesRoot, "Projects/harbor client/plan.md"),
  ]) {
    assert.deepEqual(locateDesktopPath(roots, name), item, name);
  }
});

test("a folder, with or without a slash at the end", () => {
  const item = { path: "user:/Desktop/joshu's files/Projects", kind: "folder" };
  assert.deepEqual(locateDesktopPath(roots, "Projects"), item);
  assert.deepEqual(locateDesktopPath(roots, "joshu's files/Projects/"), item);
  assert.deepEqual(locateDesktopPath(roots, "joshu's files"), { path: "user:/Desktop/joshu's files", kind: "folder" });
});

test("a file on the Desktop, and the shortcut of an app", () => {
  assert.deepEqual(locateDesktopPath(roots, "deck.pptx"), { path: "user:/Desktop/deck.pptx", kind: "file" });
  assert.deepEqual(locateDesktopPath(roots, "jMail.shortcut"), { path: "user:/Desktop/jMail.shortcut", kind: "app", app: "jMail" });
  assert.equal(locateDesktopPath(roots, "Web.shortcut"), null);
});

test("nothing outside the folder of the owner", () => {
  for (const name of [
    "",
    ".",
    "/",
    "/etc/passwd",
    "user:/",
    "user:/../other/Desktop/secret.md",
    "%2e%2e/%2e%2e/%2e%2e/other/Desktop/secret.md",
    "Projects/missing.md",
    path.join(usersRoot, "other", "Desktop", "secret.md"),
  ]) {
    assert.equal(locateDesktopPath(roots, name), null, name);
  }
});
