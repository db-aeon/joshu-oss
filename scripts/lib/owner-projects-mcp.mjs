/**
 * Task tools and project tools of change owner-projects (design decision 2), served by the
 * connectors MCP server. Each tool that changes a task needs the task id and returns the state of
 * the task after the change: say a change to the owner only after the tool returned it.
 */

const CHANNEL = {
  type: "string",
  enum: ["sms", "email", "slack", "telegram", "jchat", "voice", "jchat_voice", "team", "system"],
  description: "Channel where the owner said it.",
};

const NAMED_CHANNEL = {
  type: "string",
  enum: ["sms", "email", "call", "slack", "telegram"],
  description:
    "The channel that the owner named for the result and the questions of this task, for example 'text me when it's done' (sms), 'email me' (email), 'call me back' (call). Leave it out when the owner named none.",
};

const TASK_ID = { type: "string", description: "Id of the task (Kanban task id, for example t_1a2b3c)." };

export const OWNER_PROJECTS_TOOLS = [
  {
    name: "task_start",
    description:
      "Start a task of the owner: background work in a project that runs until it is done or needs the owner. Use it for any request that is not a quick answer. Put the task into a project that exists (project), a new project that you name (newProjectName), or leave both empty for project other. The result comes back later on its own; tell the owner that you are on it, name the project, and (except by email) that the owner does not need to wait. When the owner named a channel for the result, for example 'text me when it's done', pass namedChannel. When the result has namedChannelWarning, the channel is not set up on the box and the task started without it: tell the owner.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short title of the task, for example 'Nonstop flight to Chicago next Tuesday'." },
        objective: { type: "string", description: "What the owner wants, in the owner's words where possible, with every detail the owner gave." },
        project: { type: "string", description: "Slug or name of a project that exists (see the project block or project_list)." },
        newProjectName: { type: "string", description: "Short name of a new project, when no project fits and the work is more than a one-off." },
        origin: {
          type: "object",
          description: "Where the owner asked.",
          properties: { channel: CHANNEL, chatId: { type: "string" }, threadId: { type: "string" }, messageId: { type: "string" } },
          required: ["channel"],
        },
        createdBy: { type: "string", description: "owner (default for a request of the owner), companion, or worker:<board>." },
        kind: {
          type: "string",
          enum: ["work", "question", "todo"],
          description:
            "question: a question to the owner that another Kanban task waits on. todo: something the owner asked you to save for later; no work runs, and nobody asks or reminds the owner about it until the owner starts it with task_begin. Make one to-do for each item.",
        },
        question: { type: "string", description: "For kind question: the one plain question to the owner." },
        namedChannel: NAMED_CHANNEL,
        linked: {
          type: "object",
          description: "For kind question: the Kanban task that waits on the answer.",
          properties: { board: { type: "string" }, taskId: { type: "string" } },
        },
      },
      required: ["title"],
    },
  },
  {
    name: "task_channel_set",
    description:
      "Record the channel that the owner named for this task, for example 'text me when it's done', 'email me the options instead', or 'call me back'. It holds for each later result and question of the task. channel none clears it. When the channel is not set up on the box, the tool fails with a plain error and the task keeps its channel: tell the owner that the channel is not set up. Say the channel to the owner only after the tool returned.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: TASK_ID,
        channel: { type: "string", enum: ["sms", "email", "call", "slack", "telegram", "none"], description: "The channel that the owner named, or none to clear it." },
      },
      required: ["taskId", "channel"],
    },
  },
  {
    name: "task_list",
    description: "List the open tasks of the owner, with project, kind, next step (companion, owner, other_person, or none for a to-do), question, and held. Use it for 'what's open?' and 'where are we on X?', and list the to-dos of each project apart from the other tasks.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "Only the tasks of this project (slug or name)." },
        includeClosed: { type: "boolean", description: "Also list done tasks." },
      },
    },
  },
  {
    name: "task_answer",
    description: "Record the owner's answer to the open question of a task (on any channel, also days later). The work continues with the answer.",
    inputSchema: {
      type: "object",
      properties: { taskId: TASK_ID, answer: { type: "string", description: "The owner's answer in the owner's words." }, channel: CHANNEL },
      required: ["taskId", "answer"],
    },
  },
  {
    name: "task_add_detail",
    description: "Pass a detail or a change of mind of the owner to the work on a task, for example 'nonstop only' or a corrected address. A running worker restarts and reads it, and a task that waits on another person runs again. Use this for a correction of an open task: do not do the step of the task yourself in the chat turn.",
    inputSchema: {
      type: "object",
      properties: { taskId: TASK_ID, detail: { type: "string" }, channel: CHANNEL },
      required: ["taskId", "detail"],
    },
  },
  {
    name: "task_wait_on",
    description: "Record that a task waits on another person (not the owner), for example Sam for a price list. An empty person clears it.",
    inputSchema: {
      type: "object",
      properties: { taskId: TASK_ID, person: { type: "string" }, note: { type: "string" } },
      required: ["taskId", "person"],
    },
  },
  {
    name: "task_complete",
    description: "Close a task when the owner says it is done. The box sends no more questions or reminders about it.",
    inputSchema: {
      type: "object",
      properties: { taskId: TASK_ID, note: { type: "string" }, channel: CHANNEL },
      required: ["taskId"],
    },
  },
  {
    name: "task_delete",
    description: "Stop a task and take it off the list when the owner does not want it. When a team member asked for it, the team is told that the owner said no.",
    inputSchema: {
      type: "object",
      properties: { taskId: TASK_ID, note: { type: "string" }, channel: CHANNEL },
      required: ["taskId"],
    },
  },
  {
    name: "task_hold",
    description: "Hold a task when the owner says it can wait: it stays open, with no questions or reminders until the owner brings it up. held=false ends the hold.",
    inputSchema: {
      type: "object",
      properties: { taskId: TASK_ID, held: { type: "boolean" }, channel: CHANNEL },
      required: ["taskId"],
    },
  },
  {
    name: "task_begin",
    description: "Start a to-do when the owner says to (for example 'go ahead with the blog posts'): a work task in the same project runs with the words of the to-do and of the owner, and the to-do closes. Tell the owner that you are on it.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: TASK_ID,
        words: { type: "string", description: "What the owner said when starting it, with any new detail." },
        channel: CHANNEL,
        origin: {
          type: "object",
          description: "Where the owner said to start it.",
          properties: { channel: CHANNEL, chatId: { type: "string" }, threadId: { type: "string" }, messageId: { type: "string" } },
          required: ["channel"],
        },
      },
      required: ["taskId"],
    },
  },
  {
    name: "project_list",
    description: "List the projects of the owner (slug, name, board).",
    inputSchema: { type: "object", properties: { includeArchived: { type: "boolean" } } },
  },
  {
    name: "project_create",
    description: "Make a new project with a short name. task_start with newProjectName also makes one.",
    inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
  },
  {
    name: "project_rename",
    description: "Rename a project when the owner asks. Its tasks, files, and questions stay with it.",
    inputSchema: {
      type: "object",
      properties: { project: { type: "string", description: "Slug or name." }, name: { type: "string", description: "New name." } },
      required: ["project", "name"],
    },
  },
  {
    name: "project_merge",
    description: "Put one project into another when the owner asks: the open tasks and files move, and the first project is archived.",
    inputSchema: {
      type: "object",
      properties: { project: { type: "string", description: "Project to put into the other (slug or name)." }, into: { type: "string", description: "Project that gets the work." } },
      required: ["project", "into"],
    },
  },
  {
    name: "nudge_settings",
    description:
      "Change how often and when the box reminds the owner about open questions, when the owner asks in plain words (for example 'send me fewer nudges', 'you can text me in the evening', 'no nudges on weekends'). Returns the settings after the change; say the change only after the tool returned.",
    inputSchema: {
      type: "object",
      properties: {
        nudges: { type: "string", enum: ["more", "fewer"], description: "more: one more nudge each day (at most 5). fewer: at most one nudge each day." },
        evenings: { type: "boolean", description: "true: nudges in the evening are allowed. false: not." },
        weekends: { type: "boolean", description: "true: nudges on weekends are allowed. false: not." },
      },
    },
  },
];

