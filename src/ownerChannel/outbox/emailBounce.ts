/**
 * A bounced email of the owner outbox (change owner-direct-channels, design decision 6). The
 * companion mailbox gets a delivery status notice when an email to the owner bounces. The box
 * matches the notice to the outbox item whose email bounced and records the email attempt as
 * undelivered, so the outbox of tasks sends the item on the next channel of the channel order.
 */
import type { OwnerOutbox } from "./outbox.js";
import type { OwnerOutboxItem } from "./types.js";

/** A notice matches an outbox email sent at most this long before the notice. */
export const BOUNCE_MATCH_WINDOW_MS = 24 * 60 * 60_000;

const BOUNCE_SENDER = /^(?:mailer-daemon|postmaster|mail-daemon|mailerdaemon)@/i;
const BOUNCE_SUBJECT =
  /\b(?:undeliver(?:able|ed)|delivery status notification|delivery (?:has )?failed|delivery failure|mail delivery (?:failed|subsystem)|returned mail|failure notice|could not be delivered|address not found)\b/i;

/** The mail is a delivery status notice: a bounce sender, or a bounce subject. */
export function isDeliveryStatusNotice(input: { from?: string; subject?: string }): boolean {
  const from = (input.from ?? "").trim().toLowerCase();
  const address = from.match(/<([^>]+)>/)?.[1] ?? from;
  return BOUNCE_SENDER.test(address) || BOUNCE_SUBJECT.test(input.subject ?? "");
}

/** The notice names one of the addresses of the owner as the failed recipient. */
export function bounceNamesOwner(body: string, ownerEmails: Iterable<string>): boolean {
  const text = body.toLowerCase();
  for (const email of ownerEmails) {
    const address = email.trim().toLowerCase();
    if (address.includes("@") && text.includes(address)) return true;
  }
  return false;
}

/**
 * The item whose email the notice is about: the item whose email provider id the notice quotes,
 * else the newest item with a delivered email in the 24 hours before the notice.
 */
export function bouncedItem(items: OwnerOutboxItem[], body: string, receivedAt: number): OwnerOutboxItem | undefined {
  const emailSends = items
    .filter((item) => item.task)
    .flatMap((item) =>
      item.attempts
        .filter((a) => a.route === "email" && a.outcome === "delivered")
        .map((a) => ({ item, at: Date.parse(a.at), providerId: a.providerId ?? "" })),
    )
    .filter((send) => Number.isFinite(send.at) && send.at <= receivedAt && receivedAt - send.at <= BOUNCE_MATCH_WINDOW_MS)
    .sort((a, b) => b.at - a.at);
  const quoted = emailSends.find((send) => send.providerId && body.includes(send.providerId));
  return (quoted ?? emailSends[0])?.item;
}

/**
 * Record a bounce of an email to the owner. Returns the id of the item that opens again, or null
 * when the notice is about no email of the owner outbox.
 */
export async function recordOwnerEmailBounce(
  outbox: Pick<OwnerOutbox, "list" | "recordEmailBounce">,
  input: { body: string; receivedAt: number; ownerEmails: Iterable<string> },
): Promise<string | null> {
  if (!bounceNamesOwner(input.body, input.ownerEmails)) return null;
  const item = bouncedItem(await outbox.list(), input.body, input.receivedAt);
  if (!item) return null;
  const changed = await outbox.recordEmailBounce(item.id, "email bounced");
  return changed ? changed.id : null;
}
