import assert from "node:assert/strict";
import test from "node:test";

import { parseViewRequest, viewDataUrl, viewErrorMessage } from "./viewModel";

test("a whiteboard link names the whiteboard and can name one media card", () => {
  assert.deepEqual(parseViewRequest("?path=Planning%2FWater+bottle+pictures.excalidraw&open=obj-0004"), {
    path: "Planning/Water bottle pictures.excalidraw",
    open: "obj-0004",
  });
  assert.deepEqual(parseViewRequest("?path=Planning%2Fa.excalidraw"), { path: "Planning/a.excalidraw", open: null });
  // A value that is not the id of a media card opens nothing.
  assert.equal(parseViewRequest("?path=a.excalidraw&open=../../etc").open, null);
  assert.equal(parseViewRequest("?path=a.excalidraw&open=scene-1").open, null);
  assert.deepEqual(parseViewRequest(""), { path: null, open: null });
});

test("the page asks the view route for the whiteboard of the link", () => {
  assert.equal(
    viewDataUrl("/joshu/api/excalidraw", "Planning/Water bottle pictures.excalidraw"),
    "/joshu/api/excalidraw/view?path=Planning%2FWater+bottle+pictures.excalidraw",
  );
});

test("each failure tells the owner what happened and what to do", () => {
  assert.match(viewErrorMessage(404), /does not exist.*Ask your companion for a new link/);
  assert.match(viewErrorMessage(401), /Sign in to the desktop/);
  assert.match(viewErrorMessage(0), /did not answer/);
  assert.match(viewErrorMessage(500), /Try again in a minute/);
});
