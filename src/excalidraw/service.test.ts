import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import type { CwmEvent, CwmObject } from "@joshu/whiteboard-cwm";

import { CwmInputError } from "./errors.js";
import { CwmBoardService } from "./service.js";
import { CwmBoardStore } from "./store.js";

const now = "2026-11-29T00:00:00.000Z";
const boardPath = "Planning/Spring campaign.excalidraw";

function item(id: string, kind: CwmObject["kind"], extra: Partial<CwmObject> = {}): CwmObject {
  return {
    id,
    kind,
    phase: "accepted",
    body: `Body of ${id}`,
    createdBy: "AI",
    createdAt: now,
    updatedAt: now,
    provenance: [],
    ...extra,
  };
}

const mediaCard = item("obj-0001", "media", {
  body: "Blue bottle on a rock",
  media: { mediaKind: "picture", file: "obj-0001-blue-bottle.png", source: "companion" },
});

async function withService(
  run: (service: CwmBoardService) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "cwm-service-"));
  try {
    const service = new CwmBoardService(new CwmBoardStore(root), { now: () => now });
    await service.createBoard({ path: boardPath });
    await run(service);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** Write a media card the way the media card function of the Joshu API does, past the proposal route. */
async function writeMediaCard(service: CwmBoardService): Promise<void> {
  const head = await service.getHead(boardPath);
  await service.store.mutate(boardPath, head.workspace.headSequence, (loaded) => {
    const event: CwmEvent = {
      id: "event-media",
      workspaceId: loaded.workspace.id,
      sequence: loaded.workspace.headSequence + 1,
      kind: "OPERATIONS_APPLIED",
      actor: "AI",
      actionClass: "MECHANICAL",
      occurredAt: now,
      operations: [{ type: "UPSERT_OBJECT", object: mediaCard }],
      inverseOperations: [{ type: "REMOVE_OBJECT", objectId: mediaCard.id }],
    };
    return { event };
  });
}

test("the proposal route refuses to add a media card", async () => {
  await withService(async (service) => {
    await assert.rejects(
      service.propose({
        path: boardPath,
        headSequence: 0,
        operations: [{ type: "UPSERT_OBJECT", object: mediaCard }],
      }),
      (error) => error instanceof CwmInputError && /media card "obj-0001"/.test(error.message),
    );
    const head = await service.getHead(boardPath);
    assert.equal(head.workspace.headSequence, 0);
    assert.deepEqual(Object.keys(head.workspace.objects), []);
  });
});

test("the proposal route refuses a storyboard row and an id that the box gives", async () => {
  await withService(async (service) => {
    const row = item("scene-1", "scene", { scene: { number: 1, sees: "A hiker", hears: "Wind", seconds: 5, status: "approved" } });
    // A storyboard row, also with the status approved, comes only through the storyboard route.
    await assert.rejects(
      service.propose({ path: boardPath, headSequence: 0, operations: [{ type: "UPSERT_OBJECT", object: row }] }),
      (error) => error instanceof CwmInputError && /storyboard row "scene-1"/.test(error.message),
    );
    // A note under the id of a later media card or row would be replaced by it.
    for (const id of ["obj-0007", "scene-2"]) {
      await assert.rejects(
        service.propose({ path: boardPath, headSequence: 0, operations: [{ type: "UPSERT_OBJECT", object: item(id, "note") }] }),
        (error) => error instanceof CwmInputError && /is kept for a media card or a storyboard row/.test(error.message),
        id,
      );
    }
    const head = await service.getHead(boardPath);
    assert.deepEqual(Object.keys(head.workspace.objects), []);
  });
});

test("the proposal route refuses to change a media card, also into a note", async () => {
  await withService(async (service) => {
    await writeMediaCard(service);
    const head = await service.getHead(boardPath);
    assert.equal(head.workspace.mediaCounter, 1);

    await assert.rejects(
      service.propose({
        path: boardPath,
        headSequence: head.workspace.headSequence,
        operations: [{ type: "UPSERT_OBJECT", object: item("obj-0001", "note") }],
      }),
      (error) => error instanceof CwmInputError,
    );
    const after = await service.getHead(boardPath);
    assert.equal(after.workspace.objects["obj-0001"]?.kind, "media");
    assert.equal(after.workspace.objects["obj-0001"]?.media?.file, "obj-0001-blue-bottle.png");
  });
});

test("the proposal route still takes notes, and can bind and remove a media card", async () => {
  await withService(async (service) => {
    await writeMediaCard(service);
    let head = await service.getHead(boardPath);

    const note = await service.propose({
      path: boardPath,
      headSequence: head.workspace.headSequence,
      operations: [{ type: "UPSERT_OBJECT", object: item("note-1", "note") }],
    });
    assert.equal(note.workspace.objects["note-1"]?.kind, "note");

    const bound = await service.propose({
      path: boardPath,
      headSequence: note.workspace.headSequence,
      actor: "HUMAN",
      operations: [
        {
          type: "SET_SCENE_BINDING",
          objectId: "obj-0001",
          binding: { elementIds: ["element-1"], primaryElementId: "element-1" },
        },
      ],
    });
    assert.deepEqual(bound.workspace.objects["obj-0001"]?.sceneBinding?.elementIds, ["element-1"]);

    const removed = await service.propose({
      path: boardPath,
      headSequence: bound.workspace.headSequence,
      actor: "HUMAN",
      operations: [{ type: "REMOVE_OBJECT", objectId: "obj-0001" }],
    });
    assert.equal(removed.workspace.objects["obj-0001"], undefined);
    // The counter stays, so the next media card gets a new id.
    head = await service.getHead(boardPath);
    assert.equal(head.workspace.mediaCounter, 1);
  });
});