export const OWNER_PROJECTS_TOOL_NAMES = new Set(OWNER_PROJECTS_TOOLS.map((t) => t.name));

function req(args, key) {
  const value = String(args?.[key] ?? "").trim();
  if (!value) throw new Error(`${key} required`);
  return value;
}

const enc = encodeURIComponent;

/**
 * Run one tool. `http` has `post(path, body)` and `get(path)`, which throw on an HTTP error, so a
 * failed change returns an error and no state.
 */
export async function handleOwnerProjectsTool(name, args, http) {
  const a = args ?? {};
  switch (name) {
    case "task_start":
      return http.post("/api/owner-projects/tasks", {
        title: req(a, "title"),
        objective: a.objective,
        project: a.project,
        newProjectName: a.newProjectName ?? a.new_project_name,
        origin: a.origin,
        createdBy: a.createdBy ?? a.created_by ?? "owner",
        kind: a.kind,
        question: a.question,
        linked: a.linked,
        namedChannel: a.namedChannel ?? a.named_channel,
      });
    case "task_channel_set":
      return http.post(`/api/owner-projects/tasks/${enc(req(a, "taskId"))}/channel`, { channel: req(a, "channel") });
    case "task_list": {
      const q = new URLSearchParams();
      if (a.project) q.set("project", String(a.project));
      if (a.includeClosed) q.set("includeClosed", "true");
      return http.get(`/api/owner-projects/tasks${q.size ? `?${q}` : ""}`);
    }
    case "task_answer":
      return http.post(`/api/owner-projects/tasks/${enc(req(a, "taskId"))}/answer`, { answer: req(a, "answer"), channel: a.channel });
    case "task_add_detail":
      return http.post(`/api/owner-projects/tasks/${enc(req(a, "taskId"))}/detail`, { detail: req(a, "detail"), channel: a.channel });
    case "task_wait_on":
      return http.post(`/api/owner-projects/tasks/${enc(req(a, "taskId"))}/wait-on`, { person: a.person ?? "", note: a.note });
    case "task_complete":
      return http.post(`/api/owner-projects/tasks/${enc(req(a, "taskId"))}/complete`, { note: a.note, channel: a.channel });
    case "task_delete":
      return http.post(`/api/owner-projects/tasks/${enc(req(a, "taskId"))}/delete`, { note: a.note, channel: a.channel });
    case "task_hold":
      return http.post(`/api/owner-projects/tasks/${enc(req(a, "taskId"))}/hold`, { held: a.held !== false, channel: a.channel });
    case "task_begin":
      return http.post(`/api/owner-projects/tasks/${enc(req(a, "taskId"))}/begin`, { words: a.words, channel: a.channel, origin: a.origin });
    case "project_list":
      return http.get(`/api/owner-projects/projects${a.includeArchived ? "?includeArchived=true" : ""}`);
    case "project_create":
      return http.post("/api/owner-projects/projects", { name: req(a, "name") });
    case "project_rename":
      return http.post(`/api/owner-projects/projects/${enc(req(a, "project"))}/rename`, { name: req(a, "name") });
    case "project_merge":
      return http.post(`/api/owner-projects/projects/${enc(req(a, "project"))}/merge`, { into: req(a, "into") });
    case "nudge_settings":
      return http.post("/api/proactive/settings", { nudges: a.nudges, evenings: a.evenings, weekends: a.weekends });
    default:
      throw new Error(`unknown owner projects tool ${name}`);
  }
}
