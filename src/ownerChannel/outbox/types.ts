/**
 * Types of the owner outbox (capability owner-outbox). They moved here from
 * src/realtimeGoals/types.ts (change owner-projects, task 6.1); that file
 * exports them again for the realtime-goal broker.
 */
import type { OwnerChannel, TaskOrigin } from "../../ownerTasks/types.js";
import type {
  RealtimeGoalChannel,
  RealtimeGoalOrigin,
  RealtimeGoalVoiceCallbackOutcome,
} from "../../realtimeGoals/types.js";

/** The realtime-goal types that the outbox still uses, until change owner-projects removes realtime goals. */
export type {
  RealtimeGoalChannel,
  RealtimeGoalOrigin,
  RealtimeGoalRecord,
  RealtimeGoalState,
  RealtimeGoalVoiceCallbackOutcome,
} from "../../realtimeGoals/types.js";

/**
 * Where an outbox item is delivered. `surface` is the per-session event queue
 * that jChat, AG-UI, and browser voice poll. `email` goes from the companion
 * mailbox to the primary work email of the owner.
 */
export type OwnerRoute = "voice" | "sms" | "email" | "slack" | "telegram" | "surface";

export type OwnerOutboxItemKind = "completed" | "blocked" | "failed" | "answer";

/**
 * `ready` — waiting to be delivered. `offered` — handed to a live phone call
 * (spoken or about to be). `heard` — the owner got it. `superseded` — replaced
 * by newer content for the same goal. `cancelled` — the goal was cancelled.
 */
export type OwnerOutboxItemState = "ready" | "offered" | "heard" | "superseded" | "cancelled";

export type OwnerOutboxAttemptOutcome =
  | "delivered"
  | "pending"
  /** The carrier rejected the SMS (Twilio `undelivered` / `failed`); detail has the error code. */
  | "undelivered"
  | "no_answer"
  | "busy"
  | "voicemail_left"
  | "hung_up_locked"
  | "gate_failed"
  | "not_heard"
  | "failed";

export type OwnerHeardEvidence =
  | "channel_delivered"
  /** SMS stayed `sent` (carrier took it, no delivery receipt) for the receipt timeout. */
  | "sms_sent"
  | "transcript_coverage"
  | "owner_reply"
  | "playback_complete"
  | "status_request"
  | "surface_consumed";

export type OwnerOutboxAttempt = {
  at: string;
  route: OwnerRoute;
  outcome: OwnerOutboxAttemptOutcome;
  providerId?: string;
  batchId?: string;
  detail?: string;
};

export type OwnerOutboxItem = {
  id: string;
  ownerKey: string;
  goalId?: string;
  jobId?: string;
  kind: OwnerOutboxItemKind;
  title: string;
  /** Owner-facing text (already formatted for the owner). */
  text: string;
  /** Hash of kind+text; the same content is never enqueued twice for a goal. */
  contentKey: string;
  /** Where the request came from — the default reply route and address. */
  origin: RealtimeGoalOrigin;
  createdAt: string;
  updatedAt: string;
  state: OwnerOutboxItemState;
  /** Owner said how they want this one ("don't call, text me"). */
  routeOverride?: { route: OwnerRoute; reason: string; at: string };
  /**
   * A callback that the outbox of tasks handed over (change owner-direct-channels, design
   * decision 5): one call only. When the call does not reach the owner, or cannot be placed now,
   * the item is cancelled, and the outbox of tasks takes the next channel.
   */
  singleTry?: boolean;
  attempts: OwnerOutboxAttempt[];
  /** After a failed send: do not retry before this. */
  retryAt?: string;
  /** Consecutive failed sends (drives retryAt backoff). */
  failures?: number;
  /** In-flight delivery claim; expires so a crash cannot strand the item. */
  lease?: { route: OwnerRoute; until: string; batchId?: string; providerId?: string };
  offered?: { at: string; via: OwnerRoute; callSid?: string };
  heard?: { at: string; via: OwnerRoute; evidence: OwnerHeardEvidence; callSid?: string };
  /** SMS accepted by Twilio, waiting for the delivery receipt (no other send meanwhile). */
  smsPending?: OwnerOutboxSmsPending;
  /** Fields of an item about a task (change owner-projects). An item with `task` has no goal. */
  task?: OwnerOutboxTaskFields;
};

