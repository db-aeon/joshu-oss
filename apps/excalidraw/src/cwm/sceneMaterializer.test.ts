import assert from "node:assert/strict";
import test from "node:test";

import {
  createEmptyWorkspace,
  type CwmObject,
  type CwmSemanticOperation,
} from "@joshu/whiteboard-cwm";
import type { ExcalidrawElement } from "@excalidraw/element/types";

import {
  composeCardText,
  materializeConfirmedOperations,
  normalizeSemanticOperations,
} from "./sceneMaterializer";

const workspace = createEmptyWorkspace({ id: "workspace-materializer" });
const object: CwmObject = {
  id: "claim-one",
  kind: "note",
  phase: "accepted",
  title: "A source-backed claim",
  body: "The semantic workspace owns this meaning.",
  createdBy: "AI",
  createdAt: "2026-07-27T00:00:00.000Z",
  updatedAt: "2026-07-27T00:00:00.000Z",
  provenance: [],
  geometry: { x: 100, y: 120, width: 240, height: 130 },
};

test("normalization assigns stable client scene bindings", () => {
  const operation: CwmSemanticOperation = { type: "UPSERT_OBJECT", object };
  const first = normalizeSemanticOperations([operation], workspace)[0];
  const second = normalizeSemanticOperations([operation], workspace)[0];
  assert.equal(first?.type, "UPSERT_OBJECT");
  assert.equal(second?.type, "UPSERT_OBJECT");
  if (first?.type !== "UPSERT_OBJECT" || second?.type !== "UPSERT_OBJECT") return;

  assert.deepEqual(first.object.sceneBinding, second.object.sceneBinding);
  assert.equal(first.object.sceneBinding?.elementIds.length, 2);
  assert.equal(workspace.objects[object.id], undefined, "normalization must not mutate committed state");
});

test("materialize leaves original sticky text alone and only adds an action note", () => {
  const sticky = {
    id: "sticky-bg",
    type: "rectangle",
    x: 100,
    y: 50,
    width: 200,
    height: 80,
    isDeleted: false,
    boundElements: [{ id: "sticky-text", type: "text" }],
  } as unknown as ExcalidrawElement;
  const stickyText = {
    id: "sticky-text",
    type: "text",
    x: 110,
    y: 60,
    width: 180,
    height: 60,
    text: "Mauricio call pending",
    originalText: "Mauricio call pending",
    containerId: "sticky-bg",
    isDeleted: false,
  } as unknown as ExcalidrawElement;

  const updated: CwmObject = {
    ...object,
    id: "note-mauricio",
    title: "Mauricio call",
    body: "Mauricio call happened — COMPLETED",
    sceneBinding: { elementIds: ["sticky-bg", "sticky-text"], primaryElementId: "sticky-bg" },
  };
  const next = materializeConfirmedOperations(
    [sticky, stickyText],
    [{ type: "UPSERT_OBJECT", object: updated }],
    workspace,
    "Mark Mauricio call done",
  );
  const note = next.find(
    (element) =>
      (element.customData as { cwm?: { role?: string } } | undefined)?.cwm?.role === "action_note",
  );
  assert.ok(note, "expected a plain action note");
  assert.equal(note?.type, "text");
  assert.match(String((note as { text?: string }).text ?? ""), /↳/);
  assert.ok((note?.y ?? 0) >= sticky.y + sticky.height);
  const textEl = next.find((element) => element.id === "sticky-text") as { text?: string } | undefined;
  assert.equal(textEl?.text, "Mauricio call pending", "original sticky text must stay unchanged");
});

test("new cards materialize without a redundant batch action note", () => {
  const normalized = normalizeSemanticOperations([{ type: "UPSERT_OBJECT", object }], workspace);
  const committed = materializeConfirmedOperations([], normalized, workspace, "Action items review");
  assert.ok(committed.some((element) => element.type === "rectangle" && element.strokeStyle === "solid"));
  assert.equal(
    committed.filter(
      (element) =>
        (element.customData as { cwm?: { role?: string } } | undefined)?.cwm?.role === "action_note",
    ).length,
    0,
    "fresh cards should not all get the transaction rationale stamped under them",
  );
});

