import fs from "node:fs";
import path from "node:path";

import type { HermesApiRunner, HermesChatMessage } from "../hermesApi.js";
import { hermesSoulFilePath } from "../hermesSoulFile.js";
import { resolveJoshuIdentity } from "../joshuIdentity.js";
import { readAgentProfile } from "../nylas/profile.js";
import { buildOwnerTimeSystemMessage } from "../ownerLocalTime.js";
import { smsModelReplyPlaintext } from "../smsModelReplyPlaintext.js";
import { isOnboardingKanbanBody, parseOnboardingPromptIdFromBody } from "../onboarding/promptState.js";
import { smsHermesAbortSignal } from "../twilioSmsConfig.js";
import type { FeedbackKeyword } from "./feedback.js";
import type { ProactiveCandidate } from "./types.js";

export type ProactiveComposeKind = "nudge" | "stale_review" | "feedback_ack" | "reply_ack";

export type ProactiveComposeInput = {
  kind: ProactiveComposeKind;
  projectRoot?: string;
  candidate?: ProactiveCandidate;
  feedbackKeyword?: FeedbackKeyword;
  ownerReplySnippet?: string;
  dailyCap?: number;
  /**
   * The owner text channel that the message goes out on (ownerTextChannelFor).
   * Default "sms": the acknowledgements answer an SMS from the owner.
   * "chat" is a Slack, Telegram, or jChat message of the owner outbox (switch JOSHU_OWNER_PROJECTS).
   */
  channel?: "sms" | "email" | "chat";
  /**
   * Switch JOSHU_OWNER_PROJECTS is on (change owner-projects, spec owner-nudge): the nudge goes
   * through the owner outbox, has no reference line, and names no reply word.
   */
  ownerProjects?: boolean;
};

/** Words of the compose for each channel. */
function mediumOf(channel: ProactiveComposeInput["channel"]): string {
  if (channel === "email") return "email";
  if (channel === "chat") return "chat message";
  return "SMS";
}

/** A reference line `Ref: pj/<task id>` of the old nudge reply path. */
const REF_LINE_RE = /^[ \t]*Ref:[ \t]*pj\/\S*[ \t]*$/gim;

/** Remove each reference line that the model wrote anyway (switch JOSHU_OWNER_PROJECTS on). */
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

