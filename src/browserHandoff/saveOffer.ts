/**
 * The save offer of the browser handoff page (change saved-logins, design decision 3).
 *
 * When the owner fills a username and a sign-in password on the browser handoff page, the server
 * keeps the two values and the origin of the page in memory, tied to the browser handoff, and the
 * page asks whether to save the login. **Save** writes the login to the vault. **Not now**, the end
 * of the browser handoff, or 10 minutes drop the values. Nothing here goes to disk or to a log.
 */
import type { CatalogField } from "./formCatalog.js";

/** How long the server keeps the values of an offer that the owner did not answer. */
export const SAVE_OFFER_TTL_MS = 10 * 60 * 1000;

type FieldKind = "password" | "new-password" | "card" | "code" | "username" | "text" | "other";

type ScannedField = { id: string; frame: string; kind: FieldKind; prefill: string };

export type SaveOffer = { origin: string; username: string; password: string };

type HandoffState = {
  fields: ScannedField[];
  /** The username of an earlier step of the same sign-in, for a website that asks for the password on a second page. */
  username?: { origin: string; value: string; at: number };
  offer?: SaveOffer & { expiresAt: number };
  /** The owner tapped **Not now**: the page does not ask again in this browser handoff. */
  declined?: boolean;
};

function autocompleteTokens(field: CatalogField): string[] {
  return field.autocomplete.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

function fieldKind(field: CatalogField): FieldKind {
  const tokens = autocompleteTokens(field);
  const type = field.type.trim().toLowerCase();
  const text = [field.name, field.elementId, field.placeholder, field.label].join(" ").toLowerCase();
  if (tokens.some((token) => token.startsWith("cc-")) || /\b(cvv|cvc|card.?number|credit.?card)\b/.test(text)) {
    return "card";
  }
  if (tokens.includes("one-time-code")) return "code";
  if (type === "password") return tokens.includes("new-password") ? "new-password" : "password";
  if (field.tag.toLowerCase() !== "input") return "other";
  if (tokens.includes("username") || tokens.includes("email") || type === "email") return "username";
  if (type === "text" || type === "tel" || type === "") return "text";
  return "other";
}

function frameOf(fieldId: string): string {
  return fieldId.split("-")[0] ?? "";
}

function originOf(pageUrl: string): string {
  try {
    const url = new URL(pageUrl);
    return url.protocol === "https:" || url.protocol === "http:" ? url.origin : "";
  } catch {
    return "";
  }
}

export type SaveOfferStore = {
  /** Remembers what each field of the last scan is. No value of the owner is in a scan. */
  rememberScan(handoffId: string, fields: CatalogField[]): void;
  /**
   * Looks at the values of one `fill-form` call. Returns the login to offer, and keeps it, when the
   * call holds one sign-in password and a username. Returns null for each other fill, for example
   * a payment card, a one-time code, or a form that sets a new password.
   */
  offerFromFill(
    handoffId: string,
    filled: Array<{ id: string; value: string | boolean }>,
    pageUrl: string,
  ): { origin: string; username: string } | null;
  /** The kept login of a browser handoff, and the server keeps it no more. */
  take(handoffId: string): SaveOffer | null;
  /** The owner tapped **Not now**: drops the kept login, and the page does not ask again in this browser handoff. */
  decline(handoffId: string): void;
  /** Drops everything that the server keeps for a browser handoff. */
  drop(handoffId: string): void;
  /** Drops what the server keeps for each browser handoff that is not pending. */
  prune(isPending: (handoffId: string) => boolean): void;
  /** True while the server keeps a login for the browser handoff. */
  has(handoffId: string): boolean;
};

export function createSaveOfferStore(
  opts: { ttlMs?: number; now?: () => number; setTimer?: (fn: () => void, ms: number) => unknown } = {},
): SaveOfferStore {
  const ttlMs = opts.ttlMs ?? SAVE_OFFER_TTL_MS;
  const now = opts.now ?? Date.now;
  const setTimer =
    opts.setTimer ??
    ((fn: () => void, ms: number) => {
      const timer = setTimeout(fn, ms);
      timer.unref?.();
      return timer;
    });
  const states = new Map<string, HandoffState>();

  const clearOffer = (state: HandoffState): void => {
    if (state.offer) state.offer.password = "";
    delete state.offer;
  };
  const liveOffer = (state: HandoffState | undefined): (SaveOffer & { expiresAt: number }) | null => {
    if (!state?.offer) return null;
    if (now() >= state.offer.expiresAt) {
      clearOffer(state);
      return null;
    }
    return state.offer;
  };

  return {
    rememberScan(handoffId, fields) {
      const state = states.get(handoffId) ?? { fields: [] };
      state.fields = fields.map((field) => {
        const kind = fieldKind(field);
        return {
          id: field.id,
          frame: frameOf(field.id),
          kind,
          prefill: kind === "username" || kind === "text" ? String(field.value ?? "").trim() : "",
        };
      });
      states.set(handoffId, state);
    },

    offerFromFill(handoffId, filled, pageUrl) {
      const state = states.get(handoffId);
      const origin = originOf(pageUrl);
      if (!state || !origin || state.declined) return null;
      const typed = new Map<string, string>();
      for (const row of filled) {
        if (typeof row.value === "string" && row.value) typed.set(row.id, row.value);
      }
      const typedKinds = state.fields.filter((field) => typed.has(field.id));
      const passwords = typedKinds.filter((field) => field.kind === "password");
      const blocked = typedKinds.some(
        (field) => field.kind === "card" || field.kind === "code" || field.kind === "new-password",
      );

      // A step with a username and no password: keep the username for the password step.
      const typedUsernames = typedKinds.filter((field) => field.kind === "username");
      const typedTexts = typedKinds.filter((field) => field.kind === "text");
      if (passwords.length === 0) {
        const only = typedUsernames[0] ?? (typedTexts.length === 1 && typedKinds.length === 1 ? typedTexts[0] : undefined);
        if (only && !blocked) state.username = { origin, value: typed.get(only.id)!.trim(), at: now() };
        return null;
      }
      // Two password fields are a form that sets a password, not a sign-in.
      if (passwords.length !== 1 || blocked) return null;

      const password = passwords[0]!;
      const before = state.fields
        .slice(0, state.fields.indexOf(password))
        .filter((field) => field.frame === password.frame && (field.kind === "username" || field.kind === "text"));
      const valueOf = (field: ScannedField): string => (typed.get(field.id) ?? field.prefill).trim();
      const named = [...before].reverse().find((field) => field.kind === "username" && valueOf(field));
      const nearest = [...before].reverse().find((field) => valueOf(field));
      let username = named ? valueOf(named) : nearest ? valueOf(nearest) : "";
      if (!username && state.username && state.username.origin === origin && now() - state.username.at < ttlMs) {
        username = state.username.value;
      }
      if (!username) return null;

      clearOffer(state);
      state.offer = { origin, username, password: typed.get(password.id)!, expiresAt: now() + ttlMs };
      const kept = state.offer;
      setTimer(() => {
        if (state.offer === kept) clearOffer(state);
      }, ttlMs);
      return { origin, username };
    },

    take(handoffId) {
      const state = states.get(handoffId);
      const offer = liveOffer(state);
      if (!state || !offer) return null;
      delete state.offer;
      return { origin: offer.origin, username: offer.username, password: offer.password };
    },

    decline(handoffId) {
      const state = states.get(handoffId);
      if (!state) return;
      clearOffer(state);
      delete state.username;
      state.declined = true;
    },

    drop(handoffId) {
      const state = states.get(handoffId);
      if (!state) return;
      clearOffer(state);
      states.delete(handoffId);
    },

    prune(isPending) {
      for (const [handoffId, state] of states) {
        if (isPending(handoffId)) continue;
        clearOffer(state);
        states.delete(handoffId);
      }
    },

    has(handoffId) {
      return liveOffer(states.get(handoffId)) !== null;
    },
  };
}