test("identical re-UPSERT of existing CWM cards does not spam action notes", () => {
  const normalized = normalizeSemanticOperations([{ type: "UPSERT_OBJECT", object }], workspace);
  const first = materializeConfirmedOperations([], normalized, workspace, "Action items review");
  const withObject = {
    ...workspace,
    objects: {
      [object.id]: {
        ...object,
        sceneBinding:
          normalized[0]?.type === "UPSERT_OBJECT" ? normalized[0].object.sceneBinding : undefined,
      },
    },
  };
  const second = materializeConfirmedOperations(
    first,
    normalized,
    withObject,
    "Action items review again",
  );
  assert.equal(
    second.filter(
      (element) =>
        (element.customData as { cwm?: { role?: string } } | undefined)?.cwm?.role === "action_note",
    ).length,
    0,
  );
});

test("new cards bind text to the rectangle and grow height for wrapped body", () => {
  const longBody = [
    "Google Labs GPM, Mauricio call done, Barnaby + Megan still open.",
    "UP.Labs onsite happened; Jackson follow-up status unclear.",
    "Allen Hua — OneNote export + signup.",
    "Mara Chaben — Asterisk scheduling.",
    "Thierry Ho — still awaiting reply on the investor list.",
  ].join("\n");
  const longObject: CwmObject = {
    ...object,
    id: "long-note",
    title: "Waiting on Others",
    body: longBody,
    geometry: undefined,
  };
  const normalized = normalizeSemanticOperations([{ type: "UPSERT_OBJECT", object: longObject }], workspace);
  const committed = materializeConfirmedOperations([], normalized, workspace, "Seed board");
  const card = committed.find(
    (element) =>
      element.type === "rectangle" &&
      (element.customData as { cwm?: { role?: string } } | undefined)?.cwm?.role === "card",
  ) as
    | {
        id: string;
        height: number;
        width: number;
        boundElements?: Array<{ id: string; type: string }>;
      }
    | undefined;
  const text = committed.find(
    (element) =>
      element.type === "text" &&
      (element.customData as { cwm?: { role?: string } } | undefined)?.cwm?.role === "text",
  ) as
    | {
        containerId?: string | null;
        autoResize?: boolean;
        originalText?: string;
        text?: string;
        height: number;
      }
    | undefined;

  assert.ok(card, "expected a card rectangle");
  assert.ok(text, "expected bound text");
  assert.equal(text?.containerId, card?.id);
  assert.equal(text?.autoResize, true);
  assert.equal(card?.boundElements?.length, 1);
  assert.equal(card?.boundElements?.[0]?.type, "text");
  assert.ok((card?.height ?? 0) > 130, `card should grow beyond fixed 130px, got ${card?.height}`);
  assert.match(String(text?.originalText ?? ""), /Thierry Ho/);
  assert.ok(!String(text?.text ?? "").includes("…"), "wrapped text must not use ellipsis truncation");
});

test("new cards without geometry pack into a 2-column layout", () => {
  const a: CwmObject = { ...object, id: "pack-a", title: "A", body: "First card", geometry: undefined };
  const b: CwmObject = { ...object, id: "pack-b", title: "B", body: "Second card", geometry: undefined };
  const normalized = normalizeSemanticOperations(
    [
      { type: "UPSERT_OBJECT", object: a },
      { type: "UPSERT_OBJECT", object: b },
    ],
    workspace,
  );
  const committed = materializeConfirmedOperations([], normalized, workspace, "Pack");
  const cards = committed.filter(
    (element) =>
      element.type === "rectangle" &&
      (element.customData as { cwm?: { role?: string } } | undefined)?.cwm?.role === "card",
  );
  assert.equal(cards.length, 2);
  assert.equal(cards[0]?.y, cards[1]?.y, "first row shares the same y");
  assert.ok((cards[1]?.x ?? 0) > (cards[0]?.x ?? 0), "second card sits in the next column");
});

