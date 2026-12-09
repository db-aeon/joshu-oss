/**
 * Approval requests of the action guard as owner prompts (change owner-prompt-store, task 4.1,
 * design.md, decision 6). The owner prompt store keeps the request; this module opens it and waits
 * for its end. The waiter is in the memory of the Joshu API, so a start of the Joshu API cancels each
 * open owner prompt of the action guard (OwnerPromptStore.start).
 */
import { ownerPromptStore } from "../ownerPrompts/store.js";
import type { OwnerPrompt } from "../ownerPrompts/types.js";
import { actionGuardStep } from "./approvalMessage.js";

/** The end of an approval request: the owner said yes or no, the time ran out, or the request was cancelled. */
export type PendingDecision = "approved" | "denied" | "timeout" | "cancelled";

/** True when the guarded write must not run. */
export function blocksWrite(decision: string): boolean {
  return decision === "denied" || decision === "timeout" || decision === "cancelled";
}

/** Open the owner prompt of an approval request. It goes by SMS on every channel choice. */
export async function openGuardPrompt(
  actionId: string,
  summary: Record<string, unknown>,
  timeoutMs: number,
  projectRoot = process.cwd(),
): Promise<OwnerPrompt> {
  const { prompt } = await ownerPromptStore(projectRoot).open({
    kind: "action_guard",
    origin: { channel: "other" },
    step: actionGuardStep(actionId, summary),
    requestLabel: "",
    choices: ["once", "deny"],
    route: "sms",
    expiresInMs: timeoutMs,
  });
  return prompt;
}

/** Cancel the owner prompt when the action guard stops waiting (for example, the SMS did not go out). */
export async function cancelGuardPrompt(id: number, projectRoot = process.cwd()): Promise<void> {
  await ownerPromptStore(projectRoot).cancel(id, "producer_stopped");
}

function decisionOf(prompt: OwnerPrompt): PendingDecision | null {
  switch (prompt.state) {
    case "approved":
      return "approved";
    case "denied":
      return "denied";
    case "expired":
      return "timeout";
    case "cancelled":
      return "cancelled";
    default:
      return null;
  }
}

/** Wait for the end of owner prompt `id`. A missing owner prompt counts as cancelled. */
export async function waitForGuardDecision(id: number, projectRoot = process.cwd()): Promise<PendingDecision> {
  const store = ownerPromptStore(projectRoot);
  for (;;) {
    const current = await store.get(id);
    if (!current) return "cancelled";
    const decision = decisionOf(current);
    if (decision) return decision;
    const untilExpiry = Date.parse(current.expiresAt) - Date.now();
    if (untilExpiry <= 0) {
      // The timer of the store ends it; a sweep here also works when the timer does not run (tests).
      await store.sweep();
      continue;
    }
    await store.wait(id, Math.min(untilExpiry + 10, 60_000));
  }
}
