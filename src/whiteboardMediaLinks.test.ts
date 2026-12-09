import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { CwmMediaService } from "./excalidraw/media.js";
import { mediaKindOfExtension } from "./excalidraw/mediaTools.js";
import { resolveCwmBoardPaths } from "./excalidraw/paths.js";
import { CwmBoardService } from "./excalidraw/service.js";
import { CwmBoardStore } from "./excalidraw/store.js";
import { whiteboardLink } from "./whiteboardViewPage.js";
import { MAX_MEDIA_UPLOAD_BYTES, mediaCardLinksInText, mediaFilesInText } from "./whiteboardMediaLinks.js";

const base = "https://box.example.com/joshu";
const boardPath = "Planning/Spring campaign.excalidraw";
const link = (open?: string) => whiteboardLink("https://box.example.com", "/joshu", boardPath, open);

test("a text names a media card with the whiteboard link that opens it", () => {
  const text = [
    "The picture and the clip are on the whiteboard.",
    `Picture: ${link("obj-0001")}`,
    `Clip (${link("obj-0002")}), and again ${link("obj-0002")}.`,
    `Whiteboard: ${link()}`,
    "Not ours: https://other.example.com/joshu/whiteboard?path=Planning%2Fx.excalidraw&open=obj-0001",
    "No media card: https://box.example.com/joshu/whiteboard?path=Planning%2Fx.excalidraw&open=../secret",
  ].join("\n");
  assert.deepEqual(mediaCardLinksInText(text, base), [
    { board: boardPath, id: "obj-0001" },
    { board: boardPath, id: "obj-0002" },
  ]);
  assert.deepEqual(mediaCardLinksInText("no link here", base), []);
});

test("the media file of each media card link goes with the text", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "media-links-"));
  try {
    const boards = new CwmBoardService(new CwmBoardStore(root));
    await boards.createBoard({ path: boardPath });
    const media = new CwmMediaService(boards.store, {
      probe: async (file) => {
        const kind = mediaKindOfExtension(path.extname(file).slice(1));
        return kind ? { kind } : null;
      },
      makeThumbnail: async () => false,
    });
    const folder = resolveCwmBoardPaths(root, boardPath).mediaFolderPath;
    await mkdir(folder, { recursive: true });
    const add = async (file: string, description: string) => {
      await writeFile(path.join(folder, file), "bytes");
      return (await media.addMediaCard({ path: boardPath, file, description, source: "companion" })).card;
    };
    const picture = await add("a.png", "Blue bottle on a rock");
    const clip = await add("b.mp4", "The hiker drinks");
    const huge = await add("c.mp4", "A very long clip");
    await truncate(path.join(folder, huge.media!.file), MAX_MEDIA_UPLOAD_BYTES + 1);
    const gone = await add("d.png", "A picture that the owner removed");
    await rm(path.join(folder, gone.media!.file));

    const resolve = async (board: string, id: string) => {
      const found = await media.resolveMediaCardFile(board, id, "file");
      return { absolutePath: found.absolutePath, description: found.card.body };
    };
    const text = `Done.\n${link(picture.id)}\n${link(clip.id)}\n${link(huge.id)}\n${link(gone.id)}\n${link("obj-0099")}\n${link()}`;
    const files = await mediaFilesInText(text, { publicBase: base, resolve });
    assert.deepEqual(files, [
      { path: path.join(folder, "obj-0001-blue-bottle-on-a-rock.png"), filename: "obj-0001-blue-bottle-on-a-rock.png", title: "Blue bottle on a rock" },
      { path: path.join(folder, "obj-0002-the-hiker-drinks.mp4"), filename: "obj-0002-the-hiker-drinks.mp4", title: "The hiker drinks" },
    ]);
    // A link to a whiteboard that does not exist, and a text with no link, give no file and no error.
    const other = whiteboardLink("https://box.example.com", "/joshu", "Planning/Nothing.excalidraw", "obj-0001");
    assert.deepEqual(await mediaFilesInText(other, { publicBase: base, resolve }), []);
    assert.deepEqual(await mediaFilesInText("The report is ready.", { publicBase: base, resolve }), []);
    assert.deepEqual(await mediaFilesInText(link(picture.id), { publicBase: base, resolve: async () => { throw new Error("no files folder"); } }), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
