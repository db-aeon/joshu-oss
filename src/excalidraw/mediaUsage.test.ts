import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { cachedWhiteboardMediaUsage, measureWhiteboardMedia } from "./mediaUsage.js";

test("the health check adds up the media folders of all whiteboards", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "cwm-usage-"));
  try {
    const put = async (file: string, bytes: number): Promise<void> => {
      const target = path.join(root, file);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, Buffer.alloc(bytes, 1));
    };
    assert.deepEqual(await measureWhiteboardMedia(root), { folders: 0, files: 0, bytes: 0 });

    await put("Planning/Spring campaign.excalidraw", 500);
    await put("Planning/Spring campaign.media/obj-0001-bottle.png", 1000);
    await put("Planning/Spring campaign.media/.thumbs/obj-0001.jpg", 200);
    await put("Planning/Ads/Water bottle.media/obj-0001-clip.mp4", 4000);
    // Files outside a media folder do not count.
    await put("Planning/notes.md", 9999);
    await put("Reports/report.pdf", 9999);

    assert.deepEqual(await measureWhiteboardMedia(root), { folders: 2, files: 3, bytes: 5200 });

    // The cached reader walks once a minute.
    let clock = 1_000_000;
    const read = cachedWhiteboardMediaUsage(() => root, () => clock);
    assert.equal((await read()).bytes, 5200);
    await put("Planning/Spring campaign.media/obj-0002-voice.mp3", 300);
    assert.equal((await read()).bytes, 5200);
    clock += 61_000;
    assert.deepEqual(await read(), { folders: 2, files: 4, bytes: 5500 });

    // A box with no files root reports zero and does not fail.
    assert.deepEqual(await cachedWhiteboardMediaUsage(() => null)(), { folders: 0, files: 0, bytes: 0 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
