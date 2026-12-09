import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  buildAppAgentSystemMessages,
  buildWhiteboardBoardMutationNudge,
  formatSelectedItemsGrounding,
  isExcalidrawBoardMutatingAction,
  latestUserText,
  requiresExcalidrawBoardMutation,
} from "./agUiAppContext.js";

test("board-mutating actions are propose/recall/stage only", () => {
  assert.equal(isExcalidrawBoardMutatingAction("proposeTransaction"), true);
  assert.equal(isExcalidrawBoardMutatingAction("recallToBoard"), true);
  assert.equal(isExcalidrawBoardMutatingAction("stageOpening"), true);
  assert.equal(isExcalidrawBoardMutatingAction("showFocus"), false);
  assert.equal(isExcalidrawBoardMutatingAction("openBoard"), false);
});

test("empty ready board requires mutation for any non-trivial turn", () => {
  assert.equal(
    requiresExcalidrawBoardMutation({ cwmReady: true, scenePreview: [] }, "lets review action items"),
    true,
  );
  assert.equal(
    requiresExcalidrawBoardMutation({ cwmReady: true, scenePreview: [] }, "ok"),
    false,
  );
  assert.equal(
    requiresExcalidrawBoardMutation({ cwmReady: false, scenePreview: [] }, "review action items"),
    false,
  );
});

test("populated board requires mutation for review/orient language only", () => {
  const gui = {
    cwmReady: true,
    scenePreview: [{ id: "a", text: "existing sticky" }],
  };
  assert.equal(requiresExcalidrawBoardMutation(gui, "how many stickies do I see?"), false);
  assert.equal(requiresExcalidrawBoardMutation(gui, "review action items across pipelines"), true);
  assert.equal(requiresExcalidrawBoardMutation(gui, "what's open"), true);
});

test("latestUserText ignores earlier turns", () => {
  assert.equal(
    latestUserText([
      { role: "user", content: "first" },
      { role: "assistant", content: "hi" },
      { role: "user", content: "second" },
    ]),
    "second",
  );
});

test("board mutation nudge mentions protocol and guiActions", () => {
  const nudge = buildWhiteboardBoardMutationNudge();
  assert.match(nudge, /PROTOCOL VIOLATION/);
  assert.match(nudge, /proposeTransaction/);
});

test("two selected media cards are named by their id and their kind", () => {
  const gui = {
    selectionSource: "live",
    selectedItems: [
      { id: "cwm-card-a", type: "image", text: "A dog on a red sofa", cwmObjectId: "obj-0001", mediaKind: "picture" },
      { id: "cwm-card-b", type: "image", text: "The dog jumps off the sofa", cwmObjectId: "obj-0002", mediaKind: "video" },
      { id: "sticky", type: "rectangle", text: "Call the printer" },
    ],
  };
  const grounding = formatSelectedItemsGrounding(gui);
  assert.ok(grounding);
  assert.match(grounding, /media card obj-0001 \(picture\): A dog on a red sofa/);
  assert.match(grounding, /media card obj-0002 \(video\): The dog jumps off the sofa/);
  assert.match(grounding, /"Call the printer"/);

  const manifest = JSON.parse(
    readFileSync(new URL("../arozos/subservice/excalidraw/joshu.app.json", import.meta.url), "utf8"),
  );
  const [message] = buildAppAgentSystemMessages(manifest, { mode: "embedded", gui });
  const prompt = String(message?.content ?? "");
  assert.match(prompt, /REQUIRED CANVAS SELECTION[^\n]*"cwmObjectId":"obj-0002","mediaKind":"video"/);
  assert.match(prompt, /A selectedItems entry with mediaKind is a media card/);
  assert.match(prompt, /A transaction cannot add or change a media card or a storyboard row/);
});
