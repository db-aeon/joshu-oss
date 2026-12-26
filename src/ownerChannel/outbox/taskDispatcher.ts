/**
 * Executes the routes of the outbox items about tasks (taskPolicy.ts): texts with the SMS receipt and the 10-minute settle, email, Slack
 * and Telegram through `hermes send`, a live call, a callback with one try (change
 * owner-direct-channels, design decision 5), and jChat for a task from jChat or when no route
 * delivers. Each send goes to the owner message record. One pass runs at a time; `kick()`
 * folds bursts into one more pass.
 */
import type { OwnerMessageInput } from "../messageRecord.js";
import type { OwnerMessage } from "../messageRecord.js";
import { ownerEmailSubject, type OutboxSendResult } from "./outboxDispatcher.js";
import { smsDeliveryVerdict, TEXT_LEASE_MS, type TextRoute } from "./outboxPolicy.js";
import type { OwnerOutbox } from "./outbox.js";
import { planTaskDelivery, type TaskDeliveryCapabilities, type TaskDeliveryPlan } from "./taskPolicy.js";
import type { OwnerOutboxItem, RealtimeGoalOrigin } from "./types.js";
import type { DirectChannel } from "../../ownerTasks/types.js";

/** What the dispatcher needs to know about the task of an item. */
export type TaskDeliveryState = {
  /** The owner deleted the task (Kanban status archived): the owner gets nothing more about it. */
  deleted: boolean;
  /** The named channel of the task, or null. */
  namedChannel: DirectChannel | null;
  /** The next step of the task is the owner. Missing when the box could not read the task. */
  waitsOnOwner?: boolean;
};

const NO_TASK_STATE: TaskDeliveryState = { deleted: false, namedChannel: null };

/** State of an item that a callback of the realtime-goal outbox carries. */
export type HandoffState = "open" | "heard" | "gone";

export type TaskOutboxSenders = {
  capabilities(): TaskDeliveryCapabilities;
  sendText(route: TextRoute, address: RealtimeGoalOrigin, text: string, dedupeKey: string, subject?: string): Promise<OutboxSendResult>;
  smsStatus(sid: string): Promise<{ status: string; errorCode?: number }>;
};

export type TaskOutboxDeps = {
  senders: TaskOutboxSenders;
  /** The owner message record. */
  record: {
    append(input: OwnerMessageInput): Promise<unknown>;
    markDelivered(outboxItemId: string, delivered: boolean): Promise<void>;
    recent(limit?: number): Promise<OwnerMessage[]>;
  };
  taskState(taskId: string): Promise<TaskDeliveryState>;
  /** Call SID of the live call of the owner, or null. */
  liveCall(): Promise<string | null>;
  /** The channel order of the owner. */
  channelOrder(): readonly DirectChannel[];
  /** A callback for the item is inside the call window now. Missing means always open. */
  callWindowOpen?(item: OwnerOutboxItem, now: number): boolean;
  /** Hand an item to one callback of the realtime-goal outbox. */
  handoffCallback?(item: OwnerOutboxItem): Promise<{ ok: boolean; brokerItemId?: string; error?: string }>;
  handoffState?(brokerItemId: string): Promise<HandoffState>;
  /** A live call should offer items now. */
  kickLiveCall?(): void;
  now?(): number;
};

function errorResult(error: unknown): OutboxSendResult {
  return { ok: false, error: error instanceof Error ? error.message : String(error) };
}

/** The record channel of a text route. */
function recordChannel(route: TextRoute): OwnerMessageInput["channel"] {
  return route;
}

export class TaskOutboxDispatcher {
  private current: Promise<void> | undefined;
  private again = false;
  /** The latest plan of each item (for the jChat route and the tests). */
  readonly lastPlan = new Map<string, TaskDeliveryPlan>();

  constructor(
    readonly outbox: OwnerOutbox,
    private readonly deps: TaskOutboxDeps,
  ) {}

  /**
   * The route that an item would take now, without sending (`previewOwnerRoute`). With
   * `afterCall`, the live call does not count: the route after the owner hangs up.
   */
  async preview(item: OwnerOutboxItem, opts: { afterCall?: boolean } = {}): Promise<TaskDeliveryPlan> {
    const taskId = item.task?.taskId ?? "";
    const [messages, liveCallSid, state] = await Promise.all([
      this.deps.record.recent(500).catch(() => [] as OwnerMessage[]),
      opts.afterCall ? Promise.resolve(null) : this.deps.liveCall().catch(() => null),
      taskId ? this.deps.taskState(taskId).catch(() => NO_TASK_STATE) : Promise.resolve(NO_TASK_STATE),
    ]);
    const now = this.now();
    return planTaskDelivery({
      now,
      item,
      messages,
      liveCallSid,
      namedChannel: state.namedChannel,
      channelOrder: this.deps.channelOrder(),
      callWindowOpen: this.deps.callWindowOpen?.(item, now) ?? true,
      capabilities: this.deps.senders.capabilities(),
    });
  }

