// Test of the desktop links of jChat (change jchat-desktop-links): which names in an answer count as a place on
// the desktop of the owner. Run: npm run test:jchat-desktop-links
import assert from "node:assert/strict";
import test from "node:test";

import { boxPageOf, markDesktopLinks, nameInTarget, namesOfWhole, nextDesktopName, readDesktopMark, wrapSpacedTargets } from "../packages/jchat/src/desktopLinks.ts";

const PLAN = "joshu's files/Projects/harbor client/plan.md";

/** The names that jChat shows as links in a text, when `disk` holds the names that are there. */
function linksIn(text, disk) {
  const links = [];
  for (let next = nextDesktopName(text); next; ) {
    const name = next.names.find((candidate) => disk.includes(candidate));
    if (name) links.push(name);
    const end = name ? next.start + name.length : next.end;
    assert.ok(end > next.start, "the search goes on after each name");
    next = nextDesktopName(text, end);
  }
  return links;
}

test("a name with spaces is found, and the longest name wins", () => {
  assert.deepEqual(linksIn(`I saved it in ${PLAN}, have a look.`, [PLAN, "joshu's files/Projects/harbor", "joshu's files"]), [PLAN]);
  assert.deepEqual(linksIn("Projects/harbor client/plan.md", ["Projects/harbor client/plan.md"]), ["Projects/harbor client/plan.md"]);
  assert.deepEqual(linksIn(`It is in ${PLAN}`, ["joshu's files"]), [], "a file that is gone does not become a link to its folder");
});

test("each name of a sentence is found", () => {
  assert.deepEqual(linksIn(`Moved ${PLAN} to Desktop/b.md and Projects/c.md.`, [PLAN, "Desktop/b.md", "Projects/c.md"]), [PLAN, "Desktop/b.md", "Projects/c.md"]);
  assert.deepEqual(linksIn("Not Projects/gone file.md, but Projects/c.md", ["Projects/c.md"]), ["Projects/c.md"]);
});

test("each way to write a place is found", () => {
  for (const name of [
    "user:/Desktop/a.md",
    "joshu://Projects/a.md",
    "/var/lib/arozos/files/users/owner@example.com/Desktop/a.md",
    "~/Desktop/a.md",
    "Desktop/a.md",
    "joshu\u2019s files/a.md",
    "joshu's files",
    "Projects/harbor/plan.md",
    "Projects/harbor",
    "Projects/",
    "Desktop/Plan (final)",
  ]) {
    assert.deepEqual(linksIn(`It is in ${name}.`, [name]), [name], name);
  }
});

test("a web address and a plain word are not names", () => {
  assert.equal(nextDesktopName("It is on your Desktop at https://example.com/Desktop/a.md"), null);
});

test("the target of a link", () => {
  assert.equal(nameInTarget("user:/Desktop/a.md"), "user:/Desktop/a.md");
  assert.equal(nameInTarget("Projects/a.md"), "Projects/a.md");
  assert.equal(nameInTarget("file:///var/lib/arozos/files/users/o/Desktop/a.md"), "/var/lib/arozos/files/users/o/Desktop/a.md");
  for (const url of ["https://example.com/a", "mailto:a@example.com", "/joshu/api/x", "#part", ""]) assert.equal(nameInTarget(url), null, url);
});

test("a link target with spaces becomes a link that markdown reads", () => {
  assert.equal(wrapSpacedTargets("[plan](user:/Desktop/joshu's files/plan.md)"), "[plan](<user:/Desktop/joshu's files/plan.md>)");
  assert.equal(wrapSpacedTargets("[plan](joshu's files/Plan (final).md) ok"), "[plan](<joshu's files/Plan (final).md>) ok");
  assert.equal(wrapSpacedTargets('[web](https://example.com "A title")'), '[web](https://example.com "A title")');
});

test("the remark plugin marks names, and keeps web links and code", () => {
  const tree = {
    type: "root",
    children: [
      { type: "text", value: "See Projects/a.md now" },
      { type: "link", url: "https://example.com/", children: [{ type: "text", value: "Projects/b.md" }] },
      { type: "link", url: "user:/Desktop/c.md", children: [{ type: "text", value: "c" }] },
      { type: "inlineCode", value: "Projects/d.md" },
    ],
  };
  markDesktopLinks()(tree);
  assert.deepEqual(tree.children.map((node) => node.type), ["link", "link", "link", "inlineCode"]);
  assert.deepEqual(readDesktopMark(tree.children[0].url), { kind: "text", text: "See Projects/a.md now" });
  assert.equal(tree.children[1].url, "https://example.com/");
  assert.deepEqual(readDesktopMark(tree.children[2].url), { kind: "target", name: "user:/Desktop/c.md" });
  assert.equal(readDesktopMark("https://example.com/?text=a"), null);
});

test("a bold text can be one name, also with spaces around the slash", () => {
  const bold = (value) => {
    const tree = { type: "root", children: [{ type: "strong", children: [{ type: "text", value }] }] };
    markDesktopLinks()(tree);
    return readDesktopMark(tree.children[0].children[0].url);
  };
  const text = "Bot Design - Research Report / report.md.";
  assert.deepEqual(bold(text), { kind: "text", text, whole: true });
  assert.deepEqual(namesOfWhole(text), [text, "Bot Design - Research Report / report.md"]);
  assert.equal(bold("Research"), null);
});

test("a web link to the box", () => {
  const origin = "https://box.example.test";
  assert.deepEqual(boxPageOf(`${origin}/media?file=user%3A%2FDesktop%2Fa.md`, origin), { kind: "name", name: "user:/Desktop/a.md" });
  assert.deepEqual(boxPageOf(`${origin}/connectors/index.html`, origin), { kind: "page", pathname: "/connectors/index.html" });
  assert.deepEqual(boxPageOf(`${origin}/joshu/whiteboard?path=Media%2Fad.excalidraw`, origin), { kind: "name", name: "Media/ad.excalidraw" });
  assert.equal(boxPageOf(`${origin}/joshu/whiteboard?path=Media%2Fad.excalidraw&open=card1`, origin), null);
  assert.equal(boxPageOf(`${origin}/joshu/handoff/abc?sig=1`, origin), null);
  assert.equal(boxPageOf("https://example.com/connectors/", origin), null);
});
