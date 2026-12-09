/**
 * Writers of the owner message record for the chat surfaces that Joshu serves itself (change
 * owner-projects, task 5.3): an owner text by SMS, and owner messages and replies in jChat and the
 * AG-UI chat of jChat. They write only while switch JOSHU_OWNER_PROJECTS is on, and never throw.
 */
import { OwnerMessageRecord, type OwnerMessageInput } from "../messageRecord.js";
import { isOwnerProjectsEnabled } from "../../ownerTasks/switch.js";

export type RecordWriterDeps = {
  record?: Pick<OwnerMessageRecord, "append">;
  enabled?: () => boolean;
};

/** Append one message to the owner message record while the switch is on. */
export async function recordOwnerMessage(
  projectRoot: string,
  input: OwnerMessageInput,
  deps: RecordWriterDeps = {},
): Promise<boolean> {
  if (!(deps.enabled ?? isOwnerProjectsEnabled)()) return false;
  if (!String(input.text ?? "").trim()) return false;
  try {
    const record = deps.record ?? OwnerMessageRecord.forProject(projectRoot);
    return (await record.append(input)) !== null;
  } catch (error) {
    console.warn(`[owner-message-record] ${input.channel} ${input.direction} not written: ${(error as Error).message}`);
    return false;
  }
}

/** An owner message or a reply in jChat (the text chat and the AG-UI chat). */
export function recordJchatTurn(
  projectRoot: string,
  input: { sessionId: string; direction: "in" | "out"; text: string },
  deps: RecordWriterDeps = {},
): Promise<boolean> {
  return recordOwnerMessage(
    projectRoot,
    {
      channel: "jchat",
      direction: input.direction,
      chat: input.sessionId,
      text: input.text,
      ...(input.direction === "out" ? { delivered: true } : {}),
    },
    deps,
  );
}

/** An owner text that the Twilio webhook passed on to joshu_sms. */
export function recordOwnerSmsIn(
  projectRoot: string,
  input: { from: string; text: string },
  deps: RecordWriterDeps = {},
): Promise<boolean> {
  return recordOwnerMessage(projectRoot, { channel: "sms", direction: "in", chat: input.from, text: input.text }, deps);
}
