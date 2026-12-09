/**
 * Rules for a reply of the companion (spec companion-email-send, change mail-reply-all).
 *
 * - The reply goes only to the reply-all recipients of the parent message, to addresses of the
 *   owner, and to the people in `addRecipients` (people the owner asked to add). A person whom
 *   the owner put in BCC is never on the parent message, so a worker that takes an address from
 *   the quoted text into To or CC cannot put that person back on the thread.
 * - The reply ends with the quoted parent message in the markup of Gmail, so that mail clients
 *   show it as a reply and Gmail folds it under "show trimmed content".
 */
import type { NylasMessageDetail } from "./client.js";
import type { MailRecipient } from "./recipients.js";
import { escapeHtml } from "../research/html.js";

export const REPLY_RECIPIENT_NOT_ON_THREAD = "reply_recipient_not_on_thread";

function normalize(email: string | undefined): string {
  return (email ?? "").trim().toLowerCase();
}

/** The reply-all recipients of a parent message: From, To, and CC, without the companion. */
export function replyAllRecipients(
  parent: Pick<NylasMessageDetail, "from" | "to" | "cc">,
  companionEmails: Set<string>,
): string[] {
  const out = new Set<string>();
  for (const raw of [parent.from, ...(parent.to ?? []), ...(parent.cc ?? [])]) {
    const email = normalize(raw);
    if (email.includes("@") && !companionEmails.has(email)) out.add(email);
  }
  return [...out];
}

/** The addresses of a reply that are neither reply-all recipients nor addresses of the owner. */
export function recipientsNotOnThread(input: {
  recipients: MailRecipient[];
  replyAll: string[];
  ownerEmails: Set<string>;
}): string[] {
  const allowed = new Set(input.replyAll);
  const out = new Set<string>();
  for (const r of input.recipients) {
    const email = normalize(r.email);
    if (email && !allowed.has(email) && !input.ownerEmails.has(email)) out.add(email);
  }
  return [...out];
}

/**
 * CC with the people that the owner asked to add (`addRecipients`), for each one that the worker
 * did not already put in To, CC, or BCC.
 */
export function withAddedRecipients(input: {
  to: MailRecipient[];
  cc: MailRecipient[] | undefined;
  bcc: MailRecipient[] | undefined;
  add: MailRecipient[];
}): MailRecipient[] | undefined {
  const seen = new Set(
    [...input.to, ...(input.cc ?? []), ...(input.bcc ?? [])].map((r) => normalize(r.email)),
  );
  const extra = input.add.filter((r) => !seen.has(normalize(r.email)));
  if (extra.length === 0) return input.cc;
  return [...(input.cc ?? []), ...extra];
}

/** The body of the 400 answer of the send route for a reply with recipients not on the thread. */
export function buildReplyRecipientError(input: { recipients: string[]; allowed: string[] }) {
  return {
    error: REPLY_RECIPIENT_NOT_ON_THREAD,
    recipients: input.recipients,
    allowed: input.allowed,
    hint:
      "A reply may go only to the From, To, and CC of the message it answers (and to the owner). " +
      "Do not take addresses from quoted text or forwarded blocks: a person there may be in BCC. " +
      "Drop the named addresses. Only when the owner named the person and asked you to add them to " +
      "this thread, pass them in addRecipients.",
  };
}

/** "Mon, Dec 7, 2026 at 6:50 AM" in the time zone of the owner (UTC when unknown or invalid). */
export function formatQuoteDate(epochSeconds: number, timezone?: string): string {
  const date = new Date(epochSeconds * 1000);
  const format = (timeZone: string) => {
    const day = new Intl.DateTimeFormat("en-US", {
      timeZone,
      weekday: "short",
      month: "short",
      day: "numeric",
      year: "numeric",
    }).format(date);
    const time = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour: "numeric",
      minute: "2-digit",
    }).format(date);
    return `${day} at ${time}`;
  };
  if (timezone) {
    try {
      return format(timezone);
    } catch {
      /* invalid time zone: fall back to UTC */
    }
  }
  return format("UTC");
}

/**
 * Nylas gives an HTML body for an HTML email and the text for a plain-text email. Only the tags
 * that every HTML email has count, so a plain-text email that mentions a tag stays text.
 */
function looksLikeHtml(body: string): boolean {
  return /<(html|body|div|p|br|span|table|blockquote)\b[^>]*>/i.test(body);
}

/** The quoted parent message, in the markup of Gmail, for the end of a reply. */
export function buildQuotedParentHtml(
  parent: Pick<NylasMessageDetail, "from" | "fromName" | "date" | "body">,
  timezone?: string,
): string {
  const email = (parent.from ?? "").trim();
  const name = (parent.fromName ?? "").trim();
  const sender = email
    ? `${name ? `${escapeHtml(name)} ` : ""}&lt;<a href="mailto:${escapeHtml(email)}">${escapeHtml(email)}</a>&gt;`
    : escapeHtml(name || "unknown sender");
  const when = typeof parent.date === "number" ? `On ${formatQuoteDate(parent.date, timezone)} ` : "";
  const rawBody = parent.body ?? "";
  const body = looksLikeHtml(rawBody) ? rawBody : escapeHtml(rawBody).replace(/\r?\n/g, "<br>");
  return (
    `<br><div class="gmail_quote gmail_quote_container">` +
    `<div dir="ltr" class="gmail_attr">${when}${sender} wrote:<br></div>` +
    `<blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex">` +
    `${body}</blockquote></div>`
  );
}
