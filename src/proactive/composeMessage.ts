import fs from "node:fs";
import path from "node:path";

import type { HermesApiRunner, HermesChatMessage } from "../hermesApi.js";
import { hermesSoulFilePath } from "../hermesSoulFile.js";
import { resolveJoshuIdentity } from "../joshuIdentity.js";
import { readAgentProfile } from "../nylas/profile.js";
import { buildOwnerTimeSystemMessage } from "../ownerLocalTime.js";
import { smsModelReplyPlaintext } from "../smsModelReplyPlaintext.js";
import { smsHermesAbortSignal } from "../twilioSmsConfig.js";
import type { ProactiveCandidate } from "./types.js";

export type ProactiveComposeInput = {
  projectRoot?: string;
  candidate: ProactiveCandidate;
  /**
   * The channel that the owner outbox will use. Default "sms". "chat" is a Slack, Telegram, or
   * jChat message.
   */
  channel?: "sms" | "email" | "chat";
  /** The open question had the link of a browser handoff that is not pending (handoffLinks.ts). */
  linkExpired?: boolean;
};

/** A message, or a declined nudge with the reason of the model (openspec/glossary.md). */
export type ProactiveNudgeCompose = { text: string } | { declined: string };

/** The word that the model answers with to decline a nudge. */
const DECLINE_WORD = "NO_NUDGE";

/** Prompt lines about an expired link and about an event that is over. */
function nudgeRuleLines(input: ProactiveComposeInput): string[] {
  const lines: string[] = [];
  if (input.linkExpired) {
    lines.push(
      "The link in the question has expired, so the message has no link. Say that the link expired, and ask the owner to write back when they are ready, so that you can send a new link. Do not say until when the old link worked.",
    );
  }
  lines.push(
    `First compare the dates in the task with the current time of the owner. If the question is only about an event that is already over, and the owner has nothing left to decide or do about it, do not write a message. Answer with one line: ${DECLINE_WORD}: <short reason>`,
    "In every other case, write the message. A deadline that passed while the work is still open needs the message. A date in the task title is often only the date of an old email or meeting, and does not mean that the question is over.",
  );
  return lines;
}

/**
 * The reason when the model declined the nudge, else null. The word anywhere in the answer counts,
 * so that it never goes out to the owner.
 */
function declinedReason(text: string): string | null {
  const match = new RegExp(`${DECLINE_WORD}\\W*([^\\n]*)`).exec(text);
  return match ? match[1]!.trim() || "no reason given" : null;
}

/** Words of the compose for each channel. */
function mediumOf(channel: ProactiveComposeInput["channel"]): string {
  if (channel === "email") return "email";
  if (channel === "chat") return "chat message";
  return "SMS";
}

/** A reference line `Ref: pj/<task id>` of the old nudge reply path. */
const REF_LINE_RE = /^[ \t]*Ref:[ \t]*pj\/\S*[ \t]*$/gim;

/** Remove each reference line that the model wrote anyway. */
export function stripRefLines(text: string): string {
  return text.replace(REF_LINE_RE, "").replace(/\n{3,}/g, "\n\n").trim();
}

let hermesRunner: HermesApiRunner | null = null;

/** Wire Hermes runner from server bootstrap (inherits SOUL.md on chat). */
export function setProactiveHermesRunner(runner: HermesApiRunner): void {
  hermesRunner = runner;
}

export function getProactiveHermesRunner(): HermesApiRunner | null {
  return hermesRunner;
}

function readSoulSnippet(maxChars = 800): string {
  try {
    const file = hermesSoulFilePath();
    if (!fs.existsSync(file)) return "";
    return fs.readFileSync(file, "utf8").trim().slice(0, maxChars);
  } catch {
    return "";
  }
}

function readHighLevelSnippet(projectRoot: string, maxChars = 600): string {
  const file = path.join(projectRoot, "templates", "joshu-info", "highlevel-info.md");
  if (!fs.existsSync(file)) return "";
  try {
    return fs.readFileSync(file, "utf8").replace(/\s+/g, " ").trim().slice(0, maxChars);
  } catch {
    return "";
  }
}

/**
 * Compose prompt of a nudge (spec owner-nudge): one open question of one task, on the channel that
 * the owner outbox uses, with no reference line and no reply word. The owner answers in their own
 * words on any channel.
 */
