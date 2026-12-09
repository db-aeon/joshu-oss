/**
 * The owner outbox as the nudge and the team messages use it (change owner-projects, task 6.4).
 * While switch JOSHU_OWNER_PROJECTS is on, a nudge and a team message go through the owner outbox
 * and not through `sendOwnerText`. The outbox module is loaded on first use, so the old paths
 * load nothing new while the switch is off. Tests pass a fake with `setOwnerOutboxForTests`.
 */
import { isOwnerProjectsEnabled } from "../ownerTasks/switch.js";
import type { OwnerChannel, TaskOrigin } from "../ownerTasks/types.js";
import { OwnerMessageRecord, latestWrittenOwnerChannel } from "../ownerChannel/messageRecord.js";
import { ownerTextChannelFor } from "../ownerTextChannel.js";

export type OwnerOutboxInput = {
  kind: "result" | "question" | "failed" | "nudge" | "team" | "ack" | "answer";
  title: string;
  text: string;
  taskId?: string;
  project?: string;
  origin?: TaskOrigin | null;
  preferChannel?: OwnerChannel;
  teamSlug?: string;
};

export type OwnerOutboxResult = { ok: boolean; itemId?: string; error?: string };

export type EnqueueOwnerMessage = (projectRoot: string, input: OwnerOutboxInput) => Promise<OwnerOutboxResult>;

/** Optional export of the outbox module: the channel that it would use for an item now. */
type PreviewOwnerRoute = (projectRoot: string, input: OwnerOutboxInput) => Promise<OwnerChannel | null> | OwnerChannel | null;

type OutboxModule = { enqueueOwnerMessage?: EnqueueOwnerMessage; previewOwnerRoute?: PreviewOwnerRoute };

// A path in a variable, so that the type check does not need the module of agent OUTBOX.
const OUTBOX_MODULE = "../ownerChannel/outbox/index.js";

let fakeEnqueue: EnqueueOwnerMessage | null = null;
let fakePreview: PreviewOwnerRoute | null = null;

/** Tests: replace the owner outbox (null puts the real one back). */
export function setOwnerOutboxForTests(enqueue: EnqueueOwnerMessage | null, preview: PreviewOwnerRoute | null = null): void {
  fakeEnqueue = enqueue;
  fakePreview = preview;
}

async function loadOutbox(): Promise<OutboxModule> {
  try {
    return (await import(OUTBOX_MODULE)) as OutboxModule;
  } catch (error) {
    console.warn(`[owner-outbox] module not loaded: ${(error as Error).message}`);
    return {};
  }
}

/** True while the nudges and the team messages go through the owner outbox. */
export function ownerMessagesUseOutbox(): boolean {
  return isOwnerProjectsEnabled();
}

/** Hand one message to the owner outbox, which routes it, sends it, and records it. */
export async function enqueueOwnerMessage(projectRoot: string, input: OwnerOutboxInput): Promise<OwnerOutboxResult> {
  if (fakeEnqueue) return fakeEnqueue(projectRoot, input);
  const mod = await loadOutbox();
  if (typeof mod.enqueueOwnerMessage !== "function") return { ok: false, error: "owner_outbox_unavailable" };
  try {
    return await mod.enqueueOwnerMessage(projectRoot, input);
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

/**
 * The channel that the owner outbox will likely use for an item now, so the compose can ask for an
 * SMS, an email, or a chat message (spec owner-nudge, "The compose names the channel"). The outbox
 * module answers when it exports `previewOwnerRoute`. Otherwise: the channel that the owner wrote
 * on last in the past 14 days (the last rule of the outbox route), else the owner text channel.
 */
export async function previewOwnerOutboxChannel(projectRoot: string, input: OwnerOutboxInput): Promise<OwnerChannel | null> {
  if (fakePreview) return fakePreview(projectRoot, input);
  if (!fakeEnqueue) {
    const mod = await loadOutbox();
    if (typeof mod.previewOwnerRoute === "function") {
      try {
        const routed = await mod.previewOwnerRoute(projectRoot, input);
        if (routed) return routed;
      } catch (error) {
        console.warn(`[owner-outbox] route preview failed: ${(error as Error).message}`);
      }
    }
  }
  const latest = latestWrittenOwnerChannel(await OwnerMessageRecord.forProject(projectRoot).recent(200).catch(() => []));
  if (latest) return latest.channel;
  return ownerTextChannelFor(projectRoot);
}
