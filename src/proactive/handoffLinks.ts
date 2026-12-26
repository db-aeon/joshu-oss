import { getHandoffRecord } from "../browserHandoff/store.js";
import type { ProactiveCandidate } from "./types.js";

/** Text that takes the place of the link of a browser handoff that is not pending. */
export const EXPIRED_LINK_TEXT = "[link expired]";

/** A link of a browser handoff (`buildHandoffUrl`): its path ends with `/handoff/<uuid>`. */
const HANDOFF_LINK_RE =
  /https?:\/\/[^\s<>"'()[\]]*\/handoff\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?:\?[^\s<>"'()[\]]*[\w=-])?/gi;

/**
 * Replace the link of each browser handoff that is not pending. The record decides, not the end
 * time in the link, because an open handoff page extends the end time of the record.
 */
function replaceExpiredLinks(projectRoot: string, text: string): string {
  return text.replace(HANDOFF_LINK_RE, (link, id: string) =>
    getHandoffRecord(projectRoot, id.toLowerCase())?.status === "pending" ? link : EXPIRED_LINK_TEXT,
  );
}

/**
 * The candidate that the compose of a nudge may see: without the link of a browser handoff that is
 * not pending. `linkExpired` is true when the open question had such a link.
 */
export function withoutExpiredHandoffLinks(
  projectRoot: string,
  candidate: ProactiveCandidate,
): { candidate: ProactiveCandidate; linkExpired: boolean } {
  const blockReason = candidate.blockReason && replaceExpiredLinks(projectRoot, candidate.blockReason);
  return {
    candidate: {
      ...candidate,
      title: replaceExpiredLinks(projectRoot, candidate.title),
      blockReason,
      ...(candidate.body ? { body: replaceExpiredLinks(projectRoot, candidate.body) } : {}),
    },
    linkExpired: blockReason !== candidate.blockReason,
  };
}