test("composeCardText does not duplicate identical title and body", () => {
  assert.equal(
    composeCardText("Same sticky text", "Same sticky text"),
    "Same sticky text",
  );
  assert.equal(
    composeCardText("Short title", "Short title with more detail later"),
    "Short title with more detail later",
  );
  assert.equal(
    composeCardText("Title", "Distinct body"),
    "Title\nDistinct body",
  );
});

test("materialize omits duplicated title when body already includes it", () => {
  const dup: CwmObject = {
    ...object,
    id: "dup-note",
    title: "3 open tasks: verify Mauricio call",
    body: "3 open tasks: verify Mauricio call",
    geometry: undefined,
  };
  const normalized = normalizeSemanticOperations([{ type: "UPSERT_OBJECT", object: dup }], workspace);
  const committed = materializeConfirmedOperations([], normalized, workspace, "Dedup");
  const text = committed.find(
    (element) =>
      element.type === "text" &&
      (element.customData as { cwm?: { role?: string } } | undefined)?.cwm?.role === "text",
  ) as { originalText?: string } | undefined;
  assert.equal(text?.originalText, "3 open tasks: verify Mauricio call");
});

// Media cards and storyboard rows (change media-studio-board, D4).

import {
  audioCardSvg,
  formatMediaLength,
  materializeMediaItems,
  mediaCardIdOfElement,
  mediaCardIdOfLink,
  mediaCardsThatNeedThumbnail,
  mediaCardsWithDeletedElements,
  placeholderSvg,
  storyboardRowText,
} from "./mediaMaterializer";

const stamp = "2026-11-30T00:00:00.000Z";

function mediaCard(id: string, media: NonNullable<CwmObject["media"]>, extra: Partial<CwmObject> = {}): CwmObject {
  return {
    id,
    kind: "media",
    phase: "accepted",
    title: `Card ${id}`,
    body: `Description of ${id}`,
    createdBy: "AI",
    createdAt: stamp,
    updatedAt: stamp,
    provenance: [],
    media,
    ...extra,
  };
}

function storyboardRow(number: number, status: "draft" | "approved" = "draft", sees = `What scene ${number} shows`): CwmObject {
  return {
    id: `scene-${number}`,
    kind: "scene",
    phase: "accepted",
    title: `Scene ${number}`,
    body: sees,
    createdBy: "AI",
    createdAt: stamp,
    updatedAt: stamp,
    provenance: [],
    scene: { number, sees, hears: `What scene ${number} sounds like`, seconds: 8, status },
  };
}

function workspaceWith(...objects: CwmObject[]) {
  const base = createEmptyWorkspace({ id: "workspace-media" });
  return { ...base, objects: Object.fromEntries(objects.map((item) => [item.id, item])) };
}

const thumbnail = { dataURL: "data:image/jpeg;base64,AAAA", width: 512, height: 288 };
const cwmOf = (element: ExcalidrawElement) =>
  (element.customData as { cwm: { objectId: string; itemKind: string; role: string; sceneId?: string } }).cwm;
const mediaElements = (elements: readonly ExcalidrawElement[]) =>
  elements.filter((element) => element.type === "image");

test("a media card with a thumbnail becomes an image element with a media link", () => {
  const picture = mediaCard("obj-0001", {
    mediaKind: "picture",
    file: "obj-0001-a-dog.png",
    thumbnail: ".thumbs/obj-0001.jpg",
    source: "companion",
  });
  const board = workspaceWith(picture);
  assert.deepEqual(mediaCardsThatNeedThumbnail([], board).map((item) => item.id), ["obj-0001"]);

  const result = materializeMediaItems([], board, { "obj-0001": thumbnail });
  assert.equal(result.changed, true);
  const [image] = mediaElements(result.elements);
  assert.ok(image);
  assert.equal(image.link, "joshu://media/obj-0001");
  assert.equal(mediaCardIdOfLink(image.link), "obj-0001");
  assert.equal(mediaCardIdOfElement(image), "obj-0001");
  assert.equal(cwmOf(image).itemKind, "media");
  // The thumbnail of 512 by 288 fits into the longest side of a free media card.
  assert.equal(image.width, 256);
  assert.equal(image.height, 144);
  assert.equal(result.files.length, 1);
  assert.equal(result.files[0]?.mimeType, "image/jpeg");
  assert.equal((image as unknown as { fileId: string }).fileId, result.files[0]?.id);
  assert.deepEqual(mediaCardsThatNeedThumbnail(result.elements, board), []);
});

