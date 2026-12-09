/**
 * Routes of the owner outbox while switch JOSHU_OWNER_PROJECTS is on (404 while it is off):
 *
 * - POST /api/owner-projects/outbox/platform-send: the `send` of platforms `joshu_sms`,
 *   `joshu_email`, and `joshu_inbox` of plugin joshu-owner-projects (localhost and Bearer $HERMES_API_KEY).
 * - GET /api/owner-projects/outbox/jchat and POST .../jchat/:itemId/seen: jChat shows the open items
 *   that no route delivered, and an item counts as heard when jChat showed it (desktop session).
 */
import { randomUUID } from "node:crypto";

import express, { type Request, type Response, type Router } from "express";

import { isDirectLocalhostRequest, isInternalServiceRequest, verifyArozosDesktopSession } from "../../httpLocalhost.js";
import { ownerTasksService } from "../../ownerTasks/index.js";
import { isOwnerProjectsEnabled } from "../../ownerTasks/switch.js";
import type { OwnerTask, TaskOrigin } from "../../ownerTasks/types.js";
import { normalizePhone, ownerSmsPhone, phonesMatch } from "../../twilioSmsSend.js";
import {
  enqueueOwnerMessage,
  jchatOutboxEvents,
  routeOfTaskAfterCall,
  markJchatOutboxItemSeen,
  ownerProjectsOutbox,
  type EnqueueOwnerMessageInput,
} from "./index.js";
import { ownerProjectsApiKey } from "./smsPlatform.js";
import { plainTextEmailHtml, readOwnerEmailThread, replySubject, type OwnerEmailThread } from "./emailPlatform.js";
import { recordOwnerMessage } from "./recordWriters.js";
import { sendOwnerEmail } from "../../ownerTextChannel.js";

function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : typeof value === "number" ? String(value) : "";
}


export type PlatformSendBody = {
  platform?: unknown;
  chat_id?: unknown;
  text?: unknown;
  metadata?: unknown;
  task_id?: unknown;
};

export type PlatformSendDeps = {
  getTask?: (taskId: string) => Promise<OwnerTask | null>;
  enqueue?: (input: EnqueueOwnerMessageInput) => Promise<{ ok: boolean; itemId?: string; error?: string }>;
  ownerMobile?: () => string;
  /** Send the direct reply of a chat turn by SMS now (outbox item with the receipt). */
  sendDirectSms?: (input: { to: string; text: string; taskId: string; project: string; messageId: string }) => Promise<{ ok: boolean; itemId?: string; error?: string }>;
  /** The latest email of the owner in an owner email chat (joshu_email). */
  emailThread?: (threadId: string) => Promise<OwnerEmailThread | null>;
  /** Send the reply of an email turn to the owner, in the thread. */
  sendOwnerEmailReply?: (input: { subject: string; html: string; replyToMessageId: string }) => Promise<{ messageId?: string }>;
};

/** The kind of a joshu_inbox message: a question while the task waits on the owner, else a result. */
export function inboxMessageKind(task: OwnerTask | null): EnqueueOwnerMessageInput["kind"] {
  if (!task) return "result";
  if (task.nextStep === "owner") return "question";
  if (task.status === "failed") return "failed";
  return "result";
}

/**
 * The text of a joshu_inbox message. A question goes to the owner as the worker wrote it (the block
 * reason of the Kanban task), because the owner approves by those words: the text of the owner
 * inbox turn is used only when the task has no block reason. A result keeps the text of the turn.
 */
export function inboxMessageText(kind: EnqueueOwnerMessageInput["kind"], task: OwnerTask | null, turnText: string): string {
  const question = kind === "question" ? (task?.question ?? "").trim() : "";
  return question || turnText;
}

