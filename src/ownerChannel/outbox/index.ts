/**
 * The owner outbox (capability owner-outbox), moved out of src/realtimeGoals/ by change
 * owner-projects. Each message that the box starts about a task (a result, a question, a nudge, a team message) goes through `enqueueOwnerMessage`: the
 * outbox routes it by design decision 6, sends it, writes it to the owner message record, and keeps
 * an item that no route delivers open for jChat.
 */
import { OwnerMessageRecord } from "../messageRecord.js";
import { ownerTasksService } from "../../ownerTasks/index.js";
import { onTaskChannelChanged } from "../../ownerTasks/service.js";
import type { OwnerChannel, TaskOrigin } from "../../ownerTasks/types.js";
import { resolveOwnerChannelOrder } from "../../telephoneSettings/resolve.js";
import { taskCallWindowOpen } from "./ownerOutboxSenders.js";
import { recordOwnerEmailBounce } from "./emailBounce.js";
import { goalOriginForTask, OwnerOutbox, outboxKindForMessage } from "./outbox.js";
import { flushOwnerSmsPending } from "./smsPlatform.js";
import { flushOwnerEmailPending, type OwnerEmailMirrorRef } from "./emailPlatform.js";
import { OwnerProjectsOutboxStore } from "./store.js";
import { TaskOutboxDispatcher, type TaskDeliveryState, type TaskOutboxDeps } from "./taskDispatcher.js";
import { createTaskOutboxSenders } from "./taskSenders.js";
import { isTaskQuestion, type OwnerMessageKind, type OwnerOutboxItem } from "./types.js";

export type { OwnerMessageKind } from "./types.js";
export { OwnerOutbox } from "./outbox.js";
export { TaskOutboxDispatcher } from "./taskDispatcher.js";
export { planTaskDelivery } from "./taskPolicy.js";

export type EnqueueOwnerMessageInput = {
  kind: OwnerMessageKind;
  title: string;
  text: string;
  taskId?: string;
  project?: string;
  origin?: TaskOrigin | null;
  preferChannel?: OwnerChannel;
  teamSlug?: string;
};

export type EnqueueOwnerMessageResult = { ok: boolean; itemId?: string; error?: string };

export type OwnerProjectsOutboxRuntime = {
  outbox: OwnerOutbox;
  dispatcher: TaskOutboxDispatcher;
};

/** How long the state of a task (deleted, named channel) is reused before the next Kanban read. */
const TASK_STATE_TTL_MS = 60_000;

let runtime: { projectRoot: string; value: OwnerProjectsOutboxRuntime } | null = null;
let wiring: Partial<TaskOutboxDeps> = {};
let timer: ReturnType<typeof setInterval> | undefined;
let smsTimer: ReturnType<typeof setInterval> | undefined;

const taskStateCache = new Map<string, { at: number; state: TaskDeliveryState }>();

/** Drop the cached state of a task, for example after the owner named a channel for it. */
export function forgetTaskDeliveryState(taskId: string): void {
  taskStateCache.delete(taskId);
}

// A new named channel takes effect on the next pass, not after the cache time.
onTaskChannelChanged((taskId) => forgetTaskDeliveryState(taskId));

function taskStateReader(projectRoot: string): (taskId: string) => Promise<TaskDeliveryState> {
  return async (taskId) => {
    const hit = taskStateCache.get(taskId);
    if (hit && Date.now() - hit.at < TASK_STATE_TTL_MS) return hit.state;
    const found = await ownerTasksService(projectRoot).getTask(taskId);
    const state: TaskDeliveryState = found.ok
      ? {
          deleted: found.value.status === "archived",
          namedChannel: found.value.namedChannel ?? null,
          waitsOnOwner: found.value.nextStep === "owner",
        }
      : { deleted: false, namedChannel: null };
    taskStateCache.set(taskId, { at: Date.now(), state });
    return state;
  };
}

