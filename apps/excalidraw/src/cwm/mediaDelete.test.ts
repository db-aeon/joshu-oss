/**
 * The delete of a media card, from the window to the files of the box (change
 * media-studio-board, task 4.5): the window draws the media card, the owner deletes its element,
 * the window removes the item, and the next load finds no element and no item. The media file
 * stays in the media folder.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import type { ExcalidrawElement } from "@excalidraw/element/types";

import { CwmMediaService } from "../../../../src/excalidraw/media.js";
import { resolveCwmBoardPaths } from "../../../../src/excalidraw/paths.js";
import { CwmBoardService } from "../../../../src/excalidraw/service.js";
import { CwmBoardStore } from "../../../../src/excalidraw/store.js";
import { materializeMediaItems, mediaCardsWithDeletedElements } from "./mediaMaterializer";

const boardPath = "Planning/Delete test.excalidraw";
const thumbnail = { dataURL: "data:image/jpeg;base64,AAAA", width: 512, height: 288 };

function sceneFile(elements: readonly ExcalidrawElement[]): unknown {
  // The save of the window leaves out the deleted elements, as Excalidraw does.
  return {
    type: "excalidraw",
    version: 2,
    source: "test",
    elements: elements.filter((element) => !element.isDeleted),
    appState: {},
    files: {},
  };
}

test("a deleted media card has no element and no item after the next load, and its media file stays", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "cwm-media-delete-"));
  try {
    const store = new CwmBoardStore(root);
    const boards = new CwmBoardService(store);
    await boards.createBoard({ path: boardPath });
    const paths = resolveCwmBoardPaths(root, boardPath);
    await mkdir(paths.mediaFolderPath, { recursive: true });
    await writeFile(path.join(paths.mediaFolderPath, "dog.png"), "picture bytes");
    const media = new CwmMediaService(store, {
      probe: async () => ({ kind: "picture" }),
      makeThumbnail: async () => true,
    });
    const added = await media.addMediaCard({
      path: boardPath,
      file: "dog.png",
      description: "A dog on a red sofa",
      source: "companion",
    });
    const mediaFile = path.join(paths.mediaFolderPath, added.card.media!.file);

    // The window draws the media card and saves the drawing.
    let workspace = (await boards.getHead(boardPath)).workspace;
    const drawn = materializeMediaItems([], workspace, { [added.card.id]: thumbnail });
    assert.equal(drawn.elements.length, 1);
    workspace = (
      await boards.checkpoint({
        path: boardPath,
        headSequence: workspace.headSequence,
        actor: "HUMAN",
        scene: sceneFile(drawn.elements),
      })
    ).workspace;

    // The owner deletes the element. The window removes the item and saves again.
    const afterDelete = drawn.elements.map((element) => ({ ...element, isDeleted: true })) as ExcalidrawElement[];
    const toRemove = mediaCardsWithDeletedElements(afterDelete, workspace);
    assert.deepEqual(toRemove, [added.card.id]);
    workspace = (
      await boards.propose({
        path: boardPath,
        headSequence: workspace.headSequence,
        actor: "HUMAN",
        operations: [{ type: "REMOVE_OBJECT", objectId: added.card.id }],
        rationale: "The owner deleted the media card",
      })
    ).workspace;
    await boards.checkpoint({
      path: boardPath,
      headSequence: workspace.headSequence,
      actor: "HUMAN",
      scene: sceneFile(afterDelete),
    });

    // The next load: no item, no element, and a drawing run that draws nothing.
    const loaded = (await boards.getHead(boardPath)).workspace;
    assert.equal(loaded.objects[added.card.id], undefined);
    const saved = JSON.parse(await readFile(paths.boardPath, "utf8")) as { elements: ExcalidrawElement[] };
    assert.deepEqual(saved.elements, []);
    assert.equal(materializeMediaItems(saved.elements, loaded, {}).changed, false);

    // The media file is still in the media folder, and its id is not given again.
    assert.equal((await stat(mediaFile)).isFile(), true);
    assert.equal(await readFile(mediaFile, "utf8"), "picture bytes");
    await writeFile(path.join(paths.mediaFolderPath, "cat.png"), "more bytes");
    const next = await media.addMediaCard({ path: boardPath, file: "cat.png", description: "A cat", source: "companion" });
    assert.notEqual(next.card.id, added.card.id);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
