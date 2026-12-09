import type { CwmMediaKind, CwmProposal, CwmSemanticOperation, CwmWorkspace } from "@joshu/whiteboard-cwm";
import type { ExcalidrawElement } from "@excalidraw/element/types";
import type { AppState } from "@excalidraw/excalidraw/types";

export const CWM_SNAPSHOT_MAX_ELEMENTS = 40;
export const CWM_SNAPSHOT_MAX_ELEMENT_TEXT = 120;
export const CWM_SNAPSHOT_MAX_BYTES = 8 * 1024;

export interface CwmScenePreviewItem {
  readonly id: string;
  readonly type: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly text: string;
  readonly selected: boolean;
  readonly cwmObjectId?: string;
}

/** Explicit selected canvas items with resolved text — preferred deixis over chat history. */
export interface CwmSelectedItem {
  readonly id: string;
  readonly type: string;
  /** The readable text of the element. For a media card, its description. */
  readonly text: string;
  /** The id of the item. For a media card, the id that the companion names, for example obj-0002. */
  readonly cwmObjectId?: string;
  /** Set for a media card: picture, video, or audio. */
  readonly mediaKind?: CwmMediaKind;
}

export interface CwmSceneSnapshot {
  readonly activeView: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
    readonly zoom: number;
  };
  readonly loadedFile: string | null;
  readonly selection: readonly string[];
  /** Selected elements with readable text (includes bound/container sticky text). */
  readonly selectedItems: readonly CwmSelectedItem[];
  /**
   * `live` = Excalidraw currently has these selected.
   * `anchored` = canvas focus was lost (e.g. user clicked chat) but we keep the last selection
   * for deixis until a new live selection replaces it.
   */
  readonly selectionSource: "live" | "anchored" | "none";
  readonly focusedRegions: readonly string[];
  readonly openingBrief: {
    readonly summary: string;
    readonly sourceObjectIds: readonly string[];
  } | null;
  readonly pendingProposal: {
    readonly id: string;
    readonly actionClass: string;
    readonly rationale: string;
    readonly operations: readonly string[];
  } | null;
  readonly scenePreview: readonly CwmScenePreviewItem[];
}

/** Last non-empty canvas selection kept across chat-focus deselection. */
export interface CwmAnchoredSelection {
  readonly selection: readonly string[];
  readonly selectedItems: readonly CwmSelectedItem[];
}

export interface CreateSceneSnapshotInput {
  readonly elements: readonly ExcalidrawElement[];
  readonly appState: Pick<
    AppState,
    "scrollX" | "scrollY" | "width" | "height" | "zoom" | "selectedElementIds"
  >;
  readonly loadedFile: string | null;
  readonly workspace: CwmWorkspace | null;
  readonly pendingProposal?: CwmProposal | null;
  /** Used when Excalidraw selection is empty after the user focuses the chat composer. */
  readonly anchoredSelection?: CwmAnchoredSelection | null;
}

const bounded = (value: string, max = CWM_SNAPSHOT_MAX_ELEMENT_TEXT): string =>
  value.replace(/\s+/g, " ").trim().slice(0, max);

const finite = (value: number): number => (Number.isFinite(value) ? Math.round(value * 100) / 100 : 0);

function operationSummary(operation: CwmSemanticOperation): string {
  switch (operation.type) {
    case "UPSERT_OBJECT":
      return `Upsert ${operation.object.kind} ${operation.object.title || operation.object.body}`;
    case "REMOVE_OBJECT":
      return `Remove object ${operation.objectId}`;
    case "UPSERT_RELATION":
      return `Upsert ${operation.relation.kind} relation ${operation.relation.id}`;
    case "REMOVE_RELATION":
      return `Remove relation ${operation.relationId}`;
    case "UPSERT_REGION":
      return `Upsert region ${operation.region.title}`;
    case "REMOVE_REGION":
      return `Remove region ${operation.regionId}`;
    case "SET_MODE":
      return `Set mode ${operation.mode}`;
    case "SET_FOCUS":
      return operation.focus ? "Focus workspace entities" : "Clear workspace focus";
    case "SET_OPENING_BRIEF":
      return operation.openingBrief ? "Update opening brief" : "Clear opening brief";
    case "SET_SCENE_BINDING":
      return `Update scene binding for ${operation.objectId}`;
  }
}

function elementText(element: ExcalidrawElement): string {
  if (element.type === "text") return bounded(element.originalText || element.text);
  const customData = element.customData as
    | { cwm?: { objectId?: unknown; previewText?: unknown; itemKind?: unknown } }
    | undefined;
  // The link of a media card only names its id. Its description says what it shows.
  if (customData?.cwm?.itemKind === "media" && typeof customData.cwm.previewText === "string") {
    return bounded(customData.cwm.previewText);
  }
  if (typeof element.link === "string" && element.link) return bounded(element.link);
  if (typeof customData?.cwm?.previewText === "string") {
    return bounded(customData.cwm.previewText);
  }
  return "";
}