test("a media card whose thumbnail is not loaded yet waits for the next run", () => {
  const video = mediaCard("obj-0001", {
    mediaKind: "video",
    file: "obj-0001-clip.mp4",
    thumbnail: ".thumbs/obj-0001.jpg",
    source: "companion",
  });
  const result = materializeMediaItems([], workspaceWith(video), {});
  assert.equal(result.changed, false);
  assert.equal(result.elements.length, 0);
});

test("a media card with a scene goes into the row of its scene", () => {
  const board = workspaceWith(
    storyboardRow(1),
    storyboardRow(2),
    mediaCard("obj-0001", {
      mediaKind: "video",
      file: "obj-0001-clip.mp4",
      thumbnail: ".thumbs/obj-0001.jpg",
      source: "companion",
      sceneId: "scene-2",
    }),
    mediaCard("obj-0002", {
      mediaKind: "video",
      file: "obj-0002-clip.mp4",
      thumbnail: ".thumbs/obj-0002.jpg",
      source: "companion",
      sceneId: "scene-2",
    }),
  );
  const result = materializeMediaItems([], board, { "obj-0001": thumbnail, "obj-0002": thumbnail });
  const rowTwo = result.elements.find(
    (element) => cwmOf(element).objectId === "scene-2" && cwmOf(element).role === "card",
  );
  assert.ok(rowTwo);
  const [first, second] = mediaElements(result.elements);
  assert.ok(first && second);
  assert.equal(first.y, rowTwo.y, "the clip is at the height of its row");
  assert.ok(first.x >= rowTwo.x + rowTwo.width, "the clip is to the right of the row");
  assert.ok(second.x >= first.x + first.width, "the second clip is to the right of the first clip");
  assert.equal(cwmOf(first).sceneId, "scene-2");
});

test("an audio file becomes a drawn card with the name and the length", () => {
  const audio = mediaCard(
    "obj-0003",
    { mediaKind: "audio", file: "obj-0003-voice.mp3", durationSeconds: 42.4, source: "companion" },
    { title: "Voice of the narrator" },
  );
  const board = workspaceWith(audio);
  assert.deepEqual(mediaCardsThatNeedThumbnail([], board), [], "an audio file has no thumbnail to load");
  const result = materializeMediaItems([], board, {});
  const [image] = mediaElements(result.elements);
  assert.ok(image);
  assert.equal(result.files[0]?.mimeType, "image/svg+xml");
  const svg = audioCardSvg("Voice of the narrator", 42.4);
  assert.match(svg, /Voice of the narrator/);
  assert.match(svg, /Audio, 0:42/);
  assert.equal(formatMediaLength(3729), "1:02:09");
  assert.equal(formatMediaLength(undefined), "");
});

test("a media card with no thumbnail gets a placeholder with its kind and its description", () => {
  const noThumbnail = mediaCard("obj-0004", { mediaKind: "video", file: "obj-0004-clip.mp4", source: "owner" });
  const thumbnailGone = mediaCard("obj-0005", {
    mediaKind: "picture",
    file: "obj-0005-a.png",
    thumbnail: ".thumbs/obj-0005.jpg",
    source: "owner",
  });
  // null says that the box answered that it has no thumbnail file.
  const result = materializeMediaItems([], workspaceWith(noThumbnail, thumbnailGone), { "obj-0005": null });
  assert.equal(mediaElements(result.elements).length, 2);
  assert.deepEqual(result.files.map((file) => file.mimeType), ["image/svg+xml", "image/svg+xml"]);
  const svg = placeholderSvg("video", "A <dog> & a cat");
  assert.match(svg, /Video, no thumbnail/);
  assert.match(svg, /A &lt;dog&gt; &amp; a cat/);
});