export function buildComposeUserPrompt(input: ProactiveComposeInput): string {
  const identity = resolveJoshuIdentity(input.projectRoot ?? process.cwd());
  const profile = readAgentProfile(input.projectRoot);
  const owner = profile?.ownerName?.trim() || identity.owner.displayName || "the owner";
  const medium = mediumOf(input.channel);
  const c = input.candidate;
  const lines = [
    `Compose an outbound ${medium} to the box owner: a short reminder about one open question.`,
    "Compose kind: nudge",
    `Owner first name or display: ${owner}`,
    "Rules: first person as the companion (SOUL.md voice), warm and natural, plain text only, no markdown, no Kanban board slugs, no task ids.",
    "Ask the one open question in plain words, so the owner can answer it in a few words.",
    "Do not add a reference line. Do not ask the owner to reply with a fixed word (such as MORE, LESS, USEFUL, DONE, CLOSE, or KEEP): the owner answers in their own words, on any channel.",
    `Keep the ${medium} to about 2 to 3 sentences.`,
  ];
  if (input.channel === "email") lines.push("This goes by email: write the email body text only, without a subject line.");
  lines.push(`Task title: ${c.title}`);
  if (c.projectName || c.projectSlug) lines.push(`Project: ${c.projectName || c.projectSlug}`);
  lines.push(`Open question: ${c.blockReason ?? "the task waits on the owner"}`);
  lines.push(...nudgeRuleLines(input));
  lines.push(`Output ONLY the ${medium} body text.`);
  return lines.join("\n");
}

function fallbackCompose(input: ProactiveComposeInput): string {
  const identity = resolveJoshuIdentity(input.projectRoot ?? process.cwd());
  const profile = readAgentProfile(input.projectRoot);
  const owner = profile?.ownerName?.trim() || identity.owner.displayName || "there";
  const c = input.candidate;
  const title = c.title.length > 80 ? `${c.title.slice(0, 77)}…` : c.title;
  // The question itself can still name the old link or its end time.
  if (input.linkExpired) {
    return `Hi ${owner}, "${title}" waits on you, and the link that I sent for it has expired. Write me when you are ready, and I'll send a new one.`;
  }
  const question = c.blockReason?.trim();
  return question
    ? `Hi ${owner}, a quick one about "${title}": ${question}`
    : `Hi ${owner}, "${title}" waits on you. What would you like me to do?`;
}

/**
 * A new Hermes session for each compose. A shared session (one each day) gave
 * the model every earlier compose of the day as history, so retries stacked up
 * ("you've heard it before") and each turn cost more tokens.
 */
export function proactiveComposeSessionKey(input: ProactiveComposeInput, now = new Date()): string {
  return `proactive:compose:nudge:${input.candidate.taskId}:${now.toISOString()}`;
}

async function composeViaHermes(runner: HermesApiRunner, input: ProactiveComposeInput): Promise<ProactiveNudgeCompose> {
  const projectRoot = input.projectRoot ?? process.cwd();
  await runner.ensureGatewayReady();

  const soul = readSoulSnippet();
  const highLevel = readHighLevelSnippet(projectRoot);
  const medium = mediumOf(input.channel);
  const systemParts = [
    `You compose outbound owner ${medium} for proactive Joshu. Use your SOUL.md personality — not a system alert.`,
    "Plain text only. No markdown. No board slugs.",
  ];
  if (soul) systemParts.push(`Persona reminder (SOUL): ${soul}`);
  if (highLevel) systemParts.push(`Context: ${highLevel}`);

  const sessionKey = proactiveComposeSessionKey(input);
  const messages: HermesChatMessage[] = [
    buildOwnerTimeSystemMessage(projectRoot),
    { role: "system", content: systemParts.join("\n\n") },
    { role: "user", content: buildComposeUserPrompt(input) },
  ];

  const { finalText } = await runner.streamHermesChat(
    {
      sessionId: sessionKey,
      sessionKey,
      messages,
      signal: smsHermesAbortSignal(),
    },
    {},
  );

  const declined = declinedReason(finalText);
  if (declined) return { declined };
  const plain = smsModelReplyPlaintext(finalText);
  if (!plain) throw new Error("empty_compose_response");
  return { text: stripRefLines(plain) };
}

/** A nudge: Hermes + SOUL.md when available, a fixed text otherwise. The model can decline it. */
export async function composeProactiveNudge(input: ProactiveComposeInput): Promise<ProactiveNudgeCompose> {
  try {
    if (hermesRunner) {
      return await composeViaHermes(hermesRunner, input);
    }
  } catch (err) {
    console.warn("[proactive-compose] Hermes compose failed:", (err as Error).message);
  }
  return { text: fallbackCompose(input) };
}
