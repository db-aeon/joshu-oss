import { createHash, randomUUID } from "node:crypto";

import { cancelPendingHandoffsForKanbanTask } from "../browserHandoff/store.js";
import {
  callKanbanBridge,
  eaKanbanCreateDefaults,
  eaSchedulingKanbanAssignee,
  ensureRealtimeGoalsBoard,
  REALTIME_GOALS_KANBAN_BOARD,
} from "../hermesKanbanBridge.js";
import { resolveJoshuFilesPaths } from "../joshuFilesPaths.js";
import {
  isRepeatOfAnsweredQuestion,
  normalizeOwnerAnswer,
  ownerAnswerKanbanAppend,
  ownerUpdateKanbanAppend,
} from "./blockedAnswer.js";
import { autoRecoveryKanbanAppend, classifyBlockCause } from "./blockCause.js";
import { isContinuableGoal } from "./branchBinding.js";
import { blockedGoalExpired, blockedGoalExpiryMs } from "./doneElsewhere.js";
import {
  intakeRouterNote,
  ownerTextWithIntake,
  storeIntakeAttachments,
} from "./intakeExtras.js";
import { collectHandoffUrls, formatOwnerCompletion } from "./ownerDelivery.js";
import {
  isSetupMentionChannel,
  setupMentionInstruction,
  takeSetupMention,
} from "../onboarding/setupMention.js";
import { buildHermesBrokerContextMessage, type GoalDeliveryNote } from "./brokerContext.js";
import { isDeferCapableChannel, isQueueCapableChannel, usesSessionThread } from "./channelPolicy.js";
import { OwnerOutbox } from "../ownerChannel/outbox/outbox.js";
import { OwnerOutboxDispatcher, type OwnerOutboxSenders } from "../ownerChannel/outbox/outboxDispatcher.js";
import { ownerOnCall, phoneTextRoute, routeForChannel, type DeliveryCapabilities } from "../ownerChannel/outbox/outboxPolicy.js";
import {
  isExplicitCancelPhrase,
  routeRealtimeGoalMessage,
  voiceQueueConfidenceThreshold,
  type RouteRealtimeGoalMessageInput,
  type RouteRealtimeGoalMessageOptions,
  type RealtimeGoalRouteDecision,
} from "./router.js";
import { SessionThreadStore } from "./sessionThread.js";
import { RealtimeGoalStore } from "./store.js";
import {
  isRealtimeGoalActive,
  realtimeGoalSessionKey,
  type OwnerOutboxItem,
  type OwnerRoute,
  type RealtimeGoalOrigin,
  type RealtimeGoalInboxRecord,
  type RealtimeGoalRecord,
  type RealtimeGoalRouteInput,
  type RealtimeGoalRouteResult,
  type RealtimeGoalSurfaceEvent,
  type RealtimeGoalVoiceCallbackOutcome,
} from "./types.js";
import { answeredByOutcome, isTerminalCallStatus } from "./voiceDeliveryPolicy.js";

const DEFAULT_RELEASE_DELAY_MS = 60_000;
const DEFAULT_POLL_MS = 5_000;
/** How far back finished goals stay in Hermes' context for follow-up questions. */
const RECENT_RESULT_CONTEXT_MS = 6 * 60 * 60_000;
/**
 * Automatic worker restarts (system stall, or re-asking an answered question)
 * before the owner is told the truth. Reset whenever the owner answers.
 */
const MAX_AUTO_RECOVERIES = 2;

export type RealtimeGoalBrokerOptions = {
  /** Owner outbox senders (SMS, Slack, Telegram, surfaces, callbacks). */
  outboxSenders?: (broker: RealtimeGoalBroker) => OwnerOutboxSenders;
  /** Kanban bridge override (tests). */
  kanbanBridge?: typeof callKanbanBridge;
};

/** "Don't call me today" style owner-wide overrides expire after a day. */
const DEFAULT_ROUTE_TTL_MS = 24 * 60 * 60_000;

/** Result of routing an owner utterance heard during a goal callback. */
export type RealtimeGoalCallbackReplyResult = {
  /** False → not about this goal; the voice session handles it as a normal turn. */
  handled: boolean;
  reply?: string;
  /** True when the goal is still waiting on the owner's answer. */
  awaitingReply?: boolean;
};

function isoNow(): string {
  return new Date().toISOString();
}

function releaseDelayMs(): number {
  const raw = Number.parseInt(process.env.JOSHU_REALTIME_GOALS_RELEASE_SECONDS ?? "", 10);
  const seconds = Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_RELEASE_DELAY_MS / 1000;
  return seconds * 1000;
}

/**
 * Commit window for work the owner explicitly started (voice `start_task`,
 * agent defer). The 60 s window exists so a classifier guess can be taken back;
 * an explicit request only needs a moment for "never mind".
 */
function explicitReleaseDelayMs(): number {
  const raw = Number.parseInt(process.env.JOSHU_REALTIME_GOALS_EXPLICIT_RELEASE_SECONDS ?? "", 10);
  if (Number.isFinite(raw) && raw >= 0) return raw * 1000;
  return Math.min(releaseDelayMs(), 10_000);
}

function shortTitle(text: string): string {
  const firstLine = text.trim().split(/\r?\n/, 1)[0] ?? "Owner request";
  return firstLine.replace(/\s+/g, " ").slice(0, 100) || "Owner request";
}

function sourceMessageId(origin: RealtimeGoalOrigin): string {
  return origin.messageId?.trim() || randomUUID();
}

function idempotencyKey(origin: RealtimeGoalOrigin, sourceId: string): string {
  const digest = createHash("sha256")
    .update(`${realtimeGoalSessionKey(origin)}\n${sourceId}`)
    .digest("hex")
    .slice(0, 32);
  return `realtime-goal:v1:${digest}`;
}

/**
 * Intake reply for queued work. Phone callers get results by callback, so
 * "I'll reply here" would be wrong there; no trailing "Anything else?" on voice
 * either — the realtime model already asks, and a stacked prompt starts a loop.
 */
/**
 * Intake reply of a queued request. On a phone call it names the delivery route
 * the owner outbox will use: a callback, a text, an email, or the next call.
 * Without delivery capabilities (tests, old configuration) it promises a callback.
 */
export function queuedReply(channel?: RealtimeGoalOrigin["channel"], capabilities?: DeliveryCapabilities): string {
  if (channel === "pstn_voice") {
    const working = "That'll take a few minutes, so I'm working on it in the background.";
    if (!capabilities || capabilities.voice) return `${working} I'll call you back when it's done.`;
    const text = phoneTextRoute(capabilities);
    if (text === "sms") return `${working} I'll text you when it's done.`;
    if (text === "email") return `${working} I'll email you when it's done.`;
    return `${working} I'll tell you the result on your next call.`;
  }
  return "This will take a little longer, so I queued it. I'll reply here when it's done. Anything else?";
}

function statusReply(goal: RealtimeGoalRecord): string {
  if (goal.status === "clarifying") return `I'm waiting on one detail for “${goal.title}.”`;
  if (goal.status === "queued" || goal.status === "releasing") {
    return `“${goal.title}” is queued and will start shortly.`;
  }
  if (goal.status === "blocked") {
    return goal.lastBlockReason
      ? `“${goal.title}” is waiting on: ${goal.lastBlockReason}`
      : `“${goal.title}” is waiting for input.`;
  }
  if (goal.status === "ready" || goal.status === "running") {
    return `I'm still working on “${goal.title}.” I'll get back to you when it's done.`;
  }
  // Terminal goals reach here when their result was parked and the owner asks for it.
  if (goal.status === "done") {
    return goal.resultSummary ? goal.resultSummary : `“${goal.title}” is done.`;
  }
  if (goal.status === "failed") {
    return goal.resultSummary ?? `I couldn't finish “${goal.title}.”`;
  }
  if (goal.status === "cancelled") return `“${goal.title}” was cancelled.`;
  return `“${goal.title}” is ${goal.status}.`;
}

/** Owner message once automatic recovery is exhausted. Their reply restarts the worker. */
function stalledOwnerMessage(goal: RealtimeGoalRecord): string {
  return (
    `I couldn't finish “${goal.title}” — the background worker kept stopping before it had a result. ` +
    `Say “try again” and I'll restart it, or “cancel” to drop it.`
  );
}

function markSourceHandled(
  goal: RealtimeGoalRecord,
  sourceId: string,
  reply: string,
  outcome: "clarify" | "queued" | "updated" | "cancelled" | "status" | "ack" | "delivery",
): void {
  goal.handledSourceIds ??= [goal.sourceMessageId];
  if (!goal.handledSourceIds.includes(sourceId)) {
    goal.handledSourceIds.push(sourceId);
    goal.sourceReceipts ??= [];
    goal.sourceReceipts.push({ sourceId, reply, outcome, at: isoNow() });
  }
  goal.intakeReply = reply;
  goal.ownerInteractedAt = isoNow();
}

