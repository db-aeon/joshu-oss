import { ownerPromptMessage } from "../ownerPrompts/text.js";
import type { OwnerPrompt } from "../ownerPrompts/types.js";

function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Human-readable To/CC/BCC line (arrays, objects, or RFC-style strings). */
export function formatRecipientField(value: unknown): string {
  if (value == null || value === "") return "";

  const parts: string[] = [];
  const push = (email: string, name?: string) => {
    const addr = email.trim();
    if (!addr) return;
    const label = name?.trim();
    parts.push(label ? `${label} <${addr}>` : addr);
  };

  const items: unknown[] =
    typeof value === "string"
      ? value.split(/[,;]/).map((s) => s.trim()).filter(Boolean)
      : Array.isArray(value)
        ? value
        : [value];

  for (const item of items) {
    if (typeof item === "string") {
      push(item);
      continue;
    }
    if (item && typeof item === "object") {
      const row = item as { email?: unknown; name?: unknown };
      const email = readString(row.email);
      if (email) push(email, readString(row.name) || undefined);
    }
  }
  return parts.join(", ");
}

function shortText(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * The step of an approval request of the action guard in plain words, for the owner prompt
 * (change owner-prompt-store, task 4.1). The details of approvalDetails follow it in the SMS.
 */
export function actionGuardStep(actionId: string, summary: Record<string, unknown>): string {
  const to = formatRecipientField(summary.to);
  const subject = readString(summary.subject);
  if (actionId === "nylas_send_message" || /^composio:GMAIL_/i.test(actionId)) {
    const parts = [`Send an email${to ? ` to ${to}` : ""}`];
    if (subject) parts.push(`with the subject "${shortText(subject, 80)}"`);
    return parts.join(" ");
  }
  if (actionId.startsWith("composio:")) {
    const tool = readString(summary.tool) || actionId.slice("composio:".length);
    const channel = readString(summary.channel);
    return `Run ${tool}${to ? ` for ${to}` : ""}${channel ? ` in ${channel}` : ""}`;
  }
  if (actionId.startsWith("browser:")) {
    const action = readString(summary.action) || actionId.slice("browser:".length);
    const url = readString(summary.url);
    return `Browser ${action}${url ? ` on ${url}` : ""}`;
  }
  const note = readString(summary.note);
  if (actionId.endsWith(":test")) return note ? `Test approval: ${note}` : "Test approval";
  return `Run ${actionId}`;
}

/** The detail lines of an approval request of the action guard: recipients, subject, and the full body. */
export function approvalDetails(actionId: string, summary: Record<string, unknown>): string[] {
  const lines: string[] = [];
  const tool = readString(summary.tool);
  const url = readString(summary.url);
  const ref = readString(summary.ref);
  const key = readString(summary.key);
  const channel = readString(summary.channel);
  const repo = readString(summary.repo);
  const action = readString(summary.action);

  // The step already names the tool of a Composio action, and the recipient and the subject of an email.
  const email = actionId === "nylas_send_message" || /^composio:GMAIL_/i.test(actionId);
  if (tool && !actionId.startsWith("composio:")) lines.push(`Tool: ${tool}`);
  if (action) lines.push(`Browser: ${action}`);
  if (url) lines.push(`URL: ${url}`);
  if (ref) lines.push(`Element: ${ref}`);
  if (key) lines.push(`Key: ${key}`);
  if (channel) lines.push(`Channel: ${channel}`);
  if (repo) lines.push(`Repo: ${repo}`);

  const to = formatRecipientField(summary.to);
  const cc = formatRecipientField(summary.cc);
  const bcc = formatRecipientField(summary.bcc);
  const subject = summary.subject;
  const body =
    summary.body ?? summary.bodyPreview ?? summary.argsPreview ?? summary.expressionPreview;
  const textPreview = summary.text;

  if (to && !email) lines.push(`To: ${to}`);
  if (cc) lines.push(`CC: ${cc}`);
  if (bcc) lines.push(`BCC: ${bcc}`);
  // The step shortens a subject over 80 characters, so the full subject follows then.
  if (subject && (!email || String(subject).trim().length > 80)) lines.push(`Subject: ${String(subject)}`);
  if (textPreview) lines.push(`Text: ${String(textPreview)}`);

  if (actionId === "nylas_send_message" && summary.ownerOnThread === false) {
    const ccNote = summary.ownerCcAdded === true ? " Owner CC added." : "";
    lines.push(`Note: You were not on prior messages in this thread.${ccNote}`);
    const snippet = readString(summary.threadContextSnippet);
    if (snippet) lines.push(`Context: ${snippet}`);
  }

  // People a reply adds to a thread with addRecipients: the companion says the owner asked for them.
  const added = formatRecipientField(summary.addedRecipients);
  if (actionId === "nylas_send_message" && added) {
    lines.push(`New on this thread (you asked to add): ${added}`);
  }

  if (body) {
    lines.push("", String(body));
  }
  lines.push("");
  return lines;
}

/**
 * The SMS of the owner prompt of an approval request of the action guard: the step, the number,
 * the details (the full body of an email, so the owner can check it), the time left, and YES or NO.
 */
export function formatApprovalMessage(
  prompt: OwnerPrompt,
  actionId: string,
  summary: Record<string, unknown>,
  now = Date.now(),
): string {
  return ownerPromptMessage(prompt, now, approvalDetails(actionId, summary));
}
