/**
 * Owner texts to Hermes platform `joshu_sms` (change owner-projects, task 5.1, design decision 4).
 * The Twilio webhook keeps the signature check and the safety replies, then hands every other
 * owner text to the local listener of the platform. Before the post, the text goes to a small
 * pending file; it leaves the file when the listener took it. When the listener is down, the text
 * stays in the file, the owner gets one short text that the box will answer shortly, and the next
 * flush posts it again. The gateway queues a second text while a reply runs (Hermes).
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import { ownerProjectsStateDir } from "../../ownerTasks/paths.js";

export type OwnerSmsInbound = {
  /** The owner mobile in E.164 (the chat id of the owner on joshu_sms). */
  chat_id: string;
  user_id: string;
  text: string;
  /** Twilio MessageSid. */
  message_id: string;
};

type PendingText = OwnerSmsInbound & { receivedAt: string; tries: number; notifiedAt?: string };

/** The text that tells the owner that the box will answer shortly. */
export const SMS_LISTENER_DOWN_TEXT = "Got your text. I will answer shortly.";
/** Tries of one post before the text waits in the pending file. */
export const SMS_LISTENER_TRIES = 3;
/** After a notice, more texts within this time get no second notice. */
const NOTICE_QUIET_MS = 10 * 60_000;
/** A pending text older than this is dropped from the file (it is in the log). */
const PENDING_MAX_AGE_MS = 24 * 60 * 60_000;

export type SmsPlatformDeps = {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Text the owner (the short notice when the listener is down). */
  sendSms?: (to: string, body: string) => Promise<unknown>;
  pendingFile?: string;
  port?: number;
  apiKey?: string;
  retryDelaysMs?: number[];
};

/**
 * The key that the Joshu API and plugin joshu-owner-projects share: HERMES_API_KEY, with the same
 * default as the Hermes runner of src/server.ts.
 */
export function ownerProjectsApiKey(): string {
  return process.env.HERMES_API_KEY?.trim() || "change-me-local-dev";
}

export function ownerSmsPlatformPort(): number {
  const raw = Number.parseInt(process.env.JOSHU_OWNER_SMS_PLATFORM_PORT ?? "", 10);
  return Number.isFinite(raw) && raw > 0 ? raw : 8789;
}

export function ownerSmsPendingPath(projectRoot = process.cwd()): string {
  return path.join(ownerProjectsStateDir(projectRoot), "sms-inbound-pending.json");
}

let fileChain: Promise<unknown> = Promise.resolve();