  /** The state of a task (deleted, named channel), as the dispatcher reads it. */
  taskState(taskId: string): Promise<TaskDeliveryState> {
    return this.deps.taskState(taskId);
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  kick(): void {
    void this.dispatch().catch((error) => {
      console.warn(`[owner-outbox] task dispatch failed: ${(error as Error).message}`);
    });
  }

  dispatch(): Promise<void> {
    if (this.current) {
      this.again = true;
      return this.current;
    }
    this.current = (async () => {
      try {
        do {
          this.again = false;
          await this.dispatchOnce();
        } while (this.again);
      } finally {
        this.current = undefined;
      }
    })();
    return this.current;
  }

  /** Read the Twilio status of each pending SMS that is due, and settle it. */
  private async settlePendingSms(items: OwnerOutboxItem[], now: number): Promise<boolean> {
    let settled = false;
    for (const item of items) {
      const pending = item.smsPending;
      if (!pending || Date.parse(pending.checkAt) > now) continue;
      const statuses = await Promise.all(pending.sids.map((sid) => this.deps.senders.smsStatus(sid).catch(() => undefined)));
      const verdict = smsDeliveryVerdict(statuses, Date.parse(pending.sentAt), now);
      await this.outbox.settleSms(item.id, verdict);
      if (verdict.kind === "pending") continue;
      settled = true;
      const delivered = verdict.kind === "delivered" || verdict.kind === "sent";
      await this.deps.record.markDelivered(item.id, delivered);
      console.info(
        `[owner-outbox] sms ${verdict.kind} item=${item.id} task=${item.task?.taskId || "-"}` +
          `${verdict.kind === "undelivered" ? ` ${verdict.detail}` : ""}`,
      );
    }
    return settled;
  }

  /** Items that a callback carries: mirror the state of the callback item. */
  private async settleHandoffs(items: OwnerOutboxItem[]): Promise<void> {
    for (const item of items) {
      const handoff = item.task?.handoff;
      if (!handoff || !this.deps.handoffState) continue;
      const state = await this.deps.handoffState(handoff.brokerItemId).catch(() => "open" as HandoffState);
      if (state === "open") continue;
      if (state === "heard") {
        const heard = await this.outbox.markHeard([item.id], "voice", "channel_delivered");
        if (heard.length > 0) await this.appendOut(item, "voice", { chat: "", thread: "" }, true);
        continue;
      }
      // The callback was not answered (no answer, busy, voicemail, failed unlock, or outside the call
      // window): one try only, so the next pass takes the next channel.
      await this.outbox.updateTaskFields(item.id, { handoff: undefined });
      await this.outbox.recordSend(item.id, "voice", { ok: false, error: "callback item gone" });
    }
  }

  private async appendOut(
    item: OwnerOutboxItem,
    channel: OwnerMessageInput["channel"],
    where: { chat: string; thread: string },
    delivered: boolean | null,
    text = item.text,
  ): Promise<void> {
    await this.deps.record.append({
      channel,
      direction: "out",
      chat: where.chat,
      thread: where.thread,
      text,
      project: item.task?.project ?? "",
      taskId: item.task?.taskId ?? "",
      outboxItemId: item.id,
      ...(delivered === null ? {} : { delivered }),
    });
  }

  private async dispatchOnce(): Promise<void> {
    let snapshot = await this.outbox.snapshot();
    const now = this.now();
    if (await this.settlePendingSms(snapshot.items, now)) snapshot = await this.outbox.snapshot();
    await this.settleHandoffs(snapshot.items);
    snapshot = await this.outbox.snapshot();
    const open = snapshot.items.filter((item) => item.task);
    if (open.length === 0) return;
    const [messages, liveCallSid] = await Promise.all([
      this.deps.record.recent(500).catch(() => [] as OwnerMessage[]),
      this.deps.liveCall().catch(() => null),
    ]);
    const capabilities = this.deps.senders.capabilities();
    const channelOrder = this.deps.channelOrder();
    const states = new Map<string, TaskDeliveryState>();
    for (const item of open) {
      if (item.smsPending || item.task?.handoff) continue;
      const leaseUntil = Date.parse(item.lease?.until ?? "");
      if (Number.isFinite(leaseUntil) && leaseUntil > now) continue;
      const taskId = item.task?.taskId ?? "";
      let state: TaskDeliveryState = NO_TASK_STATE;
      if (taskId) {
        state = states.get(taskId) ?? (await this.deps.taskState(taskId).catch(() => state));
        states.set(taskId, state);
      }
      if (state.deleted) {
        await this.outbox.cancelForTask(taskId);
        console.info(`[owner-outbox] dropped item=${item.id} task=${taskId}: the owner deleted the task`);
        continue;
      }
      const retryAt = Date.parse(item.retryAt ?? "");
      if (Number.isFinite(retryAt) && retryAt > now) {
        // A send failed and waits to retry: jChat shows the item meanwhile.
        if (!item.task?.jchatVisible) await this.outbox.updateTaskFields(item.id, { jchatVisible: true, jchatReason: "retrying" });
        continue;
      }
      const plan = planTaskDelivery({
        now,
        item,
        messages,
        liveCallSid,
        namedChannel: state.namedChannel,
        channelOrder,
        callWindowOpen: this.deps.callWindowOpen?.(item, now) ?? true,
        capabilities,
      });
      this.lastPlan.set(item.id, plan);
      await this.execute(item, plan).catch((error) => {
        console.warn(`[owner-outbox] ${plan.type} of item=${item.id} failed: ${(error as Error).message}`);
      });
    }
  }

  private async execute(item: OwnerOutboxItem, plan: TaskDeliveryPlan): Promise<void> {
    if (plan.type === "jchat") {
      if (!item.task?.jchatVisible || item.task.jchatReason !== plan.reason) {
        await this.outbox.updateTaskFields(item.id, { jchatVisible: true, jchatReason: plan.reason });
      }
      return;
    }
    if (plan.type === "voice_live") {
      // The live call offers it (voice service poll of /api/realtime-goals/voice/pending).
      this.deps.kickLiveCall?.();
      return;
    }
    if (plan.type === "callback") {
      if (!this.deps.handoffCallback) {
        await this.outbox.recordSend(item.id, "voice", { ok: false, error: "callbacks are not wired" });
        return;
      }
      const handed = await this.deps.handoffCallback(item).catch((error: Error) => ({ ok: false, error: error.message }) as const);
      if (handed.ok && "brokerItemId" in handed && handed.brokerItemId) {
        await this.outbox.updateTaskFields(item.id, {
          handoff: { brokerItemId: handed.brokerItemId, at: new Date(this.now()).toISOString() },
          jchatVisible: false,
        });
        console.info(`[owner-outbox] callback for item=${item.id} task=${item.task?.taskId || "-"} reason=${plan.reason}`);
      } else {
        await this.outbox.recordSend(item.id, "voice", { ok: false, error: handed.error ?? "callback not placed" });
      }
      return;
    }
    const [claimed] = await this.outbox.claim([item.id], plan.route, TEXT_LEASE_MS);
    if (!claimed) return;
    const text = claimed.text;
    const result = await this.deps.senders
      .sendText(plan.route, plan.address, text, `${claimed.id}:${plan.route}`, ownerEmailSubject(claimed))
      .catch(errorResult);
    await this.outbox.recordSend(claimed.id, plan.route, result, { address: plan.address, text });
    const pending = Boolean(result.pendingIds?.length);
    console.info(
      `[owner-outbox] ${result.ok ? (pending ? "texted, waiting for delivery receipt" : "sent") : "send failed"} ` +
        `item=${claimed.id} task=${claimed.task?.taskId || "-"} route=${plan.route} reason=${plan.reason}` +
        `${result.error ? ` error=${result.error}` : ""}`,
    );
    if (result.ok) {
      await this.appendOut(
        claimed,
        recordChannel(plan.route),
        { chat: plan.address.replyAddress ?? "", thread: plan.address.threadId ?? "" },
        pending ? null : true,
      );
    }
  }

  /**
   * Send one item on a route at once, without the route order: the direct reply of a chat turn
   * to the text of the owner (platform joshu_sms). The receipt and the second channel still hold.
   */
  async sendNow(item: OwnerOutboxItem, route: TextRoute, address: RealtimeGoalOrigin): Promise<OutboxSendResult> {
    const plan: TaskDeliveryPlan = { type: "text", route, address, reason: "direct_reply" };
    this.lastPlan.set(item.id, plan);
    const [claimed] = await this.outbox.claim([item.id], route, TEXT_LEASE_MS);
    if (!claimed) return { ok: false, error: "item is in flight" };
    const result = await this.deps.senders.sendText(route, address, claimed.text, `${claimed.id}:${route}`).catch(errorResult);
    await this.outbox.recordSend(claimed.id, route, result, { address, text: claimed.text });
    if (result.ok) {
      await this.appendOut(
        claimed,
        recordChannel(route),
        { chat: address.replyAddress ?? "", thread: address.threadId ?? "" },
        result.pendingIds?.length ? null : true,
      );
    } else {
      // The next pass takes the second channel.
      this.kick();
    }
    return result;
  }

  /** jChat showed an item: it counts as heard. */
  async markShownInJchat(itemId: string, sessionId = ""): Promise<boolean> {
    const item = await this.outbox.get(itemId);
    if (!item?.task) return false;
    const heard = await this.outbox.markHeard([itemId], "surface", "surface_consumed");
    if (heard.length === 0) return false;
    await this.appendOut(item, "jchat", { chat: sessionId, thread: "" }, true);
    return true;
  }

  /** A live call offered items and the voice service says the owner heard them. */
  async markHeardOnCall(itemIds: string[], evidence: "transcript_coverage" | "owner_reply" | "playback_complete", callSid?: string): Promise<string[]> {
    const items = await Promise.all(itemIds.map((id) => this.outbox.get(id)));
    const heard = await this.outbox.markHeard(itemIds, "voice", evidence, callSid);
    for (const item of items) {
      if (item?.task && heard.includes(item.id)) await this.appendOut(item, "voice", { chat: callSid ?? "", thread: "" }, true);
    }
    return heard;
  }
}
