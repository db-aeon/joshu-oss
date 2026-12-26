/**
 * The app passcode and the tokens of the public apps (change public-apps, design.md, D5).
 *
 * The box makes the app passcode from two words and a number, so the owner can say it on the phone. The
 * owner can also type an app passcode (change own-app-passcode).
 * The public app registry keeps only a scrypt hash with a salt. A preview link holds a random token,
 * and the registry keeps only its SHA-256.
 */
import { createHash, randomBytes, randomInt, scrypt, scryptSync, timingSafeEqual } from "node:crypto";

const WORDS = [
  "amber", "anchor", "apple", "april", "arrow", "aspen", "autumn", "badge", "bamboo", "basil", "beach", "birch",
  "bloom", "breeze", "bridge", "brook", "butter", "cabin", "candle", "canyon", "cedar", "cherry", "cider", "cliff",
  "cloud", "clover", "cocoa", "copper", "coral", "cotton", "creek", "crystal", "daisy", "dawn", "delta", "desert",
  "dune", "eagle", "ember", "fable", "falcon", "feather", "fern", "field", "flint", "forest", "garden", "ginger",
  "glacier", "globe", "grape", "harbor", "hazel", "heron", "honey", "island", "ivory", "jade", "jasper", "juniper",
  "kettle", "lagoon", "lake", "lantern", "laurel", "lemon", "lilac", "linen", "lotus", "maple", "marble", "meadow",
  "melon", "mint", "mist", "moss", "nectar", "north", "nutmeg", "oasis", "ocean", "olive", "onyx", "orchid",
  "otter", "paper", "pearl", "pebble", "pepper", "pine", "plum", "pond", "poppy", "prairie", "quartz", "quill",
  "rain", "raven", "reef", "ridge", "river", "robin", "rose", "saffron", "sage", "sand", "shell", "silver",
  "sky", "snow", "spruce", "stone", "storm", "summer", "sunset", "thistle", "thunder", "timber", "tulip", "valley",
  "velvet", "violet", "walnut", "wave", "willow", "winter", "wren", "zephyr",
] as const;

const SCRYPT = { N: 16384, r: 8, p: 1 } as const;
const KEY_BYTES = 32;

/** A new app passcode, for example "cedar-harbor-417". */
export function newAppPasscode(): string {
  const word = () => WORDS[randomInt(WORDS.length)] as string;
  return `${word()}-${word()}-${randomInt(100, 1000)}`;
}

/** The text that a visitor typed, in the form of an app passcode: lowercase, with one hyphen between the parts. */
export function normalizePasscode(typed: string): string {
  return typed
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 100);
}

/** An app passcode that the owner types. A shorter one is easy to guess. */
export const MIN_OWN_PASSCODE = 6;
export const MAX_OWN_PASSCODE = 60;

/**
 * True when the owner can use `typed` as the app passcode. The length counts after the text is in the form
 * that the gate compares, so spaces and hyphens around a short text do not make it long enough.
 */
export function goodOwnPasscode(typed: string): boolean {
  return typed.trim().length <= MAX_OWN_PASSCODE && normalizePasscode(typed).length >= MIN_OWN_PASSCODE;
}

export function hashPasscode(passcode: string, salt = randomBytes(16).toString("hex")): { hash: string; salt: string } {
  const hash = scryptSync(normalizePasscode(passcode), Buffer.from(salt, "hex"), KEY_BYTES, SCRYPT).toString("hex");
  return { hash, salt };
}

export function passcodeMatches(typed: string, stored: { hash: string; salt: string }): boolean {
  if (!typed || !stored.hash || !stored.salt) return false;
  const expected = Buffer.from(stored.hash, "hex");
  const actual = Buffer.from(hashPasscode(typed, stored.salt).hash, "hex");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** As `passcodeMatches`, but the hash runs off the main thread, so a try does not hold up other requests of the gate. */
export function passcodeMatchesAsync(typed: string, stored: { hash: string; salt: string }): Promise<boolean> {
  if (!typed || !stored.hash || !stored.salt) return Promise.resolve(false);
  const expected = Buffer.from(stored.hash, "hex");
  return new Promise((resolve) => {
    scrypt(normalizePasscode(typed), Buffer.from(stored.salt, "hex"), KEY_BYTES, SCRYPT, (error, actual) => {
      resolve(!error && expected.length === actual.length && timingSafeEqual(expected, actual));
    });
  });
}

export function newToken(): string {
  return randomBytes(24).toString("base64url");
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}