/**
 * Sticky notes often select the rectangle container while the readable text lives on a bound
 * child. Resolve that text so selection deixis is usable by the agent.
 */
function resolveElementReadableText(
  element: ExcalidrawElement,
  elements: readonly ExcalidrawElement[],
): string {
  const direct = elementText(element);
  if (direct) return direct;

  const byId = new Map(elements.map((entry) => [entry.id, entry]));
  const bound = Array.isArray(element.boundElements) ? element.boundElements : [];
  for (const binding of bound) {
    const boundId =
      binding && typeof binding === "object" && "id" in binding
        ? String((binding as { id?: unknown }).id ?? "")
        : "";
    if (!boundId) continue;
    const boundElement = byId.get(boundId);
    if (!boundElement || boundElement.isDeleted) continue;
    const text = elementText(boundElement);
    if (text) return text;
  }

  for (const candidate of elements) {
    if (candidate.isDeleted || candidate.type !== "text") continue;
    if ((candidate as { containerId?: string | null }).containerId === element.id) {
      const text = elementText(candidate);
      if (text) return text;
    }
  }
  return "";
}

function isVisible(
  element: ExcalidrawElement,
  view: CwmSceneSnapshot["activeView"],
): boolean {
  return (
    element.x + element.width >= view.x &&
    element.y + element.height >= view.y &&
    element.x <= view.x + view.width &&
    element.y <= view.y + view.height
  );
}

function objectIdForElement(element: ExcalidrawElement, workspace: CwmWorkspace | null): string | undefined {
  const customData = element.customData as { cwm?: { objectId?: unknown } } | undefined;
  if (typeof customData?.cwm?.objectId === "string") return bounded(customData.cwm.objectId, 80);
  if (!workspace) return undefined;
  return Object.values(workspace.objects).find((object) =>
    object.sceneBinding?.elementIds.includes(element.id),
  )?.id;
}

export function snapshotSerializedBytes(snapshot: CwmSceneSnapshot): number {
  return new TextEncoder().encode(JSON.stringify(snapshot)).byteLength;
}

/**
 * Produce the small, deterministic context envelope sent to an agent. Selection and focused
 * semantic objects win over viewport-visible and off-screen elements.
 */
