import type {
  JoshuAppAgentManifest,
  JoshuGuiActionDef,
} from "@joshu/app-agent";

/** Semantic-only whiteboard actions. Session writes apply immediately on the canvas. */
export const WHITEBOARD_GUI_ACTIONS = [
  {
    name: "recallToBoard",
    description:
      "Retrieve a bounded, diverse packet from File Brain and Hindsight and apply note cards to the board",
    parameters: [
      {
        name: "query",
        type: "string",
        required: true,
        description:
          "Specific retrieval query grounded in the current whiteboard task",
      },
      {
        name: "limit",
        type: "number",
        description: "Optional total source-card limit; clamped to 1-6",
      },
    ],
  },
  {
    name: "stageOpening",
    description:
      "Apply an opening brief and source notes from what changed, tensions, open questions, and 2-3 possible starts",
    parameters: [
      {
        name: "brief",
        type: "object",
        required: true,
        description:
          "Object with summary, whatChanged[], tensions[], openQuestions[], and starts[]",
      },
      {
        name: "sources",
        type: "object",
        description:
          "Optional source cards keyed by id; each has title, excerpt/body, sourceUri/sourceId, and kind",
      },
    ],
  },
  {
    name: "proposeTransaction",
    description:
      "Upsert CWM text items of kind note, open_question, or decision. All apply immediately with a small action note under each target. The box makes media cards (kind media) and storyboard rows (kind scene), and a transaction cannot add or change them. Deletion and raw scene ops are forbidden",
    parameters: [
      {
        name: "transaction",
        type: "object",
        required: true,
        description: "Object containing rationale and semantic operations[]",
      },
    ],
  },
  {
    name: "showFocus",
    description:
      "Ephemerally highlight semantic object and region ids without changing canvas content",
    parameters: [
      {
        name: "focus",
        type: "object",
        required: true,
        description:
          "Object with objectIds[], regionIds[], and optional reason",
      },
    ],
  },
  {
    name: "focusRegion",
    description: "Move the viewport to an existing semantic region by id",
    parameters: [{ name: "regionId", type: "string", required: true }],
    voice: {
      shortcut: "focus_region",
      phrases: ["focus region", "show region", "go to region"],
      description:
        "Navigate to a known whiteboard region by id without changing board content",
    },
  },
  {
    name: "openBoard",
    description:
      "Open an eligible relative .excalidraw board path through jWhiteboard's loader",
    parameters: [{ name: "path", type: "string", required: true }],
    voice: {
      shortcut: "open_board",
      phrases: ["open whiteboard", "open board", "switch board"],
      description:
        "Open an eligible whiteboard path without editing its content",
    },
  },
] as const satisfies readonly JoshuGuiActionDef[];

/** Frontend agent slice; keep action names aligned with the subservice manifest. */
/**
 * Server actions, which the companion calls with no jWhiteboard window open, through
 * POST /joshu/api/apps/excalidraw/invoke. The Joshu API runs them (src/appInvokeApi.ts).
 */
export const WHITEBOARD_SERVER_ACTIONS = [
  {
    name: "listBoards",
    description:
      "List the whiteboards of the owner, each with its path, its name, and the number of its media cards",
  },
  {
    name: "listMedia",
    description: "List the media cards and the storyboard of one whiteboard",
    parameters: [
      {
        name: "path",
        type: "string",
        required: true,
        description:
          "Path of the whiteboard, for example Planning/Spring campaign.excalidraw",
      },
    ],
  },
  {
    name: "createBoard",
    description: "Make a new, empty whiteboard",
    parameters: [
      {
        name: "name",
        type: "string",
        required: true,
        description:
          "Name of the whiteboard, from the request of the owner. The whiteboard goes into folder Planning",
      },
    ],
  },
  {
    name: "addMedia",
    description:
      "Add a media card for a file that is already in the media folder of the whiteboard. The media tool does this itself for a file that it makes",
    parameters: [
      {
        name: "path",
        type: "string",
        required: true,
        description: "Path of the whiteboard",
      },
      {
        name: "file",
        type: "string",
        required: true,
        description: "Name of the file in the media folder of the whiteboard",
      },
      {
        name: "description",
        type: "string",
        required: true,
        description: "What the file shows, or what the owner hears",
      },
      {
        name: "role",
        type: "string",
        description: "Set to reference for a reference picture",
      },
      {
        name: "sceneId",
        type: "string",
        description:
          "Id of the storyboard row that the file belongs to, for example scene-2",
      },
    ],
  },
  {
    name: "describeMedia",
    description: "Change the description of a media card",
    parameters: [
      {
        name: "path",
        type: "string",
        required: true,
        description: "Path of the whiteboard",
      },
      {
        name: "id",
        type: "string",
        required: true,
        description: "Id of the media card, for example obj-0003",
      },
      {
        name: "description",
        type: "string",
        required: true,
        description: "The new description",
      },
    ],
  },
  {
    name: "setStoryboard",
    description:
      "Write the rows of the storyboard in order, and set their status. A shorter list removes the later rows",
    parameters: [
      {
        name: "path",
        type: "string",
        required: true,
        description: "Path of the whiteboard",
      },
      {
        name: "scenes",
        type: "object",
        required: true,
        description:
          "Array of rows in order, each with sees, hears, and seconds",
      },
      {
        name: "status",
        type: "string",
        description:
          "draft or approved. Set approved only after the owner approved the storyboard",
      },
    ],
  },
] as const;

export const WHITEBOARD_MANIFEST: JoshuAppAgentManifest = {
  id: "excalidraw",
  name: "jWhiteboard",
  agent: {
    skill: "whiteboard-gui",
    usesSkills: ["joshu-brain", "ea-time-block"],
    headless: false,
    actions: WHITEBOARD_SERVER_ACTIONS.map((action) => ({ ...action })),
    guiActions: [...WHITEBOARD_GUI_ACTIONS],
  },
};