export function buildComposeUserPrompt(input: ProactiveComposeInput): string {
  const identity = resolveJoshuIdentity(input.projectRoot ?? process.cwd());
  const profile = readAgentProfile(input.projectRoot);
  const owner = profile?.ownerName?.trim() || identity.owner.displayName || "the owner";
  const c = input.candidate;
  const channel = input.channel ?? "sms";
  const medium = mediumOf(channel);

  if (input.ownerProjects && (input.kind === "nudge" || input.kind === "stale_review")) {
    return buildOwnerTaskNudgePrompt(input, owner, medium);
  }

  const lines = [
    `Compose an outbound ${medium} to the box owner for proactive Joshu.`,
    `Compose kind: ${input.kind}`,
    `Owner first name or display: ${owner}`,
    "Rules: first person as the companion (SOUL.md voice), warm and natural, plain text only, no markdown, no Kanban board slugs.",
    channel === "email"
      ? "This goes by email, not SMS. Do not ask the owner to reply MORE, LESS, or USEFUL: those words work only by SMS."
      : "Weave feedback naturally when kind is nudge or stale_review (MORE/LESS/USEFUL — not a rigid footer).",
    "Include 1–2 specific suggested follow-ups for the task when kind is nudge or stale_review.",
    `Keep the ${medium} to about 2–4 sentences unless stale_review needs one more.`,
  ];

  if (c) {
    lines.push(`Task title: ${c.title}`);
    lines.push(`Block reason: ${c.blockReason ?? "waiting on owner"}`);
    if (c.body?.trim()) {
      lines.push(`Task context (trimmed): ${c.body.trim().slice(0, 400)}`);
    }
    if (c.board === "ea-onboarding" || isOnboardingKanbanBody(c.body)) {
      const promptId = parseOnboardingPromptIdFromBody(c.body);
      lines.push(
        "This is a setup checklist item (onboarding), not mail or scheduling work.",
      );
      if (promptId === "owner-mobile-sms") {
        lines.push(
          channel === "sms"
            ? "Ask the owner to confirm or add their mobile in the Telephone app or Welcome profile if needed."
            : "The owner has no mobile on file yet. Ask them to add their mobile in the Telephone app or Welcome (Schedule & email) so you can reach them by SMS for approvals and updates.",
        );
      } else if (promptId === "connect-work-gmail") {
        lines.push(
          "Ask them to open Connectors and connect work Gmail + calendar.",
        );
      }
    }
    lines.push(`Append final line exactly: Ref: pj/${c.taskId}`);
  }

  if (input.kind === "feedback_ack" && input.feedbackKeyword) {
    lines.push(`Owner sent feedback keyword: ${input.feedbackKeyword}`);
    if (input.dailyCap !== undefined) {
      lines.push(`New daily nudge cap after apply: ${input.dailyCap}`);
    }
    lines.push("Reply in one short warm sentence acknowledging the preference change.");
  }

  if (input.kind === "reply_ack") {
    lines.push("Owner replied to a proactive nudge; their task is being picked up by a worker.");
    if (input.ownerReplySnippet?.trim()) {
      lines.push(`Owner said: ${input.ownerReplySnippet.trim().slice(0, 200)}`);
    }
    lines.push("One short warm confirmation — no Ref line needed.");
  }

  if (input.kind === "stale_review" && c) {
    lines.push(
      "This card may be stale (old dates). Ask if owner wants it closed. Mention DONE to close or KEEP to leave blocked.",
    );
    lines.push(`Append final line exactly: Ref: pj/${c.taskId}`);
  }


  lines.push(`Output ONLY the ${medium} body text.`);
  return lines.join("\n");
}

/**
 * Compose prompt of a nudge while switch JOSHU_OWNER_PROJECTS is on (spec owner-nudge): one open
 * question of one task, on the channel that the owner outbox uses, with no reference line and no
 * reply word. The owner answers in their own words on any channel.
 */
function buildOwnerTaskNudgePrompt(input: ProactiveComposeInput, owner: string, medium: string): string {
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
  if (c) {
    lines.push(`Task title: ${c.title}`);
    if (c.projectName || c.projectSlug) lines.push(`Project: ${c.projectName || c.projectSlug}`);
    lines.push(`Open question: ${c.blockReason ?? "the task waits on the owner"}`);
    if (c.body?.trim()) lines.push(`Task context (trimmed): ${c.body.trim().slice(0, 400)}`);
  }
  lines.push(`Output ONLY the ${medium} body text.`);
  return lines.join("\n");
}

function ensureRefLine(text: string, taskId: string | undefined): string {
  if (!taskId) return text.trim();
  const ref = `Ref: pj/${taskId}`;
  if (new RegExp(`Ref:\\s*pj/${taskId}`, "i").test(text)) return text.trim();
  return `${text.trim()}\n${ref}`;
}

/** Deterministic cadence hint — Hermes compose often omits MORE/LESS/USEFUL. SMS only. */
export const PROACTIVE_CADENCE_HINT =
  "Reply MORE for more check-ins, LESS for once a day, or USEFUL if this helped.";

export function ensureCadenceHintLine(
  text: string,
  kind: ProactiveComposeKind,
  channel: "sms" | "email" | "chat" = "sms",
): string {
  if (kind !== "nudge" && kind !== "stale_review") return text.trim();
  if (channel !== "sms") return text.trim();
  const trimmed = text.trim();
  if (/\bMORE\b/i.test(trimmed) && /\bLESS\b/i.test(trimmed)) return trimmed;

  const refIdx = trimmed.search(/\nRef:\s*pj\/t_/i);
  if (refIdx >= 0) {
    const before = trimmed.slice(0, refIdx).trimEnd();
    const after = trimmed.slice(refIdx).trimStart();
    return `${before}\n${PROACTIVE_CADENCE_HINT}\n${after}`;
  }
  return `${trimmed}\n${PROACTIVE_CADENCE_HINT}`;
}

