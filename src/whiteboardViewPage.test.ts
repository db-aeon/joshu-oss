import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import express from "express";

import {
  registerWhiteboardViewRoutes,
  safeWhiteboardReturnPath,
  whiteboardLink,
  whiteboardViewPath,
} from "./whiteboardViewPage.js";

const boardPath = "Planning/Water bottle pictures.excalidraw";

interface Fixture {
  readonly origin: string;
  setSignedIn(value: boolean): void;
}

async function withPage(run: (fixture: Fixture) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "whiteboard-view-"));
  const filesRoot = path.join(root, "files");
  const pageDir = path.join(root, "build");
  await mkdir(path.join(filesRoot, "Planning"), { recursive: true });
  await mkdir(path.join(pageDir, "assets"), { recursive: true });
  await writeFile(path.join(filesRoot, boardPath), JSON.stringify({ type: "excalidraw", elements: [] }));
  await writeFile(path.join(filesRoot, "Planning", "notes.txt"), "a private note");
  await writeFile(
    path.join(pageDir, "view.html"),
    '<!doctype html><html><head><title>Whiteboard</title></head><body><div id="root"></div><script type="module" src="./assets/view-1.js"></script></body></html>',
  );
  await writeFile(path.join(pageDir, "assets", "view-1.js"), "console.log('view');");

  let signedIn = true;
  const router = express.Router();
  registerWhiteboardViewRoutes(router, {
    projectRoot: root,
    publicBasePath: "/joshu",
    pageDir,
    filesRoot: () => filesRoot,
    allowRequest: () => signedIn,
  });
  const app = express();
  app.use("/joshu", router);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  try {
    await run({
      origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      setSignedIn: (value) => {
        signedIn = value;
      },
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
}

const get = (url: string): Promise<Response> => fetch(url, { redirect: "manual" });

test("a whiteboard link is on the address of the box and can name one media card", () => {
  assert.equal(
    whiteboardLink("https://box.example.com/", "/joshu", boardPath),
    "https://box.example.com/joshu/whiteboard?path=Planning%2FWater+bottle+pictures.excalidraw",
  );
  assert.equal(
    whiteboardViewPath("/joshu", boardPath, "obj-0004"),
    "/joshu/whiteboard?path=Planning%2FWater+bottle+pictures.excalidraw&open=obj-0004",
  );
});

test("a browser with a desktop session gets the page, with its files under the address of the page", async () => {
  await withPage(async ({ origin }) => {
    const response = await get(`${origin}${whiteboardViewPath("/joshu", boardPath)}`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/html/);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const html = await response.text();
    assert.match(html, /<base href="\/joshu\/whiteboard\/" \/>/);
    assert.match(html, /<div id="root">/);

    const script = await get(`${origin}/joshu/whiteboard/assets/view-1.js`);
    assert.equal(script.status, 200);
    assert.match(await script.text(), /console\.log/);
    // The page folder serves no other file of the build and no file of the owner.
    assert.equal((await get(`${origin}/joshu/whiteboard/assets/../view.html`)).status, 404);
  });
});

test("a link with open=obj-0001 gives the page, and the page reads the media card from the link", async () => {
  await withPage(async ({ origin }) => {
    const response = await get(`${origin}${whiteboardViewPath("/joshu", boardPath, "obj-0001")}`);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /<div id="root">/);
  });
});

test("a browser with no desktop session goes to the sign-in page and comes back to the same link", async () => {
  await withPage(async ({ origin, setSignedIn }) => {
    setSignedIn(false);
    const response = await get(`${origin}${whiteboardViewPath("/joshu", boardPath, "obj-0001")}`);
    assert.equal(response.status, 302);
    const location = response.headers.get("location") ?? "";
    assert.ok(location.startsWith("/login.html?redirect="), location);
    const back = decodeURIComponent(location.slice("/login.html?redirect=".length));
    assert.equal(back, whiteboardViewPath("/joshu", boardPath, "obj-0001"));
    // The answer has no content of the whiteboard and no page.
    assert.doesNotMatch(await response.text(), /root|Water bottle/);

    // A value of open that is not the id of a media card is dropped from the return address.
    const odd = await get(`${origin}/joshu/whiteboard?path=${encodeURIComponent(boardPath)}&open=${encodeURIComponent("x&redirect=https://evil.example")}`);
    const oddBack = decodeURIComponent((odd.headers.get("location") ?? "").slice("/login.html?redirect=".length));
    assert.equal(oddBack, whiteboardViewPath("/joshu", boardPath));
  });
});

test("the return address is a whiteboard view of this box, and an address of another site is refused", () => {
  assert.equal(
    safeWhiteboardReturnPath("/joshu/whiteboard?path=Planning%2Fa.excalidraw", "/joshu"),
    "/joshu/whiteboard?path=Planning%2Fa.excalidraw",
  );
  for (const bad of [
    "https://evil.example/joshu/whiteboard?path=a",
    "//evil.example/joshu/whiteboard?path=a",
    "/joshu/whiteboard",
    "/joshu/whiteboardx?path=a",
    "/joshu/handoff/12345678",
    "/joshu/whiteboard?path=a\r\nSet-Cookie: x=1",
    "/joshu/whiteboard?path=a\\b",
    "",
  ]) {
    assert.equal(safeWhiteboardReturnPath(bad, "/joshu"), "", bad);
  }
});

test("a whiteboard that does not exist gives a message and no file", async () => {
  await withPage(async ({ origin }) => {
    for (const missing of [
      "Planning/Deleted.excalidraw",
      // A file of the owner that is not a whiteboard, and a path outside the files of the owner.
      "Planning/notes.txt",
      "../../etc/passwd",
      "",
    ]) {
      const response = await get(`${origin}/joshu/whiteboard?path=${encodeURIComponent(missing)}`);
      assert.equal(response.status, 404, missing);
      const html = await response.text();
      assert.match(html, /This whiteboard does not exist/);
      assert.match(html, /Ask your companion for a new link/);
      assert.doesNotMatch(html, /private note|root:/);
    }
  });
});