/** The kind of a message that the box starts about a task (`enqueueOwnerMessage`). */
export type OwnerMessageKind = "result" | "question" | "failed" | "nudge" | "team" | "ack" | "answer";

/** What an outbox item about a task carries besides the fields of every item. */
export type OwnerOutboxTaskFields = {
  kind: OwnerMessageKind;
  taskId: string;
  project: string;
  /** Where the owner asked, as the task file has it. */
  origin: TaskOrigin | null;
  /** The channel that the owner asked for, for this message. */
  preferChannel?: OwnerChannel;
  teamSlug?: string;
  /** Shown in jChat while open: no route delivered it yet, or the owner is in jChat. */
  jchatVisible?: boolean;
  /** Why the item shows in jChat (`owner_in_jchat`, `no_route`, ...). */
  jchatReason?: string;
  /** The callback of the realtime-goal outbox that carries this item (callback yes). */
  handoff?: { brokerItemId: string; at: string };
};

/** A question or a nudge about a task: jChat shows it only while the task waits on the owner. */
export function isTaskQuestion(item: OwnerOutboxItem): boolean {
  return Boolean(item.task?.taskId) && (item.task?.kind === "question" || item.task?.kind === "nudge");
}

export type OwnerOutboxSmsPending = {
  /** Twilio message SID of each SMS part. */
  sids: string[];
  sentAt: string;
  /** Next Twilio status read. */
  checkAt: string;
  /** Where and what was texted (for the thread record once the SMS is heard). */
  address: RealtimeGoalOrigin;
  text: string;
};

/** Channel origin the owner last used, kept so a reply can go back to the same place. */
export type OwnerActivity = {
  channel: RealtimeGoalChannel;
  at: string;
  origin: RealtimeGoalOrigin;
};

export type OwnerPresence = {
  lastActivity?: OwnerActivity;
  /** Per text-capable channel: the owner's most recent activity there. */
  lastByChannel?: Partial<Record<RealtimeGoalChannel, OwnerActivity>>;
  /** Owner is on an unlocked phone call right now (lease renewed by the voice service). */
  activeCall?: { callSid: string; unlockedAt: string; leaseUntil: string };
  /** An outbound callback is ringing or live; no second one until it ends. */
  callInFlight?: {
    callSid: string;
    batchId: string;
    since: string;
    leaseUntil: string;
    itemIds: string[];
    ownerRequested?: boolean;
    /** How the call went, reported before Twilio's terminal status (voicemail, lockout). */
    outcome?: RealtimeGoalVoiceCallbackOutcome;
    /** The owner passed the passphrase on this call. */
    unlockedAt?: string;
  };
  /** Undelivered callbacks since the owner last made contact. */
  consecutiveMisses: number;
  backoffUntil?: string;
  lastMissAt?: string;
  /** Owner asked to be called ("call me back"); dial as soon as possible. */
  callRequestedAt?: string;
};

export type OwnerDeliveryPrefs = {
  /** After a missed callback, text the full result (owner decision 2026-09-26). */
  textResultAfterMissedCall: boolean;
  /** Outside call hours (but within civil hours), text instead of waiting to call. */
  textOutsideCallHours: boolean;
  /** Owner-wide override ("don't call me, text me") with an expiry. */
  defaultRoute?: { route: OwnerRoute; reason: string; at: string; until: string };
};

export type OwnerDeliveryState = {
  presence: OwnerPresence;
  prefs?: Partial<OwnerDeliveryPrefs>;
  /** When per-goal legacy deliveries were moved into the outbox. */
  migratedAt?: string;
};

/** Every realtime channel on a box belongs to its one owner. */
export const OWNER_KEY = "owner";
