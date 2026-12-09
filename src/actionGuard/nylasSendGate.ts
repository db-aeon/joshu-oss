import type { Request } from "express";
import { isJmailOwnerClient } from "./agentRestGate.js";
import { awaitOwnerApproval, buildNylasSendSummary } from "./gate.js";
import { blocksWrite } from "./pending.js";
import { isActionGuardEnabled } from "./policy.js";
import { stubNylasSendResponse } from "./stubs.js";
import { applySchedulingSendFollowup } from "../ea/schedulingSendFollowup.js";

/** @deprecated Use isJmailOwnerClient */
export const isJmailOwnerSend = isJmailOwnerClient;

export type NylasSendGateResult =
  | { allowed: true }
  | { allowed: false; stub: Record<string, unknown> }
  | { allowed: false; unavailable: { code: string; message: string } };

/** Owner approval gate for agent Nylas sends (REST layer — closes execute_code bypass). */
export async function gateNylasSendRequest(
  req: Request,
  body: Record<string, unknown>,
  projectRoot: string,
): Promise<NylasSendGateResult> {
  if (isJmailOwnerSend(req)) {
    return { allowed: true };
  }

  if (!isActionGuardEnabled(projectRoot)) {
    return { allowed: true };
  }

  const summary = buildNylasSendSummary(body);
  const result = await awaitOwnerApproval({ actionId: "nylas_send_message", summary }, projectRoot);

  if (result.decision === "unavailable") {
    // Fire-and-forget Kanban rewrite when meeting workers passed kanbanTaskId.
    void applySchedulingSendFollowup({
      projectRoot,
      body,
      outcome: {
        kind: "unavailable",
        code: result.unavailableCode,
        message: result.unavailableReason,
      },
    });
    return {
      allowed: false,
      unavailable: {
        code: result.unavailableCode ?? "action_guard_unavailable",
        message: result.unavailableReason ?? "Action guard is unavailable",
      },
    };
  }
  if (blocksWrite(result.decision)) {
    void applySchedulingSendFollowup({
      projectRoot,
      body,
      outcome: { kind: result.decision === "denied" ? "denied" : "timeout" },
    });
    return { allowed: false, stub: stubNylasSendResponse(body, projectRoot) };
  }
  return { allowed: true };
}