/** The items of a pending file of a platform of plugin joshu-owner-projects; [] when there is none. */
export async function readPendingFile<T>(file: string): Promise<T[]> {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

async function writePendingFile<T>(file: string, items: T[]): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, `${JSON.stringify(items, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, file);
}

/** Change a pending file. One change runs at a time, so two changes do not lose an item. */
export function changePendingFile<T>(file: string, change: (items: T[]) => T[]): Promise<T[]> {
  const run = fileChain.then(async () => {
    const next = change(await readPendingFile<T>(file));
    await writePendingFile(file, next);
    return next;
  });
  fileChain = run.catch(() => undefined);
  return run;
}

const readPending = (file: string) => readPendingFile<PendingText>(file);
const changePending = (file: string, change: (items: PendingText[]) => PendingText[]) => changePendingFile(file, change);

/** One post to the listener of joshu_sms. True when the listener took the text. */
export async function postToOwnerSmsListener(message: OwnerSmsInbound, deps: SmsPlatformDeps = {}): Promise<boolean> {
  return postToOwnerListener(message, deps);
}

/**
 * One post of an owner message to the listener of plugin joshu-owner-projects (`POST /in`). The body
 * names the platform (`joshu_sms` when it names none). True when the listener took the message.
 */
export async function postToOwnerListener(message: object, deps: SmsPlatformDeps = {}): Promise<boolean> {
  const doFetch = deps.fetch ?? fetch;
  const port = deps.port ?? ownerSmsPlatformPort();
  const apiKey = deps.apiKey ?? ownerProjectsApiKey();
  try {
    const response = await doFetch(`http://127.0.0.1:${port}/in`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(10_000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Hand one owner text to joshu_sms. The text waits in the pending file until the listener took
 * it, and older pending texts go first so the order stays. Returns how it went.
 */
export async function forwardOwnerSms(
  message: OwnerSmsInbound,
  projectRoot = process.cwd(),
  deps: SmsPlatformDeps = {},
): Promise<{ delivered: boolean; notified: boolean }> {
  const file = deps.pendingFile ?? ownerSmsPendingPath(projectRoot);
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const delays = deps.retryDelaysMs ?? [1_000, 3_000];
  await changePending(file, (items) =>
    items.some((item) => item.message_id && item.message_id === message.message_id)
      ? items
      : [...items, { ...message, receivedAt: new Date().toISOString(), tries: 0 }],
  );
  for (let attempt = 0; attempt < SMS_LISTENER_TRIES; attempt += 1) {
    const flushed = await flushOwnerSmsPending(projectRoot, deps);
    if (flushed.remaining === 0 || !flushed.left.some((item) => item.message_id === message.message_id)) {
      return { delivered: true, notified: false };
    }
    if (attempt < SMS_LISTENER_TRIES - 1) await sleep(delays[Math.min(attempt, delays.length - 1)] ?? 1_000);
  }
  // The listener is down: tell the owner once (not again for texts within 10 minutes), and keep
  // the text for the next flush.
  let notify = false;
  await changePending(file, (items) => {
    const recentNotice = items.some(
      (item) => item.notifiedAt && Date.now() - Date.parse(item.notifiedAt) < NOTICE_QUIET_MS,
    );
    return items.map((item) => {
      if (item.message_id !== message.message_id || item.notifiedAt || recentNotice) return item;
      notify = true;
      return { ...item, notifiedAt: new Date().toISOString() };
    });
  });
  console.warn(`[owner-sms] joshu_sms listener did not take text sid=${message.message_id}; kept for a retry`);
  if (notify && deps.sendSms) {
    await deps.sendSms(message.chat_id, SMS_LISTENER_DOWN_TEXT).catch((error: Error) => {
      console.warn(`[owner-sms] listener-down notice failed: ${error.message}`);
    });
  }
  return { delivered: false, notified: notify };
}

let flushChain: Promise<unknown> = Promise.resolve();

/**
 * Post every pending text in order; stop at the first that the listener does not take. One flush
 * runs at a time, so two texts that arrive together are not posted twice.
 */
export function flushOwnerSmsPending(
  projectRoot = process.cwd(),
  deps: SmsPlatformDeps = {},
): Promise<{ posted: number; remaining: number; left: PendingText[] }> {
  const run = flushChain.then(() => flushUnlocked(projectRoot, deps));
  flushChain = run.catch(() => undefined);
  return run;
}

async function flushUnlocked(
  projectRoot: string,
  deps: SmsPlatformDeps,
): Promise<{ posted: number; remaining: number; left: PendingText[] }> {
  const file = deps.pendingFile ?? ownerSmsPendingPath(projectRoot);
  const now = Date.now();
  const items = (await readPending(file)).filter((item) => now - Date.parse(item.receivedAt) < PENDING_MAX_AGE_MS);
  let posted = 0;
  const done = new Set<string>();
  for (const item of items) {
    const ok = await postToOwnerSmsListener(
      { chat_id: item.chat_id, user_id: item.user_id, text: item.text, message_id: item.message_id },
      deps,
    );
    if (!ok) break;
    done.add(item.message_id);
    posted += 1;
  }
  const left = await changePending(file, (current) =>
    current
      .filter((item) => !done.has(item.message_id))
      .filter((item) => now - Date.parse(item.receivedAt) < PENDING_MAX_AGE_MS)
      .map((item) => (done.size === 0 && items.some((i) => i.message_id === item.message_id) ? { ...item, tries: item.tries + 1 } : item)),
  );
  if (posted > 0) console.info(`[owner-sms] posted ${posted} owner text(s) to joshu_sms`);
  return { posted, remaining: left.length, left };
}