test("three storyboard rows are drawn in order, and a second run draws nothing twice", () => {
  const board = workspaceWith(storyboardRow(3), storyboardRow(1), storyboardRow(2, "approved"));
  const first = materializeMediaItems([], board, {});
  const cards = first.elements.filter((element) => cwmOf(element).role === "card");
  assert.deepEqual(cards.map((element) => cwmOf(element).objectId), ["scene-1", "scene-2", "scene-3"]);
  assert.ok(cards[0]!.y < cards[1]!.y && cards[1]!.y < cards[2]!.y);
  assert.equal(first.elements.length, 6, "each row is a card and its text");
  assert.match(storyboardRowText(board.objects["scene-2"]!), /^Scene 2, 8 seconds, approved\nSees: /);

  const second = materializeMediaItems(first.elements, board, {});
  assert.equal(second.changed, false);
  assert.equal(second.elements, first.elements);
  assert.equal(second.files.length, 0);
});

test("a changed row gets its new text, and a row that the storyboard dropped loses its elements", () => {
  const before = workspaceWith(storyboardRow(1), storyboardRow(2));
  const drawn = materializeMediaItems([], before, {});
  const after = workspaceWith(storyboardRow(1, "approved", "A new opening shot"));
  const result = materializeMediaItems(drawn.elements, after, {});
  assert.equal(result.changed, true);
  assert.equal(result.elements.length, 2, "the elements of scene 2 are gone");
  const text = result.elements.find((element) => element.type === "text") as unknown as { originalText: string };
  assert.match(text.originalText, /Scene 1, 8 seconds, approved\nSees: A new opening shot/);
  assert.equal(materializeMediaItems(result.elements, after, {}).changed, false);
});

test("a media card that the owner deleted is not drawn again and is reported for removal", () => {
  const picture = mediaCard("obj-0001", {
    mediaKind: "picture",
    file: "obj-0001-a.png",
    thumbnail: ".thumbs/obj-0001.jpg",
    source: "companion",
  });
  const board = workspaceWith(picture);
  assert.deepEqual(mediaCardsWithDeletedElements([], board), [], "a media card that was never drawn is not deleted");
  const drawn = materializeMediaItems([], board, { "obj-0001": thumbnail });
  assert.deepEqual(mediaCardsWithDeletedElements(drawn.elements, board), []);
  const deleted = drawn.elements.map((element) => ({ ...element, isDeleted: true })) as ExcalidrawElement[];
  assert.deepEqual(mediaCardsWithDeletedElements(deleted, board), ["obj-0001"]);
  assert.equal(materializeMediaItems(deleted, board, { "obj-0001": thumbnail }).changed, false);
});

test("a dropped file is centered on the point of the drop, and other media cards go below the scene", () => {
  const sticky = { id: "sticky", type: "rectangle", x: 500, y: 300, width: 200, height: 100, isDeleted: false } as unknown as ExcalidrawElement;
  const dropped = mediaCard(
    "obj-0001",
    { mediaKind: "picture", file: "obj-0001-a.png", thumbnail: ".thumbs/obj-0001.jpg", source: "owner" },
    { geometry: { x: 1000, y: 1000, width: 0, height: 0 } },
  );
  const made = mediaCard("obj-0002", {
    mediaKind: "picture",
    file: "obj-0002-b.png",
    thumbnail: ".thumbs/obj-0002.jpg",
    source: "companion",
  });
  const result = materializeMediaItems([sticky], workspaceWith(dropped, made), {
    "obj-0001": thumbnail,
    "obj-0002": thumbnail,
  });
  const byId = Object.fromEntries(mediaElements(result.elements).map((element) => [cwmOf(element).objectId, element]));
  assert.equal(byId["obj-0001"]!.x, 1000 - 128);
  assert.equal(byId["obj-0001"]!.y, 1000 - 72);
  assert.ok(byId["obj-0002"]!.y >= 400, "the other media card is below the sticky note");
  assert.equal(result.elements[0], sticky, "the elements of the owner are not changed");
});
