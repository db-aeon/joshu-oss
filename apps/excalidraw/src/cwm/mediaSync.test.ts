import assert from "node:assert/strict";
import test from "node:test";

import { createEmptyWorkspace, type CwmObject, type CwmWorkspace } from "@joshu/whiteboard-cwm";
import type { ExcalidrawElement } from "@excalidraw/element/types";

import {
  drawMediaItems,
  loadThumbnails,
  mediaFileUrl,
  mediaThumbnailUrl,
  mediaUploadUrl,
  pollBoardEvents,
  resolveMediaApiBase,
} from "./mediaSync";

const stamp = "2026-11-30T00:00:00.000Z";
const thumbnail = { dataURL: "data:image/jpeg;base64,AAAA", width: 512, height: 288 };

function mediaCard(id: string): CwmObject {
  return {
    id,
    kind: "media",
    phase: "accepted",
    title: id,
    body: `Description of ${id}`,
    createdBy: "AI",
    createdAt: stamp,
    updatedAt: stamp,
    provenance: [],
    media: { mediaKind: "picture", file: `${id}-a.png`, thumbnail: `.thumbs/${id}.jpg`, source: "companion" },
  };
}

function workspaceAt(headSequence: number, ...objects: CwmObject[]): CwmWorkspace {
  const base = createEmptyWorkspace({ id: "workspace-sync" });
  return { ...base, headSequence, objects: Object.fromEntries(objects.map((item) => [item.id, item])) };
}

test("the media routes are next to the item routes", () => {
  const base = resolveMediaApiBase("/joshu/api/excalidraw/cwm/");
  assert.equal(base, "/joshu/api/excalidraw");
  assert.equal(
    mediaThumbnailUrl(base, "Planning/My ad.excalidraw", "obj-0001"),
    "/joshu/api/excalidraw/media/thumb?path=Planning%2FMy+ad.excalidraw&id=obj-0001",
  );
  assert.match(mediaFileUrl(base, "Planning/a.excalidraw", "obj-0001", true), /&download=1$/);
  assert.match(mediaUploadUrl(base, "Planning/a.excalidraw", "dog.png", { x: 10.4, y: -3.6 }), /name=dog.png&x=10&y=-4$/);
});

test("a thumbnail whose request failed gets no entry, and a missing thumbnail gets null", async () => {
  const loaded = await loadThumbnails([mediaCard("obj-0001"), mediaCard("obj-0002"), mediaCard("obj-0003")], async (id) => {
    if (id === "obj-0001") return thumbnail;
    if (id === "obj-0002") return null;
    throw new Error("network");
  });
  assert.deepEqual(loaded, { "obj-0001": thumbnail, "obj-0002": null });
});

test("a media card that arrives after a local move of a sticky note appears, and the sticky note keeps its place", async () => {
  // The window: one sticky note, and the items at event 4.
  let elements: readonly ExcalidrawElement[] = [
    { id: "sticky", type: "rectangle", x: 100, y: 100, width: 200, height: 100, isDeleted: false, version: 1 } as unknown as ExcalidrawElement,
  ];
  let workspace = workspaceAt(4);

  // The stub of the box: the companion added a media card as event 5.
  const boxWorkspace = workspaceAt(5, mediaCard("obj-0001"));
  const asked: number[] = [];
  const fetchHead = async (afterSequence: number): Promise<number> => {
    asked.push(afterSequence);
    return boxWorkspace.headSequence;
  };

  // The owner moves the sticky note before the next check.
  elements = elements.map((element) => ({ ...element, x: 640, y: 480, version: 2 }) as ExcalidrawElement);

  const newer = await pollBoardEvents({
    isVisible: () => true,
    localHead: () => workspace.headSequence,
    fetchHead,
    onNewer: async () => {
      workspace = boxWorkspace;
      // The owner moves the sticky note again while the thumbnail loads.
      const drawn = await drawMediaItems({
        getElements: () => elements,
        workspace,
        loadThumbnail: async () => {
          elements = elements.map((element) => ({ ...element, x: 700, version: 3 }) as ExcalidrawElement);
          return thumbnail;
        },
      });
      elements = drawn.elements;
    },
  });

  assert.equal(newer, true);
  assert.deepEqual(asked, [4]);
  const sticky = elements.find((element) => element.id === "sticky");
  assert.equal(sticky?.x, 700, "the sticky note is where the owner put it");
  assert.equal(sticky?.y, 480);
  const card = elements.find((element) => element.type === "image");
  assert.ok(card, "the media card is on the whiteboard");
  assert.equal(card.link, "joshu://media/obj-0001");

  // The next check finds nothing new and draws nothing.
  let called = false;
  const again = await pollBoardEvents({
    isVisible: () => true,
    localHead: () => workspace.headSequence,
    fetchHead,
    onNewer: async () => {
      called = true;
    },
  });
  assert.equal(again, false);
  assert.equal(called, false);
});

test("a hidden window and a window with no whiteboard ask nothing", async () => {
  let asked = 0;
  const fetchHead = async (): Promise<number> => {
    asked += 1;
    return 9;
  };
  const onNewer = async (): Promise<void> => undefined;
  assert.equal(await pollBoardEvents({ isVisible: () => false, localHead: () => 1, fetchHead, onNewer }), false);
  assert.equal(await pollBoardEvents({ isVisible: () => true, localHead: () => null, fetchHead, onNewer }), false);
  assert.equal(asked, 0);
});

test("a save of the window that lands while the check runs is not taken for a newer event", async () => {
  let head = 4;
  let called = false;
  const newer = await pollBoardEvents({
    isVisible: () => true,
    localHead: () => head,
    fetchHead: async () => {
      head = 5; // the autosave of this window made event 5
      return 5;
    },
    onNewer: async () => {
      called = true;
    },
  });
  assert.equal(newer, false);
  assert.equal(called, false);
});
