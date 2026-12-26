/**
 * One owner-OK question for one matter (spec mail-agent-authorization, change
 * one-owner-question-per-matter). The same request can reach the box on more than one mail thread:
 * the sender sends it twice, or the owner Gmail copy and the companion copy both arrive. Each thread
 * gets its own ingress task, and the workers run at the same time. The mail track knows that the
 * threads are one matter, so the claim reads the track and not only the thread.
 *
 * The send route takes the claim right before it sends, and releases it after it wrote the outsider
 * send record. A claim lives only in memory: one Joshu API process sends all mail of the companion,
 * and a claim on disk would block the question for good after a crash between claim and send.
 */
import { callKanbanBridge, type KanbanBridgeCall } from "../hermesKanbanBridge.js";
import { listKanbanBoardSlugs } from "../proactive/boards.js";
import { resolveOutboundMailAuthorization } from "./agentAuthorization.js";
import { findOpenMailTracksByThreadOnBoards, threadIdsInTaskBody } from "./mailCron.js";
import {
  ownerOkQuestionSent,
  readOutsiderSendRecord,
  type OwnerOkQuestionLine,
} from "./outsiderSendRecord.js";

export const OWNER_OK_ALREADY_SENT = "owner_ok_question_already_sent";

/**
 * An open question on another thread of the matter stops a new question for this long. After that,
 * a new email about the matter may ask again, so an old question never silences a track for good.
 */
export const OWNER_OK_MATTER_WINDOW_MS = 24 * 60 * 60 * 1000;

export type OwnerOkQuestionClaim =
  | { claimed: false; reason: typeof OWNER_OK_ALREADY_SENT }
  | { claimed: true; matterThreadIds: string[]; release: () => void };

export type OwnerOkClaimDeps = { bridge?: KanbanBridgeCall; boards?: string[]; now?: () => number };

/** A Kanban lookup that takes longer does not hold back the question, nor the claims behind it. */
const TRACK_LOOKUP_TIMEOUT_MS = 15_000;

/** Threads of the questions that are being sent now. */
const inFlight = new Set<string[]>();
let queue: Promise<unknown> = Promise.resolve();

const overlaps = (a: string[], b: string[]): boolean => a.some((id) => b.includes(id));

/** The thread, and each other thread of the open mail tracks that hold the thread. */
async function matterThreads(threadId: string, deps: OwnerOkClaimDeps): Promise<string[]> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const tracks = await Promise.race([
      findOpenMailTracksByThreadOnBoards(
        threadId,
        deps.boards ?? listKanbanBoardSlugs(),
        deps.bridge ?? callKanbanBridge,
      ),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), TRACK_LOOKUP_TIMEOUT_MS);
      }),
    ]);
    return [...new Set([threadId, ...tracks.flatMap((t) => threadIdsInTaskBody(t.body ?? ""))])];
  } catch (err) {
    // Without the tracks the rule "one question for each thread" still holds.
    console.warn(`[owner-ok] track lookup thread=${threadId}: ${(err as Error).message}`);
    return [threadId];
  } finally {
    clearTimeout(timer);
  }
}

/** True when the owner did not settle the question yet: the thread of the question is not authorized. */
async function questionOpen(
  question: OwnerOkQuestionLine,
  filesRoot: string,
  projectRoot: string,
): Promise<boolean> {
  if (!question.source_path) return true;
  const auth = await resolveOutboundMailAuthorization({
    filesRoot,
    projectRoot,
    sourcePath: question.source_path,
  });
  return !auth?.agent_authorized;
}

async function claim(
  input: { filesRoot: string; projectRoot: string; threadId: string },
  deps: OwnerOkClaimDeps,
): Promise<OwnerOkQuestionClaim> {
  const { filesRoot, projectRoot, threadId } = input;
  const refused = { claimed: false, reason: OWNER_OK_ALREADY_SENT } as const;
  const threads = await matterThreads(threadId, deps);
  // Claims run one after the other, so no new claim starts during the checks below. A send that is
  // in flight has no line in the record yet, so read both in one step.
  for (const other of inFlight) if (overlaps(other, threads)) return refused;
  const record = readOutsiderSendRecord(filesRoot);
  if (ownerOkQuestionSent(record, threadId)) return refused;
  const since = (deps.now?.() ?? Date.now()) - OWNER_OK_MATTER_WINDOW_MS;
  for (const question of record.ownerOkQuestions) {
    // The question holds the threads that its track had then; the track can have more threads now.
    if (!question.matter_thread_ids || !overlaps(question.matter_thread_ids, threads)) continue;
    if (Date.parse(question.at) < since) continue;
    if (await questionOpen(question, filesRoot, projectRoot)) return refused;
  }
  inFlight.add(threads);
  return { claimed: true, matterThreadIds: threads, release: () => void inFlight.delete(threads) };
}

/**
 * Claim the owner-OK question of the matter of a thread. Claims run one after the other, so two
 * workers that ask at the same time get one claim.
 */
export function claimOwnerOkQuestion(
  input: { filesRoot: string; projectRoot: string; threadId: string },
  deps: OwnerOkClaimDeps = {},
): Promise<OwnerOkQuestionClaim> {
  const result = queue.then(() => claim(input, deps));
  queue = result.catch(() => undefined);
  return result;
}
