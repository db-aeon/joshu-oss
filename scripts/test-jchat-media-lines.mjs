// Test of the files in a jChat answer (change media-studio-board): `MEDIA:<path>` lines become
// previews of files of the owner. Run: npx tsx scripts/test-jchat-media-lines.mjs
import assert from "node:assert/strict";
import test from "node:test";

import { arozPathFor, mediaKind, splitMediaLines } from "../apps/hermes-chat/src/mediaLines.ts";

const owner = "/var/lib/arozos/files/users/owner@example.com";

test("a MEDIA line becomes a file with the address of the ArozOS media route", () => {
  const text = `Done, 30 seconds of calm music.\n\nMEDIA:${owner}/Desktop/water-bottle-ad.mp3\n\nSay if you want another.`;
  const segments = splitMediaLines(text);
  assert.equal(segments.length, 3);
  assert.deepEqual(segments[0], { kind: "text", text: "Done, 30 seconds of calm music.\n" });
  assert.equal(segments[1].kind, "media");
  assert.deepEqual(segments[1].file, {
    path: `${owner}/Desktop/water-bottle-ad.mp3`,
    name: "water-bottle-ad.mp3",
    kind: "audio",
    url: `/media?file=${encodeURIComponent("user:/Desktop/water-bottle-ad.mp3")}`,
  });
  assert.deepEqual(segments[2], { kind: "text", text: "\nSay if you want another." });
});

test("the kind comes from the extension", () => {
  assert.equal(mediaKind("a/b.PNG"), "image");
  assert.equal(mediaKind("clip.mp4"), "video");
  assert.equal(mediaKind("voice.mp3"), "audio");
  assert.equal(mediaKind("report.pdf"), "file");
});

test("a path with spaces and an apostrophe keeps each character in the address", () => {
  const [segment] = splitMediaLines(`MEDIA:/data/arozos/files/users/o/Desktop/joshu's files/Planning/Ad.media/obj-0001-a bottle.png`);
  assert.equal(segment.kind, "media");
  assert.equal(segment.file.url, `/media?file=${encodeURIComponent("user:/Desktop/joshu's files/Planning/Ad.media/obj-0001-a bottle.png")}`);
});

test("a file outside the files of the owner gets no address", () => {
  assert.equal(arozPathFor("/etc/passwd"), null);
  assert.equal(arozPathFor(`${owner}/../other/x.png`), null);
  const [segment] = splitMediaLines("MEDIA:/tmp/x.png");
  assert.equal(segment.kind, "media");
  assert.equal(segment.file.url, null);
});

test("while the answer streams, an unfinished last MEDIA line stays out", () => {
  assert.deepEqual(splitMediaLines(`Here it is:\nMEDIA:${owner}/Desktop/x.m`, true), [{ kind: "text", text: "Here it is:" }]);
  const done = splitMediaLines(`Here it is:\nMEDIA:${owner}/Desktop/x.mp3`, false);
  assert.equal(done[1].kind, "media");
});

test("a text with no MEDIA line stays one text", () => {
  assert.deepEqual(splitMediaLines("No files here."), [{ kind: "text", text: "No files here." }]);
  assert.deepEqual(splitMediaLines("A word MEDIA: inside a line is text."), [{ kind: "text", text: "A word MEDIA: inside a line is text." }]);
});