function productionDeps(projectRoot: string): TaskOutboxDeps {
  const record = OwnerMessageRecord.forProject(projectRoot);
  return {
    senders: createTaskOutboxSenders(projectRoot, () => Boolean(wiring.handoffCallback)),
    record,
    taskState: taskStateReader(projectRoot),
    liveCall: async () => null,
    channelOrder: () => resolveOwnerChannelOrder(projectRoot),
    callWindowOpen: (item, now) => taskCallWindowOpen(projectRoot, item, now),
    ...wiring,
  };
}

/** The outbox of tasks of this box (one for the process). */
export function ownerProjectsOutbox(projectRoot = process.cwd()): OwnerProjectsOutboxRuntime {
  if (!runtime || runtime.projectRoot !== projectRoot) {
    const outbox = new OwnerOutbox(OwnerProjectsOutboxStore.forProject(projectRoot));
    const dispatcher = new TaskOutboxDispatcher(outbox, productionDeps(projectRoot));
    runtime = { projectRoot, value: { outbox, dispatcher } };
  }
  return runtime.value;
}

/**
 * Wire what only the server has: the live call of the owner and the callback of the realtime-goal
 * outbox. The next `ownerProjectsOutbox` call builds the runtime with it.
 */
export function configureOwnerProjectsOutbox(deps: Partial<TaskOutboxDeps>): void {
  wiring = { ...wiring, ...deps };
  runtime = null;
}

/** Use this runtime (tests). `null` goes back to the production runtime. */
export function setOwnerProjectsOutboxForTests(value: OwnerProjectsOutboxRuntime | null, projectRoot = process.cwd()): void {
  runtime = value ? { projectRoot, value } : null;
}

async function fileOwnerEmailThroughIngressLater(mirror: OwnerEmailMirrorRef, projectRoot: string): Promise<void> {
  const { fileOwnerEmailThroughIngress } = await import("../../ea/triageStub.js");
  await fileOwnerEmailThroughIngress(mirror, projectRoot);
}

/**
 * Start the delivery passes (every 10 seconds), and post the owner texts and emails that wait for
 * the listener of joshu_sms and joshu_email again (every 30 seconds).
 */
export function startOwnerProjectsOutbox(projectRoot = process.cwd(), intervalMs = 10_000): void {
  if (timer) return;
  const pass = () => ownerProjectsOutbox(projectRoot).dispatcher.kick();
  timer = setInterval(pass, intervalMs);
  timer.unref?.();
  smsTimer = setInterval(() => {
    void flushOwnerSmsPending(projectRoot).catch((error) => {
      console.warn(`[owner-sms] pending flush failed: ${(error as Error).message}`);
    });
    // Owner emails that wait for joshu_email; after an hour they go to mail ingress instead.
    void flushOwnerEmailPending(projectRoot, {
      fallback: (mirror) => fileOwnerEmailThroughIngressLater(mirror, projectRoot),
    }).catch((error) => {
      console.warn(`[owner-email] pending flush failed: ${(error as Error).message}`);
    });
  }, 30_000);
  smsTimer.unref?.();
  pass();
}

export function stopOwnerProjectsOutbox(): void {
  if (timer) clearInterval(timer);
  if (smsTimer) clearInterval(smsTimer);
  timer = undefined;
  smsTimer = undefined;
}

/**
 * Put one message about a task into the owner outbox. It routes by design decision 6, sends, and
 * records the message; an item that no route delivers stays open and shows in jChat. An item of a
 * task that the owner deleted is dropped.
 */
