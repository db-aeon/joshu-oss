/**
 * Saved logins (change saved-logins, spec saved-logins).
 *
 * A saved login is the username and the password of the owner for one website. The logins are in
 * the credential vault of Hermes, and Hermes fills them with its tool `browser_vault`. Joshu only
 * writes the vault for the owner: this module starts the helper `scripts/hermes-vault-bridge.py`
 * in the Python of Hermes. The login goes to the helper on standard input and never as an
 * argument, so a password is not in a process list.
 *
 * No function of this module returns a password, and no error of this module holds one.
 */
import { spawnHermesPython } from "./hermesVoiceRuntime.js";

/** One saved login as the owner and the companion see it: no password. */
export type SavedLogin = {
  /** Handle of the login in the vault of Hermes. */
  id: string;
  /** The origin of the website, for example `https://www.example-shop.com`. */
  website: string;
  username: string;
};

export type LoginToSave = { origin: string; username: string; password: string };

export type SaveLoginResult =
  | { ok: true; login: SavedLogin; replaced: boolean }
  | { ok: false; error: string };

export type SavedLoginsErrorCode = "vault_unavailable" | "vault_error";

export class SavedLoginsError extends Error {
  constructor(
    readonly code: SavedLoginsErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SavedLoginsError";
  }
}

/** Runs the helper with one JSON request on standard input. Tests pass their own runner. */
export type VaultBridgeRunner = (
  requestJson: string,
) => Promise<{ stdout: string; stderr: string; code: number | null }>;

export const VAULT_BRIDGE_SCRIPT = "hermes-vault-bridge.py";

const defaultRunner: VaultBridgeRunner = (requestJson) => spawnHermesPython(VAULT_BRIDGE_SCRIPT, [], requestJson);

type BridgeAnswer = {
  success?: boolean;
  error?: string;
  detail?: string;
  logins?: Array<{ id?: unknown; origin?: unknown; username?: unknown }>;
  results?: Array<{
    ok?: boolean;
    id?: unknown;
    origin?: unknown;
    username?: unknown;
    replaced?: unknown;
    error?: unknown;
  }>;
  removed?: unknown;
};

function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

async function callBridge(request: Record<string, unknown>, run: VaultBridgeRunner): Promise<BridgeAnswer> {
  let out: { stdout: string; stderr: string; code: number | null };
  try {
    out = await run(JSON.stringify(request));
  } catch (err) {
    throw new SavedLoginsError("vault_unavailable", `The vault helper did not start: ${(err as Error).message}`);
  }
  const line = out.stdout.trim().split("\n").pop() ?? "";
  let answer: BridgeAnswer;
  try {
    answer = JSON.parse(line) as BridgeAnswer;
  } catch {
    // The error text of Python can name a module, not a login: the request went on standard
    // input, and the helper prints no part of it.
    throw new SavedLoginsError(
      "vault_unavailable",
      `The vault helper gave no answer (exit ${out.code ?? "?"}): ${out.stderr.trim().slice(-300)}`,
    );
  }
  if (answer.success !== true) {
    const code: SavedLoginsErrorCode = answer.error === "vault_unavailable" ? "vault_unavailable" : "vault_error";
    throw new SavedLoginsError(code, readString(answer.detail) || readString(answer.error) || "vault error");
  }
  return answer;
}

function toSavedLogin(row: { id?: unknown; origin?: unknown; username?: unknown }): SavedLogin {
  return { id: readString(row.id), website: readString(row.origin), username: readString(row.username) };
}

/** The saved logins, sorted by website and then by username. */
export async function listSavedLogins(run: VaultBridgeRunner = defaultRunner): Promise<SavedLogin[]> {
  const answer = await callBridge({ action: "list" }, run);
  return (answer.logins ?? [])
    .map(toSavedLogin)
    .filter((login) => login.id && login.website)
    .sort((a, b) => a.website.localeCompare(b.website) || a.username.localeCompare(b.username));
}

/**
 * Saves logins in one run of the helper. A login for a website and a username that are already
 * saved replaces the saved login. The answer has one result for each login, in the same order.
 */
export async function saveLogins(
  logins: LoginToSave[],
  run: VaultBridgeRunner = defaultRunner,
): Promise<SaveLoginResult[]> {
  if (logins.length === 0) return [];
  const answer = await callBridge(
    {
      action: "add",
      logins: logins.map((login) => ({
        origin: login.origin,
        username: login.username,
        password: login.password,
      })),
    },
    run,
  );
  const results = answer.results ?? [];
  return logins.map((_, index): SaveLoginResult => {
    const row = results[index];
    if (!row || row.ok !== true) return { ok: false, error: readString(row?.error) || "not_saved" };
    return { ok: true, login: toSavedLogin(row), replaced: row.replaced === true };
  });
}

/** Removes one saved login. False when the vault has no login with that handle. */
export async function removeSavedLogin(id: string, run: VaultBridgeRunner = defaultRunner): Promise<boolean> {
  const answer = await callBridge({ action: "remove", id }, run);
  return answer.removed === true;
}

/**
 * The origin that a saved login gets for an address that the owner typed, or that a row of the
 * Chrome passwords file holds. The scheme is always `https`, because a password does not belong
 * on a page without encryption (design decision 4). Returns "" when the address is not the
 * address of a website, for example `android://…` of a phone app.
 *
 *   www.example-shop.com            -> https://www.example-shop.com
 *   http://example-shop.com/login   -> https://example-shop.com
 *   https://shop.example.com:8443/  -> https://shop.example.com:8443
 */
export function loginOriginFromAddress(address: string): string {
  let text = address.trim();
  if (!text || /\s/.test(text)) return "";
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(text);
  if (scheme) {
    const name = scheme[1]!.toLowerCase();
    if (name !== "http" && name !== "https") return "";
    text = text.slice(scheme[0].length);
  }
  let url: URL;
  try {
    url = new URL(`https://${text}`);
  } catch {
    return "";
  }
  // A username or a password in the address is not part of a website address.
  if (url.username || url.password) return "";
  const host = url.hostname;
  // A website has a name with a dot, or a numeric address. One word, for example "amazon", is a typing error.
  if (!host || (!host.includes(".") && !host.startsWith("["))) return "";
  // The port of an `http` address belongs to the page without encryption, so it is dropped.
  const port = scheme && scheme[1]!.toLowerCase() === "http" ? "" : url.port;
  return port ? `https://${host}:${port}` : `https://${host}`;
}

/** The host and port of an origin, for a line that the owner reads. */
export function websiteName(origin: string): string {
  return origin.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
}