function taskBody(goal: RealtimeGoalRecord): string {
  const ownerMessages = goal.messages
    .filter((message) => message.role === "owner")
    .map((message, index) => `${index === 0 ? "Original request" : `Update ${index}`} (${message.at}):\n${message.text}`)
    .join("\n\n");
  return [
    "# Realtime owner goal",
    "",
    `Goal ID: ${goal.id}`,
    `Origin channel: ${goal.origin.channel}`,
    "",
    "## Completion contract",
    "",
    `Objective: ${goal.objective}`,
    "",
    "Complete the owner's request safely. Use reasonable defaults for low-risk details.",
    "Before consequential external writes, follow the normal action guard.",
    "Re-read this task and recent comments before consequential actions and before completion.",
    "An \"Owner answer\" section answers your last kanban_block question: continue from there with that answer.",
    "Never ask the owner for anything already written on this card.",
    "If required owner input is missing, call kanban_block with one concise, specific question.",
    "Every run must end with kanban_complete or kanban_block — exiting without either is a failure.",
    "When checkout is staged with a browser handoff link, call kanban_complete with the link — do not kanban_block with an old menu.",
    "kanban_complete summary is sent to the owner as-is. Write it as a short text to them: itinerary, price, what they still enter, and the full handoff URL on its own line.",
    "Do not write \"the owner\", \"handed to the owner\", \"this run\", or \"at the handoff link\" without the URL.",
    "",
    "## Intake",
    "",
    ownerMessages,
  ].join("\n");
}

export class RealtimeGoalBroker {
  readonly store: RealtimeGoalStore;
  readonly threads: SessionThreadStore;
  /** Owner-level delivery: every result, question, and answer reaches the owner through it. */
  readonly ownerOutbox: OwnerOutbox;
  private dispatcher: OwnerOutboxDispatcher | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private tickRunning = false;
  private boardReady = false;
  /** Marks the texts this run reserves, so a slow reply is not taken for a lost one. */
  private readonly runId = randomUUID();

  constructor(
    readonly projectRoot: string,
    private readonly routeMessage: (
      input: RouteRealtimeGoalMessageInput,
      options?: RouteRealtimeGoalMessageOptions,
    ) => Promise<RealtimeGoalRouteDecision> = routeRealtimeGoalMessage,
    private readonly options: RealtimeGoalBrokerOptions = {},
  ) {
    this.store = new RealtimeGoalStore(projectRoot);
    this.threads = new SessionThreadStore(projectRoot);
    this.ownerOutbox = new OwnerOutbox(this.store);
  }

  private callKanban(payload: Parameters<typeof callKanbanBridge>[0]): ReturnType<typeof callKanbanBridge> {
    return (this.options.kanbanBridge ?? callKanbanBridge)(payload);
  }

  private outboxDispatcher(): OwnerOutboxDispatcher | undefined {
    if (!this.options.outboxSenders) return undefined;
    this.dispatcher ??= new OwnerOutboxDispatcher(this.ownerOutbox, this.options.outboxSenders(this));
    return this.dispatcher;
  }

  /** Run a delivery pass soon (owner activity, new result, call ended). */
  kickOutbox(): void {
    this.outboxDispatcher()?.kick();
  }

  /** Deliver pending owner results now (tests / tick). */
  async dispatchOutbox(): Promise<void> {
    const dispatcher = this.outboxDispatcher();
    if (!dispatcher) return;
    await this.ownerOutbox.ensureMigrated();
    await dispatcher.dispatch();
  }

  private threadKey(origin: RealtimeGoalOrigin): string {
    return origin.sessionKey.trim();
  }

  async recordOwnerTurn(origin: RealtimeGoalOrigin, text: string): Promise<void> {
    // Any owner message means they are reachable now: stop backing off and
    // let pending results find them (on this channel, if it is a text one).
    await this.ownerOutbox.noteOwnerActivity(origin).catch((error) => {
      console.warn(`[owner-outbox] presence update failed: ${(error as Error).message}`);
    });
    this.kickOutbox();
    if (!usesSessionThread(origin.channel)) return;
    await this.threads.recordOwnerTurn(
      this.threadKey(origin),
      text,
      origin.messageId,
    );
  }

  async recordBoxTurn(
    origin: RealtimeGoalOrigin,
    text: string,
    source: "broker" | "delivery" | "hermes",
    goalId?: string,
  ): Promise<void> {
    if (!usesSessionThread(origin.channel)) return;
    await this.threads.recordBoxTurn(this.threadKey(origin), text, source, goalId);
  }

  /** Compact broker snapshot for Hermes pass turns on queue-capable channels. */
  /**
   * Owner-scoped context for a Hermes turn. `setupMention`: the turn answers the owner, so the
   * context can carry the setup mention of this channel (at most once a day; change owner-setup-board).
   */
  async buildHermesContextSnapshot(
    origin: RealtimeGoalOrigin,
    opts: { setupMention?: boolean } = {},
  ): Promise<string | undefined> {
    if (!isQueueCapableChannel(origin.channel)) return undefined;
    const snapshot = await this.buildOwnerContextSnapshot(origin);
    if (!opts.setupMention || !isSetupMentionChannel(origin.channel)) return snapshot;
    const mention = await takeSetupMention(this.projectRoot, origin.channel).catch((error) => {
      console.warn(`[onboarding] setup mention failed: ${(error as Error).message}`);
      return null;
    });
    if (!mention) return snapshot;
    return [snapshot, setupMentionInstruction(mention)].filter(Boolean).join("\n\n");
  }

