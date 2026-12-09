/**
 * Import of the Chrome passwords file (change saved-logins, design decision 7).
 *
 * The file is parsed in memory and never goes to disk. The server keeps the rows, with their
 * passwords, under a one-time token for 10 minutes. The owner ticks rows in the logins screen, the
 * import saves those rows, and the server drops each other row.
 */
import { randomBytes } from "node:crypto";

import { loginOriginFromAddress } from "./savedLogins.js";

/** Largest passwords file that the box takes. */
export const IMPORT_MAX_BYTES = 5 * 1024 * 1024;
/** How long the server keeps the rows of a file that the owner did not import. */
export const IMPORT_TTL_MS = 10 * 60 * 1000;

export type ImportRow = { origin: string; username: string; password: string };

export type ParsedPasswordsFile = {
  rows: ImportRow[];
  /** Rows without a website address, without a username, or without a password. */
  skipped: number;
};

export class PasswordsFileError extends Error {
  constructor(readonly code: "not_a_passwords_file") {
    super(code);
    this.name = "PasswordsFileError";
  }
}

/** The records of a CSV text: quoted fields, doubled quotes, and line ends inside quotes. */
export function parseCsv(text: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let quoted = false;
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    if (quoted) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field === "") {
      quoted = true;
    } else if (ch === ",") {
      record.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && source[i + 1] === "\n") i += 1;
      record.push(field);
      field = "";
      records.push(record);
      record = [];
    } else {
      field += ch;
    }
  }
  if (field !== "" || record.length > 0) {
    record.push(field);
    records.push(record);
  }
  return records.filter((row) => row.some((value) => value !== ""));
}

/**
 * Reads the passwords file that Chrome exports: the columns `url`, `username`, and `password`.
 * Each other column is dropped, also the note of a row. A row of a phone app (`android://…`), and
 * a row with no address, no username, or no password, is skipped and counted.
 */
export function parseChromePasswordsFile(text: string): ParsedPasswordsFile {
  const records = parseCsv(text);
  const header = (records.shift() ?? []).map((name) => name.trim().toLowerCase());
  const urlAt = header.indexOf("url");
  const userAt = header.indexOf("username");
  const passwordAt = header.indexOf("password");
  if (urlAt < 0 || userAt < 0 || passwordAt < 0) throw new PasswordsFileError("not_a_passwords_file");
  const rows: ImportRow[] = [];
  let skipped = 0;
  for (const record of records) {
    const origin = loginOriginFromAddress(record[urlAt] ?? "");
    const username = (record[userAt] ?? "").trim();
    const password = record[passwordAt] ?? "";
    if (!origin || !username || !password) {
      skipped += 1;
      continue;
    }
    rows.push({ origin, username, password });
  }
  return { rows, skipped };
}

export type ImportStore = {
  /** Keeps the rows and returns the one-time token. An earlier file of the owner is dropped. */
  put(rows: ImportRow[]): string;
  /** The rows of a token, and the server keeps them no more. Null when the token is unknown or too old. */
  take(token: string): ImportRow[] | null;
  /** Drops the rows of a token. */
  drop(token: string): void;
  /** Count of rows that the server holds now. */
  heldRows(): number;
};

/**
 * The rows of the last passwords file, in memory only. The store holds one file: the owner has
 * one logins screen open, and a second file replaces the first.
 */
export function createImportStore(
  opts: { ttlMs?: number; now?: () => number; setTimer?: (fn: () => void, ms: number) => unknown } = {},
): ImportStore {
  const ttlMs = opts.ttlMs ?? IMPORT_TTL_MS;
  const now = opts.now ?? Date.now;
  const setTimer =
    opts.setTimer ??
    ((fn: () => void, ms: number) => {
      const timer = setTimeout(fn, ms);
      timer.unref?.();
      return timer;
    });
  let held: { token: string; rows: ImportRow[]; expiresAt: number } | null = null;

  const clear = (): void => {
    if (!held) return;
    // Overwrite the passwords before the rows go to the garbage collector.
    for (const row of held.rows) row.password = "";
    held = null;
  };
  const expire = (): void => {
    if (held && now() >= held.expiresAt) clear();
  };

  return {
    put(rows) {
      clear();
      const token = randomBytes(24).toString("base64url");
      held = { token, rows: rows.map((row) => ({ ...row })), expiresAt: now() + ttlMs };
      setTimer(() => {
        if (held?.token === token) clear();
      }, ttlMs);
      return token;
    },
    take(token) {
      expire();
      if (!held || !token || held.token !== token) return null;
      const rows = held.rows;
      held = null;
      return rows;
    },
    drop(token) {
      if (held && held.token === token) clear();
    },
    heldRows() {
      expire();
      return held ? held.rows.length : 0;
    },
  };
}