async function sendDirectSmsNow(
  projectRoot: string,
  input: { to: string; text: string; taskId: string; project: string; messageId: string },
): Promise<{ ok: boolean; itemId?: string; error?: string }> {
  const { outbox, dispatcher } = ownerProjectsOutbox(projectRoot);
  const origin: TaskOrigin = { channel: "sms", chatId: input.to };
  const { item } = await outbox.addForTask({
    kind: "answer",
    title: "your text",
    text: input.text,
    taskId: input.taskId,
    project: input.project,
    origin,
    preferChannel: "sms",
    dedupeKey: input.messageId || randomUUID(),
    supersede: false,
  });
  const sent = await dispatcher.sendNow(item, "sms", { channel: "sms", sessionKey: `sms:${input.to}`, replyAddress: input.to });
  return sent.ok ? { ok: true, itemId: item.id } : { ok: false, itemId: item.id, error: sent.error ?? "SMS not sent" };
}

/**
 * The `send` of joshu_email (change owner-email-companion-turn, design decision 2): a reply to the
 * latest email of the owner in the thread of the chat, to the owner only. A chat with no email of the
 * owner is refused, so the platform sends only to the owner.
 */
async function sendEmailTurnReply(
  projectRoot: string,
  chatId: string,
  text: string,
  taskId: string,
  deps: PlatformSendDeps,
): Promise<{ status: number; json: { ok: boolean; itemId?: string; error?: string } }> {
  const thread = await (deps.emailThread ?? ((id: string) => readOwnerEmailThread(projectRoot, id)))(chatId);
  if (!thread) return { status: 403, json: { ok: false, error: "joshu_email replies only in a thread with an email of the owner" } };
  const send =
    deps.sendOwnerEmailReply ??
    ((input: { subject: string; html: string; replyToMessageId: string }) =>
      sendOwnerEmail(projectRoot, input.subject, input.html, { replyToMessageId: input.replyToMessageId }));
  try {
    const sent = await send({ subject: replySubject(thread.subject), html: plainTextEmailHtml(text), replyToMessageId: thread.latestMessageId });
    await recordOwnerMessage(projectRoot, {
      channel: "email",
      direction: "out",
      chat: thread.threadId,
      thread: thread.threadId,
      text,
      ...(taskId ? { taskId } : {}),
      delivered: true,
    });
    return { status: 200, json: { ok: true, itemId: sent.messageId ?? randomUUID() } };
  } catch (error) {
    return { status: 502, json: { ok: false, error: (error as Error).message || "email not sent" } };
  }
}

/** The `send` of joshu_sms, joshu_email, and joshu_inbox. */
export async function handlePlatformSend(
  projectRoot: string,
  body: PlatformSendBody,
  deps: PlatformSendDeps = {},
): Promise<{ status: number; json: { ok: boolean; itemId?: string; error?: string } }> {
  const platform = readString(body.platform);
  const text = readString(body.text);
  const metadata = body.metadata && typeof body.metadata === "object" ? (body.metadata as Record<string, unknown>) : {};
  const taskId = readString(body.task_id) || readString(metadata.task_id);
  if (!text) return { status: 400, json: { ok: false, error: "text is required" } };
  const getTask =
    deps.getTask ??
    (async (id: string) => {
      const found = await ownerTasksService(projectRoot).getTask(id);
      return found.ok ? found.value : null;
    });
  const task = taskId ? await getTask(taskId) : null;

  if (platform === "joshu_inbox") {
    const enqueue = deps.enqueue ?? ((input: EnqueueOwnerMessageInput) => enqueueOwnerMessage(projectRoot, input));
    const kind = inboxMessageKind(task);
    const result = await enqueue({
      kind,
      title: task?.title ?? "your request",
      text: inboxMessageText(kind, task, text),
      ...(taskId ? { taskId } : {}),
      ...(task?.project ? { project: task.project } : {}),
      origin: task?.origin ?? null,
    });
    // A deleted task is not an error of the platform: the owner gets nothing more about it.
    return { status: result.ok || /deleted/.test(result.error ?? "") ? 200 : 500, json: result };
  }

  if (platform === "joshu_sms") {
    const chatId = readString(body.chat_id);
    const owner = (deps.ownerMobile ?? (() => ownerSmsPhone(projectRoot)))();
    if (!owner || !chatId || !phonesMatch(chatId, owner)) {
      return { status: 403, json: { ok: false, error: "joshu_sms sends only to the owner mobile" } };
    }
    const send = deps.sendDirectSms ?? ((input) => sendDirectSmsNow(projectRoot, input));
    const result = await send({
      to: normalizePhone(chatId).startsWith("+") ? normalizePhone(chatId) : owner,
      text,
      taskId,
      project: task?.project ?? "",
      messageId: readString(metadata.message_id) || randomUUID(),
    });
    return { status: result.ok ? 200 : 502, json: result };
  }

  if (platform === "joshu_email") {
    return sendEmailTurnReply(projectRoot, readString(body.chat_id), text, taskId, deps);
  }

  return { status: 400, json: { ok: false, error: "platform must be joshu_sms, joshu_email, or joshu_inbox" } };
}