function fallbackCompose(input: ProactiveComposeInput): string {
  const identity = resolveJoshuIdentity(input.projectRoot ?? process.cwd());
  const profile = readAgentProfile(input.projectRoot);
  const owner = profile?.ownerName?.trim() || identity.owner.displayName || "there";
  const c = input.candidate;

  if (input.kind === "feedback_ack" && input.feedbackKeyword) {
    switch (input.feedbackKeyword) {
      case "MORE":
        return `Got it, ${owner} — I'll check in a bit more often (up to ${input.dailyCap ?? 2}/day).`;
      case "LESS":
        return `Understood — I'll stick to one nudge a day unless you ask otherwise.`;
      case "USEFUL":
        return `Thanks, ${owner} — glad that helped.`;
      case "NOT_USEFUL":
        return `Sorry that wasn't useful — I'll keep it to once a day unless you say MORE.`;
      default:
        return `Noted, ${owner}.`;
    }
  }

  if (input.kind === "reply_ack") {
    return `On it, ${owner} — I'll update that task now.`;
  }

  if (c && input.ownerProjects && (input.kind === "nudge" || input.kind === "stale_review")) {
    const title = c.title.length > 80 ? `${c.title.slice(0, 77)}…` : c.title;
    const question = c.blockReason?.trim();
    return question
      ? `Hi ${owner}, a quick one about "${title}": ${question}`
      : `Hi ${owner}, "${title}" waits on you. What would you like me to do?`;
  }

  if (c) {
    const title = c.title.length > 80 ? `${c.title.slice(0, 77)}…` : c.title;
    const base =
      input.kind === "stale_review"
        ? `Hey ${owner} — "${title}" might be done. Reply DONE to close it or KEEP if it's still live.`
        : `Hey ${owner} — quick one on "${title}". I'm blocked and need your call. Reply here with what you want me to do.`;
    let out = ensureRefLine(base, c.taskId);
    out = ensureCadenceHintLine(out, input.kind, input.channel);
    return out;
  }

  return `Let me know if you need anything, ${owner}.`;
}

/**
 * A new Hermes session for each compose. A shared session (one each day) gave
 * the model every earlier compose of the day as history, so retries stacked up
 * ("you've heard it before") and each turn cost more tokens.
 */
export function proactiveComposeSessionKey(input: ProactiveComposeInput, now = new Date()): string {
  const task = input.candidate?.taskId ?? "none";
  return `proactive:compose:${input.kind}:${task}:${now.toISOString()}`;
}

async function composeViaHermes(runner: HermesApiRunner, input: ProactiveComposeInput): Promise<string> {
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

  const plain = smsModelReplyPlaintext(finalText);
  if (!plain) throw new Error("empty_compose_response");
  let out = plain;
  if (input.ownerProjects) return stripRefLines(out);
  if (
    input.candidate?.taskId &&
    (input.kind === "nudge" || input.kind === "stale_review")
  ) {
    out = ensureRefLine(out, input.candidate.taskId);
    out = ensureCadenceHintLine(out, input.kind, input.channel);
  }
  return out;
}

/** Owner-facing proactive text — Hermes + SOUL.md when available, warm fallback otherwise. */
export async function composeProactiveMessage(input: ProactiveComposeInput): Promise<string> {
  try {
    if (hermesRunner) {
      return await composeViaHermes(hermesRunner, input);
    }
  } catch (err) {
    console.warn("[proactive-compose] Hermes compose failed:", (err as Error).message);
  }
  return fallbackCompose(input);
}

/** Short email subject from nudge body or task title. */
export function proactiveEmailSubject(candidate: ProactiveCandidate, body: string): string {
  const firstLine = body.split("\n").find((l) => l.trim() && !/^Ref:\s*pj\//i.test(l))?.trim();
  if (firstLine && firstLine.length <= 90) return firstLine;
  const title = candidate.title.length > 70 ? `${candidate.title.slice(0, 67)}…` : candidate.title;
  return `Quick one — ${title}`;
}
