/**
 * Owner calendar FreeBusy scope: the calendars of the owner, not the calendars of other people
 * that the owner shows in Google Calendar.
 */
import { resolveOwnerEmails } from "../../ea/agentAuthorization.js";
import { readAgentProfile } from "../../nylas/profile.js";
import { readConnectorsRegistry } from "../registry.js";
import type { CalendarExecuteContext, GoogleCalendarEntry } from "./calendar.js";
import { fetchGoogleCalendarList, type GoogleCalendarFreeBusyInterval } from "./calendar.js";

/** Calendar ids of the secondary calendars that a Google account makes ("Family", "Travel"). */
const SECONDARY_CALENDAR_SUFFIX = "@group.calendar.google.com";

function normalizeCalendarId(id: string): string {
  return id.trim().toLowerCase();
}

/** Gmail-style calendar ids we should include in scheduling FreeBusy (not holidays/contacts). */
export function isSchedulableEmailCalendarId(id: string): boolean {
  const lower = normalizeCalendarId(id);
  if (!lower.includes("@")) return false;
  if (lower.includes("#holiday@") || lower.includes("group.v.calendar")) return false;
  if (lower.startsWith("addressbook#")) return false;
  return true;
}

function addCalendarId(items: string[], id: string): void {
  const trimmed = id.trim();
  if (!trimmed) return;
  const normalized = normalizeCalendarId(trimmed);
  if (items.some((item) => normalizeCalendarId(item) === normalized)) return;
  items.push(trimmed);
}

/**
 * The calendars of one calendar account that count for owner availability: `primary`,
 * `personalEmail`, each listed calendar whose id is an owner address, and each listed
 * secondary calendar that the owner owns. A calendar of another person (a colleague, a
 * family member) does not count, even when the owner shows it in Google Calendar, because
 * the meetings of that person are not meetings of the owner.
 */
export function ownerFreeBusyCalendarIds(
  calendars: GoogleCalendarEntry[],
  ownerAddresses: Set<string>,
  personalEmail?: string,
): string[] {
  const items: string[] = ["primary"];
  if (personalEmail) addCalendarId(items, personalEmail);
  for (const cal of calendars) {
    if (!cal.id || cal.primary) continue;
    if (!isSchedulableEmailCalendarId(cal.id)) continue;
    const id = normalizeCalendarId(cal.id);
    const ownSecondary = id.endsWith(SECONDARY_CALENDAR_SUFFIX) && cal.accessRole === "owner";
    if (ownerAddresses.has(id) || ownSecondary) addCalendarId(items, cal.id);
  }
  return items;
}

/** Owner addresses (`resolveOwnerEmails`) plus the email of each calendar account in the registry. */
async function ownerCalendarAddresses(projectRoot: string): Promise<Set<string>> {
  const addresses = resolveOwnerEmails(projectRoot);
  const accounts = (await readConnectorsRegistry(projectRoot))?.googleCalendar?.accounts ?? [];
  for (const account of accounts) {
    const email = account.email?.trim().toLowerCase();
    if (email?.includes("@")) addresses.add(email);
  }
  return addresses;
}

/** Default FreeBusy calendars of one calendar account (`ownerFreeBusyCalendarIds`), or `explicitItems`. */
export async function resolveOwnerCalendarFreeBusyItems(
  projectRoot: string,
  ctx: CalendarExecuteContext,
  explicitItems?: string[],
): Promise<string[]> {
  if (explicitItems?.length) return explicitItems;

  const personalEmail = readAgentProfile(projectRoot)?.personalEmail;
  try {
    const [calendars, addresses] = await Promise.all([
      fetchGoogleCalendarList(projectRoot, ctx),
      ownerCalendarAddresses(projectRoot),
    ]);
    return ownerFreeBusyCalendarIds(calendars, addresses, personalEmail);
  } catch {
    // Profile-based defaults only when the calendar list fails.
    return ownerFreeBusyCalendarIds([], new Set(), personalEmail);
  }
}

function mergeOverlappingIntervals(
  intervals: GoogleCalendarFreeBusyInterval[],
): GoogleCalendarFreeBusyInterval[] {
  const sorted = intervals
    .map((interval) => ({
      startMs: Date.parse(interval.start),
      endMs: Date.parse(interval.end),
      start: interval.start,
      end: interval.end,
    }))
    .filter((row) => Number.isFinite(row.startMs) && Number.isFinite(row.endMs) && row.endMs > row.startMs)
    .sort((a, b) => a.startMs - b.startMs);

  if (sorted.length === 0) return [];

  const merged: GoogleCalendarFreeBusyInterval[] = [];
  let current = sorted[0]!;

  for (let i = 1; i < sorted.length; i++) {
    const next = sorted[i]!;
    if (next.startMs <= current.endMs) {
      if (next.endMs > current.endMs) {
        current = { ...current, endMs: next.endMs, end: next.end };
      }
    } else {
      merged.push({ start: current.start, end: current.end });
      current = next;
    }
  }
  merged.push({ start: current.start, end: current.end });
  return merged;
}

function invertBusyToFree(
  busy: GoogleCalendarFreeBusyInterval[],
  timeMin: string,
  timeMax: string,
): GoogleCalendarFreeBusyInterval[] {
  const windowStart = Date.parse(timeMin);
  const windowEnd = Date.parse(timeMax);
  if (!Number.isFinite(windowStart) || !Number.isFinite(windowEnd) || windowEnd <= windowStart) {
    return [];
  }

  const free: GoogleCalendarFreeBusyInterval[] = [];
  let cursor = windowStart;

  for (const block of busy) {
    const blockStart = Date.parse(block.start);
    const blockEnd = Date.parse(block.end);
    if (!Number.isFinite(blockStart) || !Number.isFinite(blockEnd)) continue;

    const clampedStart = Math.max(blockStart, windowStart);
    const clampedEnd = Math.min(blockEnd, windowEnd);
    if (clampedStart > cursor) {
      free.push({
        start: new Date(cursor).toISOString(),
        end: new Date(clampedStart).toISOString(),
      });
    }
    cursor = Math.max(cursor, clampedEnd);
  }

  if (cursor < windowEnd) {
    free.push({
      start: new Date(cursor).toISOString(),
      end: new Date(windowEnd).toISOString(),
    });
  }

  return free;
}

/** Union busy across calendars; free = query window minus merged busy. */
export function combineCalendarFreeBusy(
  calendars: Record<string, { busy: GoogleCalendarFreeBusyInterval[]; free: GoogleCalendarFreeBusyInterval[] }>,
  timeMin: string,
  timeMax: string,
): { busy: GoogleCalendarFreeBusyInterval[]; free: GoogleCalendarFreeBusyInterval[] } {
  const allBusy = Object.values(calendars).flatMap((cal) => cal.busy);
  const busy = mergeOverlappingIntervals(allBusy);
  const free = invertBusyToFree(busy, timeMin, timeMax);
  return { busy, free };
}