export function createBoundedSceneSnapshot(input: CreateSceneSnapshotInput): CwmSceneSnapshot {
  const zoom = Math.max(Number(input.appState.zoom?.value) || 1, 0.01);
  const activeView = {
    x: finite(-input.appState.scrollX),
    y: finite(-input.appState.scrollY),
    width: finite(input.appState.width / zoom),
    height: finite(input.appState.height / zoom),
    zoom: finite(zoom),
  };
  const liveSelectedIds = Object.keys(input.appState.selectedElementIds);
  const selected = new Set(liveSelectedIds);
  let selectionSource: CwmSceneSnapshot["selectionSource"] =
    liveSelectedIds.length > 0 ? "live" : "none";

  // Clicking the chat composer clears Excalidraw selection before the agent run. Keep the last
  // intentional canvas selection so "these" still resolves to what the user highlighted.
  const anchored = input.anchoredSelection;
  if (selected.size === 0 && anchored && anchored.selectedItems.length > 0) {
    for (const id of anchored.selection) selected.add(id);
    selectionSource = "anchored";
  }

  const focusedRegions = (input.workspace?.focus?.regionIds ?? []).slice(0, 12);
  const focusedObjects = new Set(input.workspace?.focus?.objectIds ?? []);
  for (const regionId of focusedRegions) {
    const region = input.workspace?.regions[regionId];
    region?.objectIds.forEach((id) => focusedObjects.add(id));
  }

  const liveElements = input.elements.filter((element) => !element.isDeleted);
  const liveSelectedItems: CwmSelectedItem[] = liveElements
    .filter((element) => liveSelectedIds.includes(element.id))
    .slice(0, 20)
    .map((element) => {
      const objectId = objectIdForElement(element, input.workspace);
      const item = objectId ? input.workspace?.objects[objectId] : undefined;
      const media = item?.kind === "media" ? item.media : undefined;
      // The description in the items is newer than the text that the element got when it was drawn.
      const text =
        media && item?.body ? bounded(item.body) : resolveElementReadableText(element, liveElements);
      return {
        id: bounded(element.id, 80),
        type: bounded(element.type, 30),
        text,
        ...(objectId ? { cwmObjectId: bounded(objectId, 80) } : {}),
        ...(media ? { mediaKind: media.mediaKind } : {}),
      };
    })
    // Prefer items that carry readable text when both a container and its text are selected.
    .sort((left, right) => Number(Boolean(right.text)) - Number(Boolean(left.text)));

  const selectedItems: CwmSelectedItem[] =
    selectionSource === "anchored" && anchored
      ? anchored.selectedItems.map((item) => ({
          id: bounded(item.id, 80),
          type: bounded(item.type, 30),
          text: bounded(item.text, CWM_SNAPSHOT_MAX_ELEMENT_TEXT),
          ...(item.cwmObjectId ? { cwmObjectId: bounded(item.cwmObjectId, 80) } : {}),
          ...(item.mediaKind ? { mediaKind: item.mediaKind } : {}),
        }))
      : liveSelectedItems;

  const ranked = liveElements
    .map((element, index) => {
      const objectId = objectIdForElement(element, input.workspace);
      const priority =
        (selected.has(element.id) ? 1_000 : 0) +
        (objectId && focusedObjects.has(objectId) ? 500 : 0) +
        (isVisible(element, activeView) ? 100 : 0) -
        index / Math.max(liveElements.length, 1);
      return { element, objectId, priority };
    })
    .sort((a, b) => b.priority - a.priority)
    .slice(0, CWM_SNAPSHOT_MAX_ELEMENTS);

  const pending =
    input.pendingProposal ??
    Object.values(input.workspace?.proposals ?? {}).find((proposal) => proposal.status === "PENDING") ??
    null;
  const snapshot: CwmSceneSnapshot = {
    activeView,
    loadedFile: input.loadedFile === null ? null : bounded(input.loadedFile, 240),
    selection:
      selectionSource === "anchored" && anchored
        ? anchored.selection.slice(0, 20).map((id) => bounded(id, 80))
        : [...liveSelectedIds].slice(0, 20).map((id) => bounded(id, 80)),
    selectedItems: selectedItems
      .filter((item) => item.text || item.cwmObjectId)
      .slice(0, 12)
      .map((item) => ({
        ...item,
        text: bounded(item.text, CWM_SNAPSHOT_MAX_ELEMENT_TEXT),
      })),
    selectionSource,
    focusedRegions: focusedRegions.map((id) => bounded(id, 80)),
    openingBrief: input.workspace?.openingBrief
      ? {
          summary: bounded(input.workspace.openingBrief.summary, 480),
          sourceObjectIds: input.workspace.openingBrief.sourceObjectIds
            .slice(0, 16)
            .map((id) => bounded(id, 80)),
        }
      : null,
    pendingProposal: pending
      ? {
          id: bounded(pending.id, 80),
          actionClass: pending.actionClass,
          rationale: bounded(pending.rationale ?? "", 320),
          operations: pending.operations.slice(0, 16).map((operation) => bounded(operationSummary(operation))),
        }
      : null,
    scenePreview: ranked.map(({ element, objectId }) => ({
      id: bounded(element.id, 80),
      type: bounded(element.type, 30),
      x: finite(element.x),
      y: finite(element.y),
      width: finite(element.width),
      height: finite(element.height),
      text: resolveElementReadableText(element, liveElements),
      selected: selected.has(element.id),
      ...(objectId ? { cwmObjectId: bounded(objectId, 80) } : {}),
    })),
  };

  // Defensive final fitting keeps the contract true even with pathological identifiers.
  while (snapshotSerializedBytes(snapshot) > CWM_SNAPSHOT_MAX_BYTES && snapshot.scenePreview.length > 0) {
    (snapshot.scenePreview as CwmScenePreviewItem[]).pop();
  }
  while (
    snapshotSerializedBytes(snapshot) > CWM_SNAPSHOT_MAX_BYTES &&
    (snapshot.pendingProposal?.operations.length ?? 0) > 0
  ) {
    (snapshot.pendingProposal!.operations as string[]).pop();
  }
  while (snapshotSerializedBytes(snapshot) > CWM_SNAPSHOT_MAX_BYTES && snapshot.selectedItems.length > 0) {
    (snapshot.selectedItems as CwmSelectedItem[]).pop();
  }
  while (snapshotSerializedBytes(snapshot) > CWM_SNAPSHOT_MAX_BYTES && snapshot.selection.length > 0) {
    (snapshot.selection as string[]).pop();
  }
  while (snapshotSerializedBytes(snapshot) > CWM_SNAPSHOT_MAX_BYTES && snapshot.focusedRegions.length > 0) {
    (snapshot.focusedRegions as string[]).pop();
  }
  if (snapshotSerializedBytes(snapshot) > CWM_SNAPSHOT_MAX_BYTES) {
    throw new Error("Could not fit Curatorial Whiteboard scene snapshot within 8KB");
  }
  return snapshot;
}
