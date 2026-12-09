/**
 * Slack and Telegram sends of the owner outbox through the Hermes CLI (change owner-projects,
 * design decision 6): `hermes send --to <platform>:<chat>[:<thread>] --json --file -`, with the
 * message on stdin. Hermes uses the credentials of its gateway, so Joshu needs no copy of a bot
 * token. A file goes with the text as a `MEDIA:<path>` line, which Hermes sends as an attachment.
 */
import { spawn as nodeSpawn } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";

import type { OutboxFile } from "./delivery.js";

export type HermesSendResult = { ok: boolean; providerId?: string; error?: string };

/** The part of `child_process.spawn` that the sender uses (tests pass a fake). */
export type HermesSendSpawn = (
  command: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; cwd?: string },
) => {
  stdout: NodeJS.ReadableStream | null;
  stderr: NodeJS.ReadableStream | null;
  stdin: NodeJS.WritableStream | null;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "close", listener: (code: number | null) => void): unknown;
  kill(signal?: NodeJS.Signals): unknown;
};

export type HermesSendInput = {
  platform: "slack" | "telegram";
  chatId: string;
  threadId?: string;
  text: string;
  files?: OutboxFile[];
};

export type HermesSendOptions = {
  spawn?: HermesSendSpawn;
  hermesBin?: string;
  hermesHome?: string;
  timeoutMs?: number;
};

const DEFAULT_TIMEOUT_MS = 60_000;

export function hermesSendBin(): string {
  return process.env.HERMES_BIN?.trim() || "hermes";
}

export function hermesSendHome(): string {
  return process.env.HERMES_HOME?.trim() || path.join(homedir(), ".hermes");
}

/** The `--to` target of Hermes: platform, chat, and thread when there is one. */
export function hermesSendTarget(input: Pick<HermesSendInput, "platform" | "chatId" | "threadId">): string {
  const chat = input.chatId.trim();
  const thread = input.threadId?.trim();
  return thread ? `${input.platform}:${chat}:${thread}` : `${input.platform}:${chat}`;
}

/** The arguments of the command (the message goes on stdin). */
export function hermesSendArgs(input: Pick<HermesSendInput, "platform" | "chatId" | "threadId">): string[] {
  return ["send", "--to", hermesSendTarget(input), "--json", "--file", "-"];
}

/** The message body: the text, then one `MEDIA:<path>` line for each file. */
export function hermesSendBody(text: string, files: OutboxFile[] = []): string {
  const media = files.map((file) => `MEDIA:${file.path}`);
  return [text, ...media].join("\n");
}

function parseResult(stdout: string): { success?: boolean; skipped?: boolean; message_id?: unknown; error?: unknown } | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as Record<string, never>;
  } catch {
    const start = trimmed.indexOf("{");
    if (start < 0) return null;
    try {
      return JSON.parse(trimmed.slice(start)) as Record<string, never>;
    } catch {
      return null;
    }
  }
}

/** Send one message with `hermes send`. Never throws. */
export async function hermesSendMessage(input: HermesSendInput, options: HermesSendOptions = {}): Promise<HermesSendResult> {
  if (!input.chatId.trim()) return { ok: false, error: `${input.platform} chat is unknown` };
  const run = options.spawn ?? (nodeSpawn as unknown as HermesSendSpawn);
  const bin = options.hermesBin ?? hermesSendBin();
  const args = hermesSendArgs(input);
  const body = hermesSendBody(input.text, input.files);
  return new Promise<HermesSendResult>((resolve) => {
    let settled = false;
    const finish = (result: HermesSendResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    let child: ReturnType<HermesSendSpawn>;
    try {
      child = run(bin, args, { env: { ...process.env, HERMES_HOME: options.hermesHome ?? hermesSendHome() } });
    } catch (error) {
      resolve({ ok: false, error: `hermes send did not start: ${(error as Error).message}` });
      return;
    }
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ ok: false, error: "hermes send timed out" });
    }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    timer.unref?.();
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => finish({ ok: false, error: `hermes send failed: ${error.message}` }));
    child.on("close", (code) => {
      const result = parseResult(stdout);
      if (code === 0 && result && !result.error && (result.success || result.skipped)) {
        const id = result.message_id;
        finish({ ok: true, ...(id !== undefined && id !== null && String(id) ? { providerId: String(id) } : {}) });
        return;
      }
      const reason =
        (typeof result?.error === "string" && result.error) ||
        stderr.trim().split("\n").pop() ||
        `hermes send exited with code ${code}`;
      finish({ ok: false, error: reason.slice(0, 300) });
    });
    child.stdin?.end(body, "utf8");
  });
}