  start(): void {
    if (this.timer) return;
    const raw = Number.parseInt(process.env.JOSHU_REALTIME_GOALS_POLL_MS ?? "", 10);
    const interval = Number.isFinite(raw) && raw >= 1_000 ? raw : DEFAULT_POLL_MS;
    this.timer = setInterval(() => void this.tick(), interval);
    this.timer.unref?.();
    void this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async route(input: RealtimeGoalRouteInput): Promise<RealtimeGoalRouteResult> {
    const text = input.text.trim();
    if (!text) return { action: "pass" };

    if (!isQueueCapableChannel(input.origin.channel)) {
      await this.recordOwnerTurn(input.origin, text);
      return { action: "pass" };
    }

    const session = realtimeGoalSessionKey(input.origin);
    const src = sourceMessageId(input.origin);
    await this.recordOwnerTurn(input.origin, text);
    const threadTurns = await this.threads.getTurns(this.threadKey(input.origin));

    const duplicate = await this.store.findBySource(session, src);
    if (duplicate) {
      const receipt = duplicate.sourceReceipts?.find((item) => item.sourceId === src);
      const replyText = receipt?.reply ?? duplicate.intakeReply;
      await this.recordBoxTurn(input.origin, replyText, "broker", duplicate.id);
      return {
        action: "reply",
        text: replyText,
        goalId: duplicate.id,
        outcome:
          receipt?.outcome ??
          (duplicate.status === "clarifying"
            ? "clarify"
            : duplicate.status === "cancelled"
              ? "cancelled"
              : "queued"),
      };
    }

    const active = await this.store.listActiveForOwner();
    if (active.length > 1 && isExplicitCancelPhrase(text)) {
      const choices = active
        .slice(0, 4)
        .map((goal, index) => `${index + 1}) ${goal.title}`)
        .join("; ");
      const replyText = `Which queued job should I cancel? ${choices}. Say “cancel” and the title.`;
      await this.recordBoxTurn(input.origin, replyText, "broker");
      return {
        action: "reply",
        text: replyText,
        outcome: "status",
      };
    }

    const threadKey = this.threadKey(input.origin);
    const activeBranch = await this.resolveActiveGoal(session, threadKey);
    const queueCapable = isQueueCapableChannel(input.origin.channel);
    // Finished results the owner has not heard yet. Visible to the router so
    // "any updates?" can pick them up; only status acts on them.
    const unheardResults = await this.listUnheardResultGoals();
    const routable = [...active, ...unheardResults];
    // Phone think has a time budget: slow answers go to the background on their own.
    const queueThreshold = input.origin.channel === "pstn_voice" ? voiceQueueConfidenceThreshold() : undefined;
    const messageNote = intakeRouterNote(input);

    const admission = activeBranch
      ? await this.routeMessage({
          text,
          activeGoals: routable,
          threadTurns,
          queueCapable,
          activeBranch,
          deliveryCommands: true,
          ...(queueThreshold !== undefined ? { queueThreshold } : {}),
          ...(messageNote ? { messageNote } : {}),
        })
      : await this.routeMessage({
          text,
          activeGoals: routable,
          threadTurns,
          queueCapable,
          deliveryCommands: true,
          ...(queueThreshold !== undefined ? { queueThreshold } : {}),
          ...(messageNote ? { messageNote } : {}),
        });
    console.info(
      `[realtime-goals] decision=${admission.decision} confidence=${admission.confidence.toFixed(2)} channel=${input.origin.channel} bound=${Boolean(activeBranch)} reason=${admission.reason}`,
    );

    // A realtime goal stores the owner text with the files and chat context of
    // the message (issue #171). Only the decisions that store the text copy the files.
    let storedText: string | undefined;
    const ownerText = async (): Promise<string> => {
      storedText ??= await this.ownerTextWithIntake(input, src, text);
      return storedText;
    };

    if (activeBranch && admission.decision === "update") {
      const continuation = await this.handleBranchContinuation(
        activeBranch,
        await ownerText(),
        src,
        input.origin,
      );
      if (continuation) {
        await this.setActiveGoalPointer(input.origin, activeBranch.id);
        return continuation;
      }
    }

    if (activeBranch && admission.decision === "queue") {
      await this.clearActiveGoalPointer(input.origin);
    }

    if (admission.decision === "pass") return { action: "pass" };

    if (admission.decision === "delivery") {
      return this.applyDeliveryCommand(input.origin, admission, activeBranch, routable, text, src);
    }

    if (admission.decision === "ack" && admission.reply) {
      const anchor = admission.goalId
        ? active.find((goal) => goal.id === admission.goalId)
        : active[0];
      if (anchor) {
        await this.store.update(anchor.id, (goal) =>
          markSourceHandled(goal, src, admission.reply!, "ack"),
        );
      }
      await this.recordBoxTurn(input.origin, admission.reply, "broker", anchor?.id);
      return {
        action: "reply",
        text: admission.reply,
        goalId: anchor?.id,
        outcome: "ack",
      };
    }

    if (
      admission.decision === "cancel" &&
      admission.goalId &&
      active.some((goal) => goal.id === admission.goalId)
    ) {
      const cancelled = await this.cancel(admission.goalId, text);
      if (!cancelled) return { action: "pass" };
      const reply =
        cancelled.status === "cancelled"
          ? `Cancelled “${cancelled.title}.”`
          : `I'm still stopping “${cancelled.title}.” I won't deliver a completion while cancellation is pending.`;
      await this.store.update(cancelled.id, (goal) =>
        markSourceHandled(goal, src, reply, "cancelled"),
      );
      await this.recordBoxTurn(input.origin, reply, "broker", cancelled.id);
      return {
        action: "reply",
        text: reply,
        goalId: cancelled.id,
        outcome: "cancelled",
      };
    }

    const target = admission.goalId
      ? active.find((goal) => goal.id === admission.goalId)
      : undefined;
    const statusTarget =
      target ?? unheardResults.find((goal) => goal.id === admission.goalId);

    if (admission.decision === "status" && statusTarget) {
      const reply = statusReply(statusTarget);
      await this.store.update(statusTarget.id, (goal) =>
        markSourceHandled(goal, src, reply, "status"),
      );
      if (statusTarget.status === "done" || statusTarget.status === "failed") {
        await this.ownerOutbox.markHeardForGoal(
          statusTarget.id,
          routeForChannel(input.origin.channel),
          "status_request",
          ["completed", "failed"],
        );
      }
      await this.recordBoxTurn(input.origin, reply, "broker", statusTarget.id);
      return {
        action: "reply",
        text: reply,
        goalId: statusTarget.id,
        outcome: "status",
      };
    }

    if (admission.decision === "update" && target) {
      const stored = await ownerText();
      const updated =
        target.status === "blocked"
          ? (await this.answerBlockedGoal(target.id, stored, src)) ?? target
          : await this.appendOwnerUpdate(target, stored, src);
      await this.recordBoxTurn(input.origin, updated.intakeReply, "broker", updated.id);
      return {
        action: "reply",
        text: updated.intakeReply,
        goalId: updated.id,
        outcome: "updated",
      };
    }

    if (admission.decision === "queue" && target?.status === "clarifying") {
      const stored = await ownerText();
      const queued = await this.store.update(target.id, (goal) => {
        if (goal.handledSourceIds?.includes(src)) return;
        goal.status = "queued";
        goal.objective = `${goal.objective}\n\nClarification: ${stored}`;
        goal.releaseAt = new Date(Date.now() + releaseDelayMs()).toISOString();
        goal.clarificationQuestion = undefined;
        goal.messages.push({ at: isoNow(), role: "owner", text: stored });
        markSourceHandled(goal, src, this.intakeReplyFor(goal.origin.channel), "queued");
      });
      if (queued) {
        await this.recordBoxTurn(input.origin, queued.intakeReply, "broker", queued.id);
        return {
          action: "reply",
          text: queued.intakeReply,
          goalId: queued.id,
          outcome: "queued",
        };
      }
    }

    if (admission.decision === "clarify" && admission.question) {
      const reply = admission.question;
      const stored = await ownerText();
      if (target?.status === "clarifying") {
        const updated = await this.store.update(target.id, (goal) => {
          if (goal.handledSourceIds?.includes(src)) return;
          goal.objective = `${goal.objective}\n\nClarification answer: ${stored}`;
          goal.messages.push({ at: isoNow(), role: "owner", text: stored });
          goal.messages.push({ at: isoNow(), role: "broker", text: reply });
          goal.clarificationQuestion = reply;
          markSourceHandled(goal, src, reply, "clarify");
        });
        if (updated) {
          await this.recordBoxTurn(input.origin, reply, "broker", updated.id);
          return {
            action: "reply",
            text: reply,
            goalId: updated.id,
            outcome: "clarify",
          };
        }
      }
      const goal = await this.createGoal({
        origin: { ...input.origin, messageId: src },
        text: stored,
        title: admission.title,
        status: "clarifying",
        intakeReply: reply,
        clarificationQuestion: reply,
      });
      await this.recordBoxTurn(input.origin, reply, "broker", goal.id);
      return { action: "reply", text: reply, goalId: goal.id, outcome: "clarify" };
    }

    if (admission.decision === "queue") {
      const goal = await this.createGoal({
        origin: { ...input.origin, messageId: src },
        text: await ownerText(),
        title: admission.title,
        status: "queued",
        intakeReply: this.intakeReplyFor(input.origin.channel),
      });
      await this.recordBoxTurn(input.origin, goal.intakeReply, "broker", goal.id);
      return {
        action: "reply",
        text: goal.intakeReply,
        goalId: goal.id,
        outcome: "queued",
      };
    }

    return { action: "pass" };
  }

  /** The owner text with the files (copied under the state directory) and chat context of the message. */
  private async ownerTextWithIntake(
    input: RealtimeGoalRouteInput,
    sourceId: string,
    text: string,
  ): Promise<string> {
    if (!input.attachments?.length && !input.context) return text;
    const files = await storeIntakeAttachments(
      this.store.directory,
      `${realtimeGoalSessionKey(input.origin)}\n${sourceId}`,
      input.attachments ?? [],
    );
    return ownerTextWithIntake(text, files, input.context);
  }

  async reserveInbound(input: RealtimeGoalRouteInput): Promise<string> {
    const messageId = input.origin.messageId?.trim();
    if (!messageId) throw new Error("durable inbound reservation requires messageId");
    const id = `${input.origin.channel}:${messageId}`;
    const record: RealtimeGoalInboxRecord = {
      id,
      origin: input.origin,
      text: input.text.slice(0, 4_000),
      receivedAt: isoNow(),
      runId: this.runId,
    };
    await this.store.reserveInbound(record);
    return id;
  }

  async completeInbound(id: string): Promise<void> {
    await this.store.completeInbound(id);
  }

  /**
   * Agent-callable fallback when a normal Hermes turn discovers the work is long.
   * The SMS gateway also defers an SMS turn that it stopped, with its own `intakeReply`.
   */
  async defer(
    input: RealtimeGoalRouteInput,
    title?: string,
    opts: { intakeReply?: string } = {},
  ): Promise<RealtimeGoalRecord> {
    if (!isDeferCapableChannel(input.origin.channel)) {
      throw new Error(`realtime_goal_defer is unavailable on channel ${input.origin.channel}`);
    }
    const src = sourceMessageId(input.origin);
    const session = realtimeGoalSessionKey(input.origin);
    const duplicate = await this.store.findBySource(session, src);
    if (duplicate) return duplicate;
    await this.recordOwnerTurn(input.origin, input.text);
    const goal = await this.createGoal({
      origin: { ...input.origin, messageId: src },
      text: input.text,
      title,
      status: "queued",
      intakeReply: opts.intakeReply ?? this.intakeReplyFor(input.origin.channel),
      explicit: true,
    });
    await this.recordBoxTurn(input.origin, goal.intakeReply, "broker", goal.id);
    return goal;
  }

  async cancel(goalId: string, reason = "Owner cancelled"): Promise<RealtimeGoalRecord | undefined> {
    await this.ownerOutbox.cancelForGoal(goalId);
    const goal = await this.store.update(goalId, (item) => {
      item.status = item.kanbanTaskId ? "cancelling" : "cancelled";
      if (!item.kanbanTaskId) item.cancelledAt = isoNow();
      item.cancelReason = reason.slice(0, 500);
      item.delivery.state = "suppressed";
      item.intakeReply = item.kanbanTaskId
        ? `I'm stopping “${item.title}.”`
        : `Cancelled “${item.title}.”`;
    });
    if (!goal?.kanbanTaskId) {
      if (goal?.status === "cancelled") {
        await this.clearActiveGoalPointer(goal.origin);
      }
      return goal;
    }
    const cancelled = await this.retryCancellation(goal.id);
    if (cancelled?.status === "cancelled") {
      await this.clearActiveGoalPointer(cancelled.origin);
    }
    return cancelled;
  }

  /**
   * Another task did the work of this realtime goal, for example mail ingress
   * filed the same request from an email of the owner (issue #172). Stop and
   * archive its Kanban task, drop its open question, mark it done, and tell the
   * owner one short line on the channel of the realtime goal.
   */
  async closeDoneElsewhere(
    goalId: string,
    input: { taskId: string; note: string },
  ): Promise<{ ok: true; goal: RealtimeGoalRecord } | { ok: false; error: string }> {
    const taskId = input.taskId.trim();
    const note = input.note.replace(/\s+/g, " ").trim().slice(0, 500);
    if (!taskId || !note) return { ok: false, error: "taskId and note are required" };
    const goal = await this.store.get(goalId);
    if (!goal) return { ok: false, error: "goal not found" };
    if (!isRealtimeGoalActive(goal) || goal.status === "cancelling") {
      return { ok: false, error: `goal is ${goal.status}; nothing to close` };
    }
    // Mark first, so a lifecycle tick that sees the archived task does not report a failure.
    await this.store.update(goal.id, (item) => {
      item.doneElsewhere = { taskId, at: isoNow() };
    });
    if (goal.kanbanTaskId) {
      const result = await this.callKanban({
        action: "cancel",
        board: REALTIME_GOALS_KANBAN_BOARD,
        task_id: goal.kanbanTaskId,
        reason: `Done elsewhere by task ${taskId}`,
      }).catch((error) => ({ success: false, error: (error as Error).message }));
      if (!result.success) {
        await this.store.update(goal.id, (item) => {
          item.doneElsewhere = undefined;
        });
        return { ok: false, error: `could not stop task ${goal.kanbanTaskId}: ${result.error}` };
      }
    }
    await this.ownerOutbox.cancelForGoal(goal.id);
    const updated = await this.store.update(goal.id, (item) => {
      item.status = "done";
      if (item.kanbanTaskId) item.lastKanbanStatus = "archived";
      item.resultSummary = note;
      item.pendingOwnerUpdates = undefined;
      item.clarificationQuestion = undefined;
    });
    if (!updated) return { ok: false, error: "goal not found" };
    await this.publishOwnerItem(goal.id, "completed", note);
    await this.clearActiveGoalPointer(goal.origin);
    console.info(`[realtime-goals] done elsewhere goal=${goal.id} by=${taskId}`);
    return { ok: true, goal: updated };
  }

  /** The blocked question had no owner answer for the expiry time: cancel without a message. */
  private async expireBlockedGoal(goal: RealtimeGoalRecord): Promise<void> {
    const hours = Math.round(blockedGoalExpiryMs() / 3_600_000);
    console.info(`[realtime-goals] expired blocked goal=${goal.id} task=${goal.kanbanTaskId ?? "-"} after ${hours}h without an owner answer`);
    await this.store.update(goal.id, (item) => {
      item.expiredAt = isoNow();
    });
    await this.cancel(goal.id, `Expired: no owner answer to the blocked question in ${hours} hours`);
  }

  private async retryCancellation(goalId: string): Promise<RealtimeGoalRecord | undefined> {
    const goal = await this.store.get(goalId);
    if (!goal) return undefined;
    if (!goal.kanbanTaskId) {
      return this.store.update(goalId, (item) => {
        item.status = "cancelled";
        item.cancelledAt ??= isoNow();
      });
    }
    const result = await this.callKanban({
      action: "cancel",
      board: REALTIME_GOALS_KANBAN_BOARD,
      task_id: goal.kanbanTaskId,
      reason: goal.cancelReason || "Owner cancelled",
    }).catch((error) => ({ success: false, error: (error as Error).message }));
    if (!result.success) {
      console.warn(
        `[realtime-goals] cancel task=${goal.kanbanTaskId} pending retry: ${result.error}`,
      );
      return this.store.update(goalId, (item) => {
        item.status = "cancelling";
      });
    }
    const handoffs = cancelPendingHandoffsForKanbanTask(this.projectRoot, goal.kanbanTaskId);
    if (handoffs.length > 0) {
      console.info(
        `[realtime-goals] cancelled ${handoffs.length} pending handoff(s) for task=${goal.kanbanTaskId}`,
      );
    }
    return this.store.update(goalId, (item) => {
      item.status = "cancelled";
      item.cancelledAt = isoNow();
      item.delivery.state = "suppressed";
      item.intakeReply = `Cancelled “${item.title}.”`;
    });
  }

  async answerBlockedGoal(
    goalId: string,
    text: string,
    sourceId: string,
  ): Promise<RealtimeGoalRecord | undefined> {
    const goal = await this.store.get(goalId);
    if (!goal) return undefined;
    const receipt = goal.sourceReceipts?.find((item) => item.sourceId === sourceId);
    if (receipt) return { ...goal, intakeReply: receipt.reply };
    if (goal.status !== "blocked") return undefined;
    return this.appendOwnerUpdate(goal, text, sourceId);
  }

  /**
   * Route an utterance heard right after a callback asked a blocked question.
   *
   * The owner may answer, but may also ask for status ("did you find them?"),
   * cancel, or start something unrelated. Only a real answer is written to the
   * card; everything else is handled like any other bound-branch turn.
   */
  async answerFromCallback(
    goalId: string,
    text: string,
    sourceId: string,
  ): Promise<RealtimeGoalCallbackReplyResult> {
    const goal = await this.store.get(goalId);
    if (!goal) return { handled: false };
    const receipt = goal.sourceReceipts?.find((item) => item.sourceId === sourceId);
    if (receipt) return { handled: true, reply: receipt.reply };
    if (goal.status !== "blocked") return { handled: false };

    const origin: RealtimeGoalOrigin = { ...goal.origin, messageId: sourceId };
    const decision = await this.routeMessage({
      text,
      activeGoals: [goal],
      threadTurns: await this.threads.getTurns(this.threadKey(origin)),
      queueCapable: true,
      activeBranch: goal,
    });
    console.info(
      `[realtime-goals] callback reply goal=${goal.id} decision=${decision.decision} reason=${decision.reason}`,
    );
    // The owner was just asked this question: when the router is unavailable,
    // treating the reply as the answer is the safe default.
    const routerDown = decision.reason.startsWith("router_");

    let result: RealtimeGoalCallbackReplyResult;
    if (decision.decision === "status") {
      result = { handled: true, reply: statusReply(goal), awaitingReply: true };
    } else if (decision.decision === "cancel") {
      const cancelled = await this.cancel(goal.id, text);
      result = { handled: true, reply: cancelled?.intakeReply ?? `Cancelled “${goal.title}.”` };
    } else if (decision.decision === "ack" && decision.reply) {
      result = { handled: true, reply: decision.reply };
    } else if (decision.decision === "update" || routerDown) {
      const answered = await this.answerBlockedGoal(goal.id, text, sourceId);
      result = answered
        ? { handled: true, reply: answered.intakeReply }
        : { handled: false };
    } else {
      // pass / queue: not about this goal — the voice session runs a normal turn
      // (which records the owner turn itself).
      return { handled: false };
    }
    if (!result.handled) return result;
    await this.recordOwnerTurn(origin, text);
    if (result.reply) await this.recordBoxTurn(origin, result.reply, "broker", goal.id);
    return result;
  }

  /** Put a goal's result or question in the owner outbox (idempotent by content). */
  private async publishOwnerItem(
    goalId: string,
    kind: "completed" | "blocked" | "failed",
    text: string,
  ): Promise<void> {
    const { item, created } = await this.ownerOutbox.upsertForGoal(goalId, kind, text);
    if (created && item) {
      console.info(`[owner-outbox] ${kind} ready goal=${goalId} item=${item.id} origin=${item.origin.channel}`);
      this.kickOutbox();
    }
  }

  /** Goals whose finished result is still in the outbox, not yet heard. */
  private async listUnheardResultGoals(): Promise<RealtimeGoalRecord[]> {
    const state = await this.store.read();
    const ids = new Set(
      (state.outbox ?? [])
        .filter((item) => item.state === "ready" || item.state === "offered")
        .filter((item) => item.kind === "completed" || item.kind === "failed")
        .map((item) => item.goalId)
        .filter((id): id is string => Boolean(id)),
    );
    return state.goals.filter((goal) => ids.has(goal.id));
  }

  /**
   * "Call me back" / "don't call, text me". A route change on a bound, still
   * running goal also reaches its worker as an owner update ("just email me the
   * link" changes the task too).
   */
  private async applyDeliveryCommand(
    origin: RealtimeGoalOrigin,
    admission: RealtimeGoalRouteDecision,
    activeBranch: RealtimeGoalRecord | undefined,
    routable: RealtimeGoalRecord[],
    text: string,
    src: string,
  ): Promise<RealtimeGoalRouteResult> {
    let reply: string;
    let goalId: string | undefined;
    if (admission.deliveryAction === "call_now") {
      await this.ownerOutbox.requestCall();
      reply = "Calling you now.";
    } else {
      const route: OwnerRoute = admission.deliveryRoute ?? this.ownerTextRoute();
      const by = route === "email" ? "email" : "text";
      const target =
        (admission.goalId ? routable.find((goal) => goal.id === admission.goalId) : undefined) ??
        activeBranch;
      if (target) {
        goalId = target.id;
        await this.ownerOutbox.setRouteOverrideForGoal(target.id, route, `owner via ${origin.channel}`);
        const running = !["done", "failed", "cancelled", "cancelling"].includes(target.status);
        if (running) {
          const updated =
            target.status === "blocked"
              ? (await this.answerBlockedGoal(target.id, text, src)) ?? target
              : await this.appendOwnerUpdate(target, text, src);
          reply =
            route === "voice"
              ? `${updated.intakeReply} I'll call you when it's done.`
              : `Got it — I won't call. I added that to “${target.title}” and I'll ${by} you when it's done.`;
        } else {
          reply =
            route === "voice"
              ? `Got it — I'll call you about “${target.title}.”`
              : `Got it — I'll ${by} you about “${target.title}” instead of calling.`;
        }
      } else {
        await this.ownerOutbox.setDefaultRoute(route, `owner via ${origin.channel}`, DEFAULT_ROUTE_TTL_MS);
        reply =
          route === "voice"
            ? "Got it — I'll call you with updates."
            : `Got it — I'll ${by} you updates instead of calling.`;
      }
    }
    if (goalId) {
      await this.store.update(goalId, (goal) => markSourceHandled(goal, src, reply, "delivery"));
    }
    await this.recordBoxTurn(origin, reply, "broker", goalId);
    console.info(
      `[owner-outbox] owner delivery command ${admission.deliveryAction ?? "set_route"} route=${admission.deliveryRoute ?? "-"} goal=${goalId ?? "-"} via=${origin.channel}`,
    );
    this.kickOutbox();
    return { action: "reply", text: reply, ...(goalId ? { goalId } : {}), outcome: "delivery" };
  }

  /** A result reached the owner by text: keep that thread's routing context truthful. */
  async recordOutboxTextDelivered(
    item: OwnerOutboxItem,
    address: RealtimeGoalOrigin,
    text: string,
  ): Promise<void> {
    await this.recordBoxTurn(address, text, "delivery", item.goalId);
    // A question texted to the owner: their text reply answers it.
    if (item.kind === "blocked" && item.goalId) await this.setActiveGoalPointer(address, item.goalId);
  }

  /** Twilio status / async AMD for an owner-outbox callback batch. */
  async recordBatchCallStatus(
    batchId: string,
    status: string,
    callSid: string,
    answeredBy?: string,
  ): Promise<void> {
    const machine = answeredByOutcome(answeredBy);
    if (machine) await this.ownerOutbox.recordCallOutcome(batchId, callSid, machine);
    const normalized = status.trim().toLowerCase();
    if (!isTerminalCallStatus(normalized)) return;
    const result = await this.ownerOutbox.finishCall(batchId, callSid, normalized);
    if (result.settled) {
      console.info(
        `[owner-outbox] callback ended batch=${batchId} call=${callSid} status=${normalized} ` +
          `reachedOwner=${!result.missed} notHeard=${result.notHeard.length}`,
      );
    }
    this.kickOutbox();
  }

  /** voice-realtime reports how a locked batch callback went (voicemail, lockout, no unlock). */
  async recordBatchCallOutcome(
    batchId: string,
    callSid: string,
    outcome: RealtimeGoalVoiceCallbackOutcome,
  ): Promise<void> {
    await this.ownerOutbox.recordCallOutcome(batchId, callSid, outcome);
    console.info(`[owner-outbox] callback batch=${batchId} call=${callSid} outcome=${outcome}`);
  }

  /** Owner's reply on a batch callback: routes to the batch's open question, if any. */
  async answerFromBatch(
    batchId: string,
    text: string,
    sourceId: string,
  ): Promise<RealtimeGoalCallbackReplyResult> {
    const batch = await this.ownerOutbox.batch(batchId);
    const question = batch?.items.find((item) => item.kind === "blocked" && item.goalId);
    if (!question?.goalId) return { handled: false };
    return this.answerFromCallback(question.goalId, text, sourceId);
  }

  /**
   * Why the Hermes gateway must not restart right now, if anything: the owner
   * is on a live call (its think turns go straight to the gateway).
   */
  async gatewayBusyReason(): Promise<string | undefined> {
    const { presence } = await this.ownerOutbox.snapshot();
    return ownerOnCall(presence, Date.now()) ? "owner is on a live call" : undefined;
  }

  /** The owner unlocked a call / the call ended. */
  async recordVoicePresence(callSid: string, event: "unlocked" | "ended"): Promise<void> {
    if (event === "unlocked") await this.ownerOutbox.setActiveCall(callSid);
    else await this.ownerOutbox.endActiveCall(callSid);
    this.kickOutbox();
  }

  /** Delivery state per goal for the owner-scoped context snapshot. */
  private async deliveryNotes(goalIds: string[]): Promise<Map<string, GoalDeliveryNote>> {
    const wanted = new Set(goalIds);
    const notes = new Map<string, GoalDeliveryNote>();
    for (const item of await this.ownerOutbox.list()) {
      if (!item.goalId || !wanted.has(item.goalId) || notes.has(item.goalId)) continue;
      if (item.state === "superseded" || item.state === "cancelled") continue;
      const lastVoice = [...item.attempts].reverse().find((attempt) => attempt.route === "voice");
      notes.set(item.goalId, {
        heard: item.state === "heard",
        ...(item.heard ? { heardVia: item.heard.via, heardAt: item.heard.at } : {}),
        ...(item.routeOverride ? { route: item.routeOverride.route } : {}),
        ...(lastVoice ? { lastCall: `${lastVoice.outcome} at ${lastVoice.at}` } : {}),
      });
    }
    return notes;
  }

  private async buildOwnerContextSnapshot(origin: RealtimeGoalOrigin): Promise<string | undefined> {
    const active = await this.store.listActiveForOwner();
    const unheard = await this.listUnheardResultGoals();
    const listed = new Set([...active, ...unheard].map((goal) => goal.id));
    const recent = (
      await this.store.listRecentFinishedForOwner(Date.now() - RECENT_RESULT_CONTEXT_MS)
    ).filter((goal) => !listed.has(goal.id));
    const threadTurns = await this.threads.getTurns(this.threadKey(origin));
    const activeBranch = await this.resolveActiveGoal(realtimeGoalSessionKey(origin), this.threadKey(origin));
    const notes = await this.deliveryNotes([...active, ...unheard, ...recent].map((goal) => goal.id));
    const presence = (await this.ownerOutbox.snapshot()).presence;
    return buildHermesBrokerContextMessage([...active, ...unheard], threadTurns, activeBranch, recent, {
      notes,
      callbacksAvailable: this.options.outboxSenders
        ? this.outboxSendersCapabilities()?.voice ?? false
        : false,
      callbackBackoffUntil: presence.backoffUntil,
    });
  }

  private sendersForCapabilities: OwnerOutboxSenders | undefined;

  private outboxSendersCapabilities(): DeliveryCapabilities | undefined {
    if (!this.options.outboxSenders) return undefined;
    this.sendersForCapabilities ??= this.options.outboxSenders(this);
    return this.sendersForCapabilities.capabilities();
  }

  /** Intake reply for a queued request from this channel (see queuedReply). */
  private intakeReplyFor(channel?: RealtimeGoalOrigin["channel"]): string {
    return queuedReply(channel, this.outboxSendersCapabilities());
  }

  /**
   * The text route when the box picks one for the owner (an answer after a
   * hang-up, "don't call me" without a channel): `email` for channel choice
   * `email` or a box that can only email, else `sms`.
   */
  ownerTextRoute(): "sms" | "email" {
    const capabilities = this.outboxSendersCapabilities();
    if (!capabilities) return "sms";
    return phoneTextRoute(capabilities) ?? (capabilities.channelChoice === "email" ? "email" : "sms");
  }

  async listSurfaceEvents(sessionKey: string): Promise<RealtimeGoalSurfaceEvent[]> {
    const state = await this.store.read();
    return state.goals
      .filter((goal) => goal.origin.sessionKey === sessionKey)
      .flatMap((goal) => goal.surfaceEvents ?? [])
      .filter((event) => !event.consumedAt)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async consumeSurfaceEvent(sessionKey: string, eventId: string): Promise<boolean> {
    const state = await this.store.read();
    const goal = state.goals.find(
      (item) =>
        item.origin.sessionKey === sessionKey &&
        item.surfaceEvents?.some((event) => event.id === eventId && !event.consumedAt),
    );
    if (!goal) return false;
    await this.store.update(goal.id, (item) => {
      const event = item.surfaceEvents?.find((candidate) => candidate.id === eventId);
      if (event && !event.consumedAt) event.consumedAt = isoNow();
    });
    return true;
  }

  private async setActiveGoalPointer(
    origin: RealtimeGoalOrigin,
    goalId: string,
  ): Promise<void> {
    if (!usesSessionThread(origin.channel)) return;
    await this.threads.setActiveGoal(this.threadKey(origin), goalId);
  }

  private async clearActiveGoalPointer(origin: RealtimeGoalOrigin): Promise<void> {
    if (!usesSessionThread(origin.channel)) return;
    await this.threads.clearActiveGoal(this.threadKey(origin));
  }

  /** Resolve the open branch on this trunk via activeGoalId only (no silent re-bind). */
  private async resolveActiveGoal(
    session: string,
    threadKey: string,
  ): Promise<RealtimeGoalRecord | undefined> {
    const pointer = await this.threads.getActiveGoal(threadKey);
    if (!pointer) return undefined;

    const goal = await this.store.get(pointer.goalId);
    // One owner trunk across channels — a phone goal's question texted to the
    // owner binds their SMS reply to that goal.
    if (goal) {
      if (isContinuableGoal(goal, pointer.setAt)) {
        return goal;
      }
    }
    await this.threads.clearActiveGoal(threadKey);
    return undefined;
  }

  private async handleBranchContinuation(
    goal: RealtimeGoalRecord,
    text: string,
    sourceId: string,
    origin: RealtimeGoalOrigin,
  ): Promise<RealtimeGoalRouteResult | undefined> {
    if (goal.status === "cancelled" || goal.status === "failed") {
      await this.clearActiveGoalPointer(origin);
      return undefined;
    }

    if (goal.status === "done") {
      return this.reopenContinuableGoal(goal, text, sourceId, origin);
    }

    const updated =
      goal.status === "blocked"
        ? (await this.answerBlockedGoal(goal.id, text, sourceId)) ?? goal
        : await this.appendOwnerUpdate(goal, text, sourceId);

    await this.recordBoxTurn(origin, updated.intakeReply, "broker", updated.id);
    return {
      action: "reply",
      text: updated.intakeReply,
      goalId: updated.id,
      outcome:
        updated.status === "queued" && goal.status === "clarifying" ? "queued" : "updated",
    };
  }

  private async reopenContinuableGoal(
    goal: RealtimeGoalRecord,
    text: string,
    sourceId: string,
    origin: RealtimeGoalOrigin,
  ): Promise<RealtimeGoalRouteResult | undefined> {
    if (!isContinuableGoal(goal)) {
      await this.clearActiveGoalPointer(origin);
      return undefined;
    }

    const reply = this.ownerUpdateReply(goal, text, false, false);
    let applied = false;
    const updated = await this.store.update(goal.id, (item) => {
      if (item.handledSourceIds?.includes(sourceId)) return;
      applied = true;
      item.messages.push({ at: isoNow(), role: "owner", text });
      item.objective = `${item.objective}\n\nOwner update: ${text}`;
      item.status = item.kanbanTaskId ? "ready" : "queued";
      if (!item.kanbanTaskId) {
        item.releaseAt = new Date(Date.now() + releaseDelayMs()).toISOString();
      }
      markSourceHandled(item, sourceId, reply, "updated");
      if (item.kanbanTaskId) {
        item.pendingOwnerUpdates ??= [];
        item.pendingOwnerUpdates.push({
          sourceId,
          text,
          at: isoNow(),
          fromBlockedAnswer: false,
        });
      }
    });
    if (!updated) return undefined;

    const receipt = updated.sourceReceipts?.find((item) => item.sourceId === sourceId);
    const replyText = receipt?.reply ?? updated.intakeReply;

    if (applied && updated.kanbanTaskId) {
      await this.callKanban({
        action: "reopen",
        board: REALTIME_GOALS_KANBAN_BOARD,
        task_id: updated.kanbanTaskId,
      }).catch((error) => {
        console.warn(
          `[realtime-goals] reopen task=${updated.kanbanTaskId} failed: ${(error as Error).message}`,
        );
      });
      const flushed = await this.flushOwnerUpdates(updated.id).catch(() => false);
      if (!flushed) {
        const fallback = await this.store.update(updated.id, (item) => {
          item.intakeReply =
            `I saved that update for “${item.title}” and will keep retrying the worker handoff.`;
          const itemReceipt = item.sourceReceipts?.find((entry) => entry.sourceId === sourceId);
          if (itemReceipt) itemReceipt.reply = item.intakeReply;
        });
        if (fallback) {
          await this.recordBoxTurn(origin, fallback.intakeReply, "broker", fallback.id);
          return {
            action: "reply",
            text: fallback.intakeReply,
            goalId: fallback.id,
            outcome: "updated",
          };
        }
      }
    }

    const finalGoal = (await this.store.get(updated.id)) ?? updated;
    await this.recordBoxTurn(origin, replyText, "broker", finalGoal.id);
    return {
      action: "reply",
      text: replyText,
      goalId: finalGoal.id,
      outcome: "updated",
    };
  }

  private async createGoal(input: {
    origin: RealtimeGoalOrigin;
    text: string;
    title?: string;
    status: "clarifying" | "queued";
    intakeReply: string;
    clarificationQuestion?: string;
    /** The owner explicitly asked for background work (short commit window). */
    explicit?: boolean;
  }): Promise<RealtimeGoalRecord> {
    const now = isoNow();
    const src = sourceMessageId(input.origin);
    const goal: RealtimeGoalRecord = {
      id: randomUUID(),
      version: 1,
      title: input.title?.trim().slice(0, 120) || shortTitle(input.text),
      objective: input.text,
      status: input.status,
      origin: { ...input.origin, messageId: src },
      sourceMessageId: src,
      handledSourceIds: [src],
      idempotencyKey: idempotencyKey(input.origin, src),
      createdAt: now,
      updatedAt: now,
      ownerInteractedAt: now,
      ...(input.status === "queued"
        ? {
            releaseAt: new Date(
              Date.now() + (input.explicit ? explicitReleaseDelayMs() : releaseDelayMs()),
            ).toISOString(),
          }
        : {}),
      ...(input.clarificationQuestion
        ? { clarificationQuestion: input.clarificationQuestion }
        : {}),
      messages: [{ at: now, role: "owner", text: input.text }],
      intakeReply: input.intakeReply,
      sourceReceipts: [
        {
          sourceId: src,
          reply: input.intakeReply,
          outcome: input.status === "clarifying" ? "clarify" : "queued",
          at: now,
        },
      ],
      delivery: { state: "pending", attempts: 0 },
    };
    const inserted = await this.store.insert(goal);
    await this.setActiveGoalPointer(input.origin, inserted.id);
    return inserted;
  }

  private ownerUpdateReply(
    target: RealtimeGoalRecord,
    text: string,
    wasBlocked: boolean,
    wasClarifying: boolean,
  ): string {
    if (wasBlocked) {
      return `Got it — I'll continue “${target.title}” with that and get back to you when it's done.`;
    }
    // Clarifying goals have no Kanban worker yet — be honest that work is queued.
    if (wasClarifying) {
      return this.intakeReplyFor(target.origin.channel);
    }
    if (target.status === "running") {
      return `Got it — noted for “${target.title}.” I'm still on it and will work that in.`;
    }
    // Background work: never imply the owner should hold for it.
    return `Got it — I added that to “${target.title}.” I'll get back to you when it's ready.`;
  }

  private async appendOwnerUpdate(
    target: RealtimeGoalRecord,
    text: string,
    sourceId: string,
  ): Promise<RealtimeGoalRecord> {
    const wasBlocked = target.status === "blocked";
    const wasClarifying = target.status === "clarifying";
    const reply = this.ownerUpdateReply(target, text, wasBlocked, wasClarifying);
    let applied = false;
    const updated = await this.store.update(target.id, (goal) => {
      if (goal.handledSourceIds?.includes(sourceId)) return;
      applied = true;
      goal.messages.push({ at: isoNow(), role: "owner", text });
      goal.objective = `${goal.objective}\n\nOwner update: ${text}`;
      markSourceHandled(
        goal,
        sourceId,
        reply,
        wasClarifying ? "queued" : "updated",
      );
      if (goal.kanbanTaskId) {
        goal.pendingOwnerUpdates ??= [];
        goal.pendingOwnerUpdates.push({
          sourceId,
          text,
          at: isoNow(),
          fromBlockedAnswer: wasBlocked,
          ...(wasBlocked && goal.lastBlockReason
            ? { answeredQuestion: goal.lastBlockReason }
            : {}),
        });
      }
      if (goal.status === "clarifying") {
        // Owner answered the broker's clarification — enter the commit window.
        goal.status = "queued";
        goal.releaseAt = new Date(Date.now() + releaseDelayMs()).toISOString();
        goal.clarificationQuestion = undefined;
      }
      if (goal.status === "blocked") {
        const now = isoNow();
        goal.blockedAnsweredAt = now;
        goal.lastBlockedPrompt = goal.lastBlockReason;
        goal.lastOwnerAnswer = normalizeOwnerAnswer(text);
        goal.autoRecoveries = 0;
        goal.status = goal.kanbanTaskId ? "ready" : "queued";
        goal.lastKanbanStatus = goal.kanbanTaskId ? "ready" : undefined;
        goal.lastBlockReason = undefined;
      }
    });
    if (!updated) return target;
    if (!applied) return updated;
    if (wasBlocked) {
      // They answered the question, so they heard it — never re-ask it.
      await this.ownerOutbox.markHeardForGoal(
        updated.id,
        routeForChannel(updated.origin.channel),
        "owner_reply",
        ["blocked"],
      );
    }
    if (updated.kanbanTaskId) {
      const flushed = await this.flushOwnerUpdates(updated.id, wasBlocked).catch(() => false);
      if (!flushed) {
        return (
          (await this.store.update(updated.id, (goal) => {
            goal.intakeReply =
              `I saved that update for “${goal.title}” and will keep retrying the worker handoff.`;
            const receipt = goal.sourceReceipts?.find((item) => item.sourceId === sourceId);
            if (receipt) receipt.reply = goal.intakeReply;
          })) ?? updated
        );
      }
    }
    return (await this.store.get(updated.id)) ?? updated;
  }

  private async flushOwnerUpdates(goalId: string, forceUnblock = false): Promise<boolean> {
    const goal = await this.store.get(goalId);
    if (!goal?.kanbanTaskId || !goal.pendingOwnerUpdates?.length) return true;
    const applied: string[] = [];
    for (const update of goal.pendingOwnerUpdates) {
      const append = update.fromBlockedAnswer
        ? ownerAnswerKanbanAppend({
            text: update.text,
            at: update.at,
            sourceId: update.sourceId,
            question: update.answeredQuestion,
          })
        : ownerUpdateKanbanAppend(update.text, update.at, update.sourceId);
      const appended = await this.callKanban({
        action: "append_body",
        board: REALTIME_GOALS_KANBAN_BOARD,
        task_id: goal.kanbanTaskId,
        append,
      });
      if (!appended.success) return false;
      applied.push(update.sourceId);
    }
    const shouldUnblock = forceUnblock || goal.lastKanbanStatus === "blocked";
    if (shouldUnblock) {
      const unblocked = await this.callKanban({
        action: "unblock",
        board: REALTIME_GOALS_KANBAN_BOARD,
        task_id: goal.kanbanTaskId,
      });
      if (!unblocked.success) return false;
    }
    await this.store.update(goalId, (item) => {
      item.pendingOwnerUpdates = (item.pendingOwnerUpdates ?? []).filter(
        (update) => !applied.includes(update.sourceId),
      );
      if (shouldUnblock) {
        item.status = "ready";
        item.lastKanbanStatus = "ready";
        return;
      }
      // Append-only on a terminal task: wake reconciliation without clearing the
      // done cursor (prevents re-sending an old completion summary on the next tick).
      if (item.lastKanbanStatus === "done" || item.lastKanbanStatus === "archived") {
        item.status = "running";
        return;
      }
      item.status = "ready";
    });
    return true;
  }

  async tick(): Promise<void> {
    if (this.tickRunning) return;
    this.tickRunning = true;
    try {
      await this.recoverStaleInbound();
      const outstanding = await this.store.listOutstanding();
      if (outstanding.length > 0) await this.ensureBoard();
      const outbox = outstanding.some((goal) => goal.status === "blocked")
        ? await this.ownerOutbox.list()
        : [];
      for (const goal of outstanding) {
        if (goal.status === "cancelled") {
          await this.reconcileCancelledTombstone(goal);
          continue;
        }
        if (goal.status === "cancelling") {
          await this.retryCancellation(goal.id);
          continue;
        }
        if (goal.pendingOwnerUpdates?.length) {
          const forceUnblock = goal.pendingOwnerUpdates.some((update) => update.fromBlockedAnswer);
          const flushed = await this.flushOwnerUpdates(goal.id, forceUnblock).catch(() => false);
          if (!flushed) continue;
        }
        if (
          (goal.status === "queued" || goal.status === "releasing") &&
          goal.releaseAt &&
          Date.parse(goal.releaseAt) <= Date.now()
        ) {
          await this.release(goal);
          continue;
        }
        if (blockedGoalExpired(goal, outbox)) {
          await this.expireBlockedGoal(goal);
          continue;
        }
        if (goal.kanbanTaskId) await this.reconcileTask(goal);
      }
    } catch (error) {
      console.warn(`[realtime-goals] lifecycle tick failed: ${(error as Error).message}`);
    }
    try {
      // Owner outbox: deliveries, backoff expiry, and callbacks run every tick,
      // even when no goal needs Kanban reconciliation.
      await this.dispatchOutbox();
    } catch (error) {
      console.warn(`[owner-outbox] tick dispatch failed: ${(error as Error).message}`);
    } finally {
      this.tickRunning = false;
    }
  }

  private async reconcileCancelledTombstone(goal: RealtimeGoalRecord): Promise<void> {
    if (goal.kanbanTaskId || goal.cancellationReconciledAt) return;
    const found = await this.callKanban({
      action: "find_by_idempotency",
      board: REALTIME_GOALS_KANBAN_BOARD,
      idempotency_key: goal.idempotencyKey,
      include_archived: true,
    });
    const taskId = found.task?.task_id;
    if (!found.success || !taskId) {
      await this.store.update(goal.id, (item) => {
        item.cancellationReconciledAt = isoNow();
      });
      return;
    }
    await this.store.update(goal.id, (item) => {
      item.kanbanTaskId = taskId;
      item.status = "cancelling";
    });
    await this.retryCancellation(goal.id);
  }

  private async recoverStaleInbound(): Promise<void> {
    const stale = await this.store.listStaleInbound(2 * 60_000, this.runId);
    for (const inbound of stale) {
      // Twilio was ACKed only after this reservation. If the process died
      // before handling it, make the loss visible and ask for a safe replay.
      // A text of this run is still being answered, however long the reply takes.
      if (inbound.origin.channel !== "sms") continue;
      const preview = inbound.text.replace(/\s+/g, " ").slice(0, 160);
      console.warn(`[realtime-goals] interrupted sms id=${inbound.id} reserved_by=${inbound.runId ?? "-"} run=${this.runId}`);
      await this.ownerOutbox.addAnswer({
        jobId: `recovery:${inbound.id}`,
        origin: inbound.origin,
        title: "Interrupted SMS",
        text: `I restarted before I could finish processing this text: “${preview}”. Please resend it.`,
      });
      await this.store.markInboundRecoveryNotified(inbound.id);
      this.kickOutbox();
    }
  }

  private async ensureBoard(): Promise<void> {
    if (this.boardReady) return;
    if (this.options.kanbanBridge) {
      // An injected bridge (tests) owns its board.
      this.boardReady = true;
      return;
    }
    const filesRoot = resolveJoshuFilesPaths(this.projectRoot)?.filesRoot;
    if (!filesRoot) throw new Error("JOSHU_FILES_ROOT unavailable");
    const result = await ensureRealtimeGoalsBoard(filesRoot);
    if (!result.success) throw new Error(result.error || "could not ensure realtime-goals board");
    this.boardReady = true;
  }

  private async release(goal: RealtimeGoalRecord): Promise<void> {
    const claimed = await this.store.update(goal.id, (item) => {
      if (item.status === "queued") item.status = "releasing";
    });
    if (!claimed || claimed.status === "cancelled") return;
    const filesRoot = resolveJoshuFilesPaths(this.projectRoot)?.filesRoot;
    if (!filesRoot) return;

    const result = await this.callKanban({
      action: "create",
      board: REALTIME_GOALS_KANBAN_BOARD,
      title: claimed.title,
      body: taskBody(claimed),
      assignee: eaSchedulingKanbanAssignee(),
      idempotency_key: claimed.idempotencyKey,
      strict_idempotency: true,
      skills: ["realtime-goal"],
      workspace_kind: "dir",
      workspace_path: filesRoot,
      ...eaKanbanCreateDefaults(REALTIME_GOALS_KANBAN_BOARD),
    });
    if (!result.success || !result.task_id) {
      await this.store.update(goal.id, (item) => {
        if (item.status === "releasing") item.status = "queued";
      });
      throw new Error(result.error || "Kanban create failed");
    }
    const finalized = await this.store.update(goal.id, (item) => {
      item.kanbanTaskId = result.task_id;
      item.lastKanbanStatus = result.task?.status;
      if (item.status !== "cancelled" && item.status !== "cancelling") {
        item.status = (result.task?.status as RealtimeGoalRecord["status"]) || "ready";
      }
    });
    if (finalized?.status === "cancelled" || finalized?.status === "cancelling") {
      // Cancellation may win while create_task is in flight. Preserve the
      // cancelled state and immediately stop/archive the task that appeared.
      await this.store.update(goal.id, (item) => {
        item.status = "cancelling";
      });
      await this.retryCancellation(goal.id);
      return;
    }
    console.info(`[realtime-goals] released goal=${goal.id} task=${result.task_id}`);
  }

  private async reconcileTask(goal: RealtimeGoalRecord): Promise<void> {
    const result = await this.callKanban({
      action: "show",
      board: REALTIME_GOALS_KANBAN_BOARD,
      task_id: goal.kanbanTaskId,
      include_activity: true,
      include_run: true,
    });
    const task = result.task;
    if (!result.success || !task?.status) return;
    const status = task.status;

    if (status === "blocked") {
      const cause = classifyBlockCause(task);
      if (cause.kind === "system") {
        // Hermes parked the task (crash / timeout / exit without complete or
        // block). There is no question to ask — restart the worker a bounded
        // number of times, then tell the owner plainly (once).
        const stalled = stalledOwnerMessage(goal);
        const alreadyEscalated = goal.lastBlockReason === stalled;
        if (
          !alreadyEscalated &&
          (await this.autoRecover(
            goal,
            `the previous worker run stopped without kanban_complete or kanban_block (${cause.detail})`,
            undefined,
            cause.stepLimit,
          ))
        ) {
          return;
        }
        await this.deliverBlockedPrompt(goal, stalled);
        return;
      }
      const question = cause.question;
      const alreadyAsked = goal.lastBlockReason === question;
      if (!alreadyAsked && goal.lastOwnerAnswer && isRepeatOfAnsweredQuestion(goal, question)) {
        // The owner already answered this; nudge the worker instead of re-asking.
        const recovered = await this.autoRecover(
          goal,
          "you asked the owner a question they already answered",
          { question, answer: goal.lastOwnerAnswer },
        );
        if (recovered) return;
      }
      await this.deliverBlockedPrompt(goal, question);
      return;
    }

    if (status === "done") {
      if (goal.status === "cancelled" || goal.delivery.state === "suppressed") return;
      const run = task.latest_run;
      const rawSummary =
        run?.summary?.trim() ||
        task.completion_summary?.trim() ||
        task.recent_comments?.at(-1)?.body?.trim() ||
        `Completed “${goal.title}.”`;
      const summary = formatOwnerCompletion(
        rawSummary,
        collectHandoffUrls(this.projectRoot, task, rawSummary),
      );
      await this.store.update(goal.id, (item) => {
        item.status = "done";
        item.lastKanbanStatus = "done";
        item.resultSummary = summary;
      });
      await this.publishOwnerItem(goal.id, "completed", summary);
      await this.clearActiveGoalPointer(goal.origin);
      return;
    }

    if (status === "archived") {
      if (goal.status === "cancelled" || goal.delivery.state === "suppressed") return;
      // closeDoneElsewhere archived the task itself; the goal is done, not failed.
      if (goal.doneElsewhere || (await this.store.get(goal.id))?.doneElsewhere) return;
      const message =
        task.latest_run?.error?.trim() ||
        task.latest_run?.summary?.trim() ||
        `I couldn't finish “${goal.title}.”`;
      await this.store.update(goal.id, (item) => {
        item.status = "failed";
        item.lastKanbanStatus = "archived";
        item.resultSummary = message;
      });
      await this.publishOwnerItem(goal.id, "failed", message);
      await this.clearActiveGoalPointer(goal.origin);
      return;
    }

    await this.store.update(goal.id, (item) => {
      item.lastKanbanStatus = status;
      item.status = status === "running" ? "running" : "ready";
    });
  }

  /** Hand a blocked question to the owner outbox (once per distinct question). */
  private async deliverBlockedPrompt(goal: RealtimeGoalRecord, question: string): Promise<void> {
    const questionChanged =
      goal.lastKanbanStatus !== "blocked" || goal.lastBlockReason !== question;
    if (questionChanged) {
      await this.store.update(goal.id, (item) => {
        item.status = "blocked";
        item.lastKanbanStatus = "blocked";
        item.lastBlockReason = question;
        item.blockedAskedAt = isoNow();
      });
      await this.setActiveGoalPointer(goal.origin, goal.id);
    }
    await this.publishOwnerItem(goal.id, "blocked", question);
  }

  /**
   * Restart a blocked worker without involving the owner: append a recovery
   * note to the card, then unblock. Returns false once the budget is spent
   * (the caller then tells the owner). Transient bridge errors return true so
   * the next tick retries instead of paging the owner.
   */
  private async autoRecover(
    goal: RealtimeGoalRecord,
    why: string,
    ownerAnswer?: { question?: string; answer: string },
    stepLimit = false,
  ): Promise<boolean> {
    const used = goal.autoRecoveries ?? 0;
    if (used >= MAX_AUTO_RECOVERIES || !goal.kanbanTaskId) {
      console.warn(
        `[realtime-goals] auto-recovery exhausted goal=${goal.id} task=${goal.kanbanTaskId} (${why})`,
      );
      return false;
    }
    const attempt = used + 1;
    const append = autoRecoveryKanbanAppend({
      at: isoNow(),
      attempt,
      maxAttempts: MAX_AUTO_RECOVERIES,
      why,
      ownerAnswer,
      stepLimit,
    });
    const bridgeFailed = (error: unknown) => ({
      success: false,
      error: (error as Error).message,
    });
    const appended = await this.callKanban({
      action: "append_body",
      board: REALTIME_GOALS_KANBAN_BOARD,
      task_id: goal.kanbanTaskId,
      append,
    }).catch(bridgeFailed);
    if (!appended.success) {
      console.warn(`[realtime-goals] auto-recovery append failed goal=${goal.id}: ${appended.error}`);
      return true;
    }
    const unblocked = await this.callKanban({
      action: "unblock",
      board: REALTIME_GOALS_KANBAN_BOARD,
      task_id: goal.kanbanTaskId,
    }).catch(bridgeFailed);
    if (!unblocked.success) {
      console.warn(`[realtime-goals] auto-recovery unblock failed goal=${goal.id}: ${unblocked.error}`);
      return true;
    }
    await this.store.update(goal.id, (item) => {
      item.autoRecoveries = attempt;
      item.status = "ready";
      item.lastKanbanStatus = "ready";
    });
    console.info(
      `[realtime-goals] auto-recovered goal=${goal.id} task=${goal.kanbanTaskId} attempt=${attempt}/${MAX_AUTO_RECOVERIES} (${why})`,
    );
    return true;
  }

}