export function registerOwnerOutboxRoutes(
  router: Router,
  opts: { projectRoot: string; apiKey?: string; deps?: PlatformSendDeps },
): void {
  const { projectRoot } = opts;
  const apiKey = opts.apiKey?.trim() || ownerProjectsApiKey();

  router.post("/api/owner-projects/outbox/platform-send", express.json({ limit: "256kb" }), async (req: Request, res: Response) => {
    if (!isOwnerProjectsEnabled()) return res.status(404).json({ ok: false, error: "owner projects are off" });
    if (!isInternalServiceRequest(req, apiKey)) return res.status(403).json({ ok: false, error: "internal service authentication required" });
    try {
      const out = await handlePlatformSend(projectRoot, (req.body ?? {}) as PlatformSendBody, opts.deps);
      res.status(out.status).json(out.json);
    } catch (error) {
      res.status(500).json({ ok: false, error: (error as Error).message });
    }
  });

  // The route of the answer of a task after the call (change owner-direct-channels, design
  // decision 7). Localhost only: the voice service asks it for its intake reply.
  router.get("/api/owner-projects/tasks/:id/route", async (req: Request, res: Response) => {
    if (!isOwnerProjectsEnabled()) return res.status(404).json({ ok: false, error: "owner projects are off" });
    if (!isDirectLocalhostRequest(req)) return res.status(403).json({ ok: false, error: "localhost only" });
    try {
      const found = await ownerTasksService(projectRoot).getTask(String(req.params.id ?? ""));
      if (!found.ok) return res.status(found.status).json({ ok: false, error: found.error });
      const task = found.value;
      const route = await routeOfTaskAfterCall(projectRoot, { taskId: task.taskId, project: task.project, origin: task.origin, title: task.title });
      res.json({ ok: true, ...route });
    } catch (error) {
      res.status(500).json({ ok: false, error: (error as Error).message });
    }
  });

  router.get("/api/owner-projects/outbox/jchat", async (req: Request, res: Response) => {
    if (!isOwnerProjectsEnabled()) return res.status(404).json({ events: [] });
    if (!(await verifyArozosDesktopSession(req))) return res.status(403).json({ error: "desktop session only" });
    res.json({ events: await jchatOutboxEvents(projectRoot) });
  });

  router.post("/api/owner-projects/outbox/jchat/:itemId/seen", express.json({ limit: "4kb" }), async (req: Request, res: Response) => {
    if (!isOwnerProjectsEnabled()) return res.status(404).json({ ok: false });
    if (!(await verifyArozosDesktopSession(req))) return res.status(403).json({ error: "desktop session only" });
    const itemId = readString(req.params.itemId);
    const sessionKey = readString(req.body?.sessionKey);
    const sessionId = sessionKey.replace(/^joshu-hermes-chat:/, "");
    res.json({ ok: await markJchatOutboxItemSeen(projectRoot, itemId, sessionId) });
  });
}
