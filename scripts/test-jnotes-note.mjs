#!/usr/bin/env npx tsx
/**
 * jNotes keeps a note (spec jnotes): the address that the browser loads for an image link, the
 * Markdown that the editor gives back for an image, the front matter, and wiki links. Milkdown 7.22.1 dropped an image with
 * no title and replaced the alt text with a number, so run this test at each Milkdown upgrade.
 *
 * Usage: npm run test:jnotes-note
 */
import assert from "node:assert/strict";

import { imageBlockSchema } from "@milkdown/kit/component/image-block";

import { noteArozPath, resolveImageUrl } from "../apps/md-editor/src/imageUrl.ts";
import { keepWikiLinks, splitFrontMatter } from "../apps/md-editor/src/noteText.ts";

const media = (file) => `/media?file=${encodeURIComponent(file)}`;

// ---------- The address of an image ----------
{
  const note = "user:/Desktop/UX Report/report.md";
  const resolve = (src) => resolveImageUrl(src, note);
  assert.equal(resolve("images/a.png"), media("user:/Desktop/UX Report/images/a.png"));
  assert.equal(resolve("./images/a.png"), media("user:/Desktop/UX Report/images/a.png"));
  assert.equal(resolve("../Other/a%20b.png"), media("user:/Desktop/Other/a b.png"), "a link is decoded once");
  assert.equal(resolve("100%.png"), media("user:/Desktop/UX Report/100%.png"), "a bare percent sign is a part of the name");
  assert.equal(resolve("a%23b.png?v=2#top"), media("user:/Desktop/UX Report/a#b.png"), "a query is not a part of the name");
  for (const src of ["", "https://example.com/a.png", "//example.com/a.png", "data:image/png;base64,AAAA", "blob:https://box/1", "/media?file=user%3A%2Fa.png", "#top"]) {
    assert.equal(resolve(src), src, `${src || "an empty link"} stays as it is`);
  }
  assert.equal(resolve("../../../a.png"), "../../../a.png", "a link out of the files of the owner is not resolved");
  assert.equal(resolveImageUrl("images/a.png", null), "images/a.png", "a note with no file has no folder");
}

// ---------- The path of the note ----------
{
  const ctx = { joshuFilesDirName: "mina's files", arozPathPrefix: "user:/Desktop/mina's files", arozDesktopPrefix: "user:/Desktop" };
  const target = (root, relativePath, arozFilepath) => ({ root, relativePath, filename: "n.md", arozFilepath });
  assert.equal(noteArozPath(target("desktop", "R/n.md", "user:/Desktop/R/n.md"), ctx), "user:/Desktop/R/n.md");
  assert.equal(noteArozPath(target("desktop", "R/n.md"), ctx), "user:/Desktop/R/n.md");
  assert.equal(noteArozPath(target("files", "Projects/n.md"), ctx), "user:/Desktop/mina's files/Projects/n.md");
  assert.equal(noteArozPath(target("files", "n.md"), null), "user:/Desktop/joshu's files/n.md");
}

// ---------- Milkdown keeps the image, its link, and its alt text ----------
{
  // extendSchema is the public way to the schema of a node: it gives the schema of Milkdown to the
  // callback. The schema needs no editor and no browser.
  let schema;
  imageBlockSchema.extendSchema((original) => {
    schema = original({});
    return original;
  });

  for (const image of [
    { url: "images/a.png", alt: "A chart of sales", title: null },
    { url: "images/a.png", alt: "A chart of sales", title: "Sales" },
    { url: "images/a.png", alt: "", title: null },
  ]) {
    let attrs;
    schema.parseMarkdown.runner({ addNode: (_type, value) => (attrs = value) }, { type: "image-block", ...image }, {});
    assert.equal(typeof attrs.caption, "string", "ProseMirror refuses a caption that is not a string, and the image is lost");

    let written;
    const state = { openNode() {}, closeNode() {}, addNode: (_type, _children, _value, props) => (written = props) };
    schema.toMarkdown.runner(state, { type: { name: "image-block" }, attrs });
    assert.equal(written.url, image.url, "the link of the note stays");
    assert.equal(written.alt, image.alt, "the alt text stays");
    assert.equal(written.title || null, image.title, "the title stays");
  }
}

// ---------- Front matter ----------
{
  const split = (frontMatter, body) => assert.deepEqual(splitFrontMatter(frontMatter + body), { frontMatter, body });
  split("---\nstatus: active\ntags: [a, b]\n---\n\n", "# Acme\n\n---\n\nText\n");
  split("---\r\nstatus: active\r\n---\r\n", "# Acme\r\n");
  split("---\nstatus: active\n---", "");
  split("---\nstatus: active\n---\n\n", "    code\n");
  split("", "# Acme\n\n---\n\nstatus: active\n\n---\n");
  split("", "---\n\nA rule at the top, then text.\n\n---\n");
  split("", "---\nstatus: active\n\nNo closing line.\n");
  split("", "");
}

// ---------- Wiki links ----------
{
  assert.equal(keepWikiLinks("See \\[\\[Acme Corp]] and \\[\\[people/jo\\_b|Jo]]."), "See [[Acme Corp]] and [[people/jo_b|Jo]].");
  assert.equal(keepWikiLinks("\\[not a link] and \\[\\[open"), "\\[not a link] and \\[\\[open", "other brackets stay escaped");
}

console.log("test-jnotes-note: ok");