export async function enqueueOwnerMessage(
  projectRoot: string,
  input: EnqueueOwnerMessageInput,
): Promise<EnqueueOwnerMessageResult> {
  const text = String(input.text ?? "").trim();
  if (!text) return { ok: false, error: "text is required" };
  const taskId = String(input.taskId ?? "").trim();
  const { outbox, dispatcher } = ownerProjectsOutbox(projectRoot);
  if (taskId) {
    const state = await dispatcher.taskState(taskId).catch(() => ({ deleted: false, callbackYes: false }));
    if (state.deleted) return { ok: false, error: `task ${taskId} was deleted; the owner gets nothing more about it` };
  }
  try {
    const { item, created } = await outbox.addForTask({
      kind: input.kind,
      title: input.title,
      text,
      taskId,
      project: input.project,
      origin: input.origin ?? null,
      preferChannel: input.preferChannel,
      teamSlug: input.teamSlug,
    });
    if (created) {
      console.info(`[owner-outbox] queued ${input.kind} item=${item.id} task=${taskId || "-"} project=${input.project || "-"}`);
    }
    dispatcher.kick();
    return { ok: true, itemId: item.id };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

/**
 * The route that the outbox would use now for a message, without sending: the channel, or null
 * when no channel applies. The nudge compose uses it to write an SMS, an email, or a chat message.
 */
export async function previewOwnerRouteDetail(
  projectRoot: string,
  input: EnqueueOwnerMessageInput,
): Promise<{ channel: OwnerChannel | null; reason: string }> {
  const { dispatcher } = ownerProjectsOutbox(projectRoot);
  const now = new Date().toISOString();
  const item: OwnerOutboxItem = {
    id: "preview",
    ownerKey: "owner",
    kind: outboxKindForMessage(input.kind),
    title: input.title,
    text: input.text,
    contentKey: "preview",
    origin: goalOriginForTask(input.origin ?? null),
    createdAt: now,
    updatedAt: now,
    state: "ready",
    attempts: [],
    task: {
      kind: input.kind,
      taskId: String(input.taskId ?? "").trim(),
      project: String(input.project ?? "").trim(),
      origin: input.origin ?? null,
      ...(input.preferChannel ? { preferChannel: input.preferChannel } : {}),
    },
  };
  const plan = await dispatcher.preview(item);
  if (plan.type === "text") return { channel: plan.route, reason: plan.reason };
  if (plan.type === "jchat") return { channel: "jchat", reason: plan.reason };
  return { channel: "voice", reason: plan.reason };
}

/**
 * The route that the result or the question of a task will take once the owner is off the call
 * (change owner-direct-channels, design decision 7): the voice agent names it in its intake reply.
 */
export async function routeOfTaskAfterCall(
  projectRoot: string,
  task: { taskId: string; project: string; origin: TaskOrigin | null; title: string },
): Promise<{ route: "callback" | "sms" | "email" | "slack" | "telegram" | "jchat"; reason: string }> {
  const { dispatcher } = ownerProjectsOutbox(projectRoot);
  const now = new Date().toISOString();
  const item: OwnerOutboxItem = {
    id: "preview",
    ownerKey: "owner",
    kind: outboxKindForMessage("result"),
    title: task.title,
    text: "",
    contentKey: "preview",
    origin: goalOriginForTask(task.origin),
    createdAt: now,
    updatedAt: now,
    state: "ready",
    attempts: [],
    task: { kind: "result", taskId: task.taskId, project: task.project, origin: task.origin },
  };
  const plan = await dispatcher.preview(item, { afterCall: true });
  if (plan.type === "text") return { route: plan.route, reason: plan.reason };
  if (plan.type === "jchat") return { route: "jchat", reason: plan.reason };
  return { route: "callback", reason: plan.reason };
}

/**
 * The channel of `previewOwnerRouteDetail` alone. src/proactive/ownerOutbox.ts reads the result
 * of `previewOwnerRoute` as a channel, so this export returns the channel and not the object.
 */
export async function previewOwnerRoute(projectRoot: string, input: EnqueueOwnerMessageInput): Promise<OwnerChannel | null> {
  return (await previewOwnerRouteDetail(projectRoot, input)).channel;
}

/** The owner deleted a task: drop its open items. */
export async function cancelOwnerMessagesForTask(projectRoot: string, taskId: string): Promise<string[]> {
  if (!taskId.trim()) return [];
  return ownerProjectsOutbox(projectRoot).outbox.cancelForTask(taskId.trim());
}

export type JchatOutboxEvent = {
  id: string;
  text: string;
  title: string;
  kind: string;
  /** The chat where the owner asked for the task (a session id for a task from jChat), or "". */
  chat: string;
  /** A question or a nudge: it leaves the chat when its id is not in `openQuestions`. */
  question: boolean;
};

/**
 * What jChat shows now (change jchat-settled-questions): the open items as surface events, and the
 * ids of the questions and nudges that still wait on the owner, also the ones that jChat showed
 * before. The Kanban task decides: one that does not wait on the owner anymore is in neither list.
 * A task that the box cannot read keeps its question, so a failed read does not hide it.
 */
export async function jchatOutboxEvents(
  projectRoot = process.cwd(),
): Promise<{ events: JchatOutboxEvent[]; openQuestions: string[] }> {
  const { outbox, dispatcher } = ownerProjectsOutbox(projectRoot);
  const [visible, asked] = await Promise.all([outbox.jchatVisible(), outbox.jchatQuestions()]);
  const waits = await Promise.all(
    asked.map(async (item) => {
      const state = await dispatcher.taskState(item.task?.taskId ?? "").catch(() => undefined);
      return state?.waitsOnOwner !== false;
    }),
  );
  const openQuestions = asked.filter((_, i) => waits[i]).map((item) => item.id);
  const events = visible
    .filter((item) => !isTaskQuestion(item) || openQuestions.includes(item.id))
    .map((item) => ({
      id: item.id,
      text: item.text,
      title: item.title,
      kind: item.task?.kind ?? item.kind,
      chat: item.task?.origin?.chatId ?? "",
      question: openQuestions.includes(item.id),
    }));
  return { events, openQuestions };
}

/** jChat showed an item: it counts as heard and goes to the owner message record. */
export function markJchatOutboxItemSeen(projectRoot: string, itemId: string, sessionId = ""): Promise<boolean> {
  return ownerProjectsOutbox(projectRoot).dispatcher.markShownInJchat(itemId, sessionId);
}

/** Items about tasks that a live call should offer now (the owner is on the call). */
export async function offerTaskItemsOnCall(projectRoot: string, callSid: string): Promise<OwnerOutboxItem[]> {
  const { outbox } = ownerProjectsOutbox(projectRoot);
  return outbox.pendingForCall(callSid, { anyRoute: true });
}

export async function markTaskItemsOfferedOnCall(projectRoot: string, itemIds: string[], callSid: string): Promise<void> {
  if (itemIds.length === 0) return;
  await ownerProjectsOutbox(projectRoot).outbox.markOffered(itemIds, callSid);
}

export async function markTaskItemsHeardOnCall(
  projectRoot: string,
  itemIds: string[],
  evidence: "transcript_coverage" | "owner_reply" | "playback_complete",
  callSid?: string,
): Promise<string[]> {
  return ownerProjectsOutbox(projectRoot).dispatcher.markHeardOnCall(itemIds, evidence, callSid);
}

/** The call ended: offered items that the owner did not hear take the next route. */
export async function endTaskItemsCall(projectRoot: string, callSid: string): Promise<void> {
  const { outbox, dispatcher } = ownerProjectsOutbox(projectRoot);
  await outbox.endActiveCall(callSid);
  dispatcher.kick();
}

/**
 * A delivery status notice reached the companion mailbox (change owner-direct-channels, design
 * decision 6). When it is about an email of the owner outbox, the item opens again, the owner
 * message record marks the email not delivered, and the dispatcher takes the next channel.
 */
export async function handleOwnerEmailBounce(
  projectRoot: string,
  input: { body: string; receivedAt: number; ownerEmails: Iterable<string> },
): Promise<string | null> {
  const { outbox, dispatcher } = ownerProjectsOutbox(projectRoot);
  const itemId = await recordOwnerEmailBounce(outbox, input);
  if (!itemId) return null;
  await OwnerMessageRecord.forProject(projectRoot).markDelivered(itemId, false).catch(() => {});
  dispatcher.kick();
  return itemId;
}
