/**
 * Types of change owner-projects: a task of the owner is a goal-mode Kanban task with tenant
 * `owner` on the project board of its project (openspec/glossary.md, section "Owner projects").
 */

/** Tenant of a Kanban task that makes the Kanban task a task (the owner-task mark). */
export const OWNER_TASK_TENANT = "owner";

/** Project of the requests that fit no project. */
export const OTHER_PROJECT_SLUG = "other";

/** Channels of the owner. `voice` is a phone call, `jchat_voice` a voice chat in jChat. */
export type OwnerChannel = "sms" | "email" | "slack" | "telegram" | "jchat" | "voice" | "jchat_voice" | "team" | "system";

export const OWNER_CHANNELS: readonly OwnerChannel[] = [
  "sms",
  "email",
  "slack",
  "telegram",
  "jchat",
  "voice",
  "jchat_voice",
  "team",
  "system",
];

/**
 * A direct channel (openspec/glossary.md): a channel that alerts the owner when the box sends on
 * it. `call` is a callback. jChat is not a direct channel (change owner-direct-channels).
 */
export type DirectChannel = "sms" | "email" | "call" | "slack" | "telegram";

export const DIRECT_CHANNELS: readonly DirectChannel[] = ["sms", "email", "call", "slack", "telegram"];

export function isDirectChannel(value: unknown): value is DirectChannel {
  return typeof value === "string" && (DIRECT_CHANNELS as readonly string[]).includes(value);
}

/** Where the owner asked: the channel, and the chat or thread on that channel. */
export type TaskOrigin = {
  channel: OwnerChannel;
  chatId?: string;
  threadId?: string;
  messageId?: string;
};

/** Who acts next on a task (glossary term "Next step"). */
export type NextStep = "companion" | "owner" | "other_person" | "closed" | "none";

/**
 * Kind of a task: work, a question for the owner that another Kanban task waits on, or a to-do that
 * waits for the owner (glossary term "To-do"; change owner-email-companion-turn). A to-do has no
 * assignee, so no worker runs it, and its next step is "none" until the owner starts it.
 */
export type TaskKind = "work" | "question" | "todo";

/**
 * The task file: the fields that Kanban has no place for. Kanban stays the record of the state.
 * A task whose file is missing works with the defaults of `defaultTaskFile`.
 */
export type TaskFile = {
  version: 1;
  taskId: string;
  board: string;
  project: string;
  kind: TaskKind;
  createdBy: string;
  origin: TaskOrigin | null;
  /** Another person that the task waits on. Empty when the task waits on nobody. */
  waitsOn: string;
  /** The owner said that the task can wait (owner input skip). */
  held: boolean;
  /**
   * The named channel of the task (glossary term "Named channel"): the channel that the owner named
   * for the task, for example "text me when it's done". Null when the owner named none. An old file
   * with `callbackYes: true` reads as `call`.
   */
  namedChannel: DirectChannel | null;
  /** A Kanban task of another board that waits on the answer to this question. */
  linked: { board: string; taskId: string } | null;
  createdAt: string;
  updatedAt: string;
};

/** A task as the task tools return it. */
export type OwnerTask = {
  taskId: string;
  board: string;
  project: string;
  projectName: string;
  title: string;
  kind: TaskKind;
  status: string;
  nextStep: NextStep;
  waitsOn: string;
  held: boolean;
  /** The named channel of the task, or null (glossary term "Named channel"). */
  namedChannel: DirectChannel | null;
  /** The open question to the owner, when the next step is the owner. */
  question: string | null;
  /** The result of a done task. */
  result: string | null;
  createdBy: string;
  origin: TaskOrigin | null;
  linked: { board: string; taskId: string } | null;
  createdAt: string | null;
  /** When a done task was completed. */
  completedAt?: string | null;
};

/** A project as the project tools return it. */
export type OwnerProject = {
  slug: string;
  name: string;
  board: string;
  archived: boolean;
  mergedInto: string | null;
  createdAt: string | null;
  /** Last change of `about.md` or `todo.md` of the project folder (mail ingress updates them). */
  updatedAt?: string | null;
};

/** Result of a call that changes a task or a project. */
export type ToolResult<T> = { ok: true; status: number; value: T } | { ok: false; status: number; error: string };

export function okResult<T>(value: T, status = 200): ToolResult<T> {
  return { ok: true, status, value };
}

export function errorResult<T>(error: string, status = 400): ToolResult<T> {
  return { ok: false, status, error };
}
