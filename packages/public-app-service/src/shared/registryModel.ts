/**
 * The form of the public app registry (change public-apps, design.md, D6). The Joshu API is the only
 * writer of the file (src/publicApps/registry.ts). The public app service reads it. Both use the
 * types and the rules of this module, so the two processes cannot disagree about the form.
 */

import { isAppIcon } from "./appIcons.js";

export type PublicAppState = "preview" | "online" | "offline";

/** Who gets in: anyone with the address, or only people with the passcode. */
export type PublicAppAccess = "anyone" | "passcode";

export type PreviewLink = {
  /** SHA-256 of the token of the preview link (hex). The registry never holds the token. */
  tokenHash: string;
  expiresAt: string;
};

export type AppPasscode = {
  /** scrypt hash of the app passcode (hex). The registry never holds the app passcode. */
  hash: string;
  salt: string;
  /** Counts up with each new app passcode. A passcode cookie of an older version does not open the public app. */
  version: number;
};

export type PublicApp = {
  /** The public app name. It is also the name of the folder. */
  name: string;
  /** The name that the owner sees and can change. Without it, the box makes one from `name` (appTitle). */
  title?: string;
  /** The icon that the owner picked (appIcons.ts). Without it, the window shows the default icon. */
  icon?: string;
  /** The fixed number of the Linux user of the public app. */
  uid: number;
  /** The hostname of the public app address. */
  hostname: string;
  state: PublicAppState;
  /** Set when the owner put the public app online for the first time. */
  access?: PublicAppAccess;
  passcode?: AppPasscode;
  previewLinks: PreviewLink[];
  /** Counts up with each restart request. The public app service restarts the public app when it changes. */
  restartNonce: number;
  createdAt: string;
  onlineAt?: string;
  /** The public app left the state online while it had a desktop shortcut, so the shortcut comes back with it. */
  shortcutWhenOnline?: true;
};

export type RegistryFile = {
  version: 1;
  nextUid: number;
  apps: PublicApp[];
  /** Names of deleted public apps whose hostname the control plane has not yet confirmed as removed. */
  openDeletes: string[];
};

/** The first user number of a public app. A user number is never used for a second public app. */
export const FIRST_APP_UID = 20000;
/** The user number of the host test (design.md, D10). No public app gets it. */
export const SELF_TEST_UID = 19999;
export const MAX_ONLINE_APPS = 5;
export const PREVIEW_LINK_MS = 24 * 60 * 60 * 1000;

const NAME = /^[a-z][a-z0-9-]{2,29}$/;

/** The reason why `name` is not a public app name, or null. */
export function appNameProblem(name: string): string | null {
  if (NAME.test(name) && !name.endsWith("-") && !name.includes("--")) return null;
  return "A public app name has 3 to 30 characters, starts with a letter, and holds only lowercase letters, digits, and single hyphens.";
}

/** The longest app title, in characters. */
export const MAX_TITLE = 60;

/** `value` as an app title on one line, or null when nothing is left or it is too long. */
export function cleanTitle(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const title = value.replace(/[\p{C}\p{Z}\s]+/gu, " ").trim();
  return title && title.length <= MAX_TITLE ? title : null;
}

/** The name of a public app as the owner sees it, for example "Pallet calculator" for `pallet-calculator`. */
export function appTitle(app: Pick<PublicApp, "name" | "title">): string {
  if (app.title) return app.title;
  const words = app.name.replaceAll("-", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function isState(value: unknown): value is PublicAppState {
  return value === "preview" || value === "online" || value === "offline";
}

function normalizeApp(raw: unknown): PublicApp | null {
  if (!raw || typeof raw !== "object") return null;
  const a = raw as Record<string, unknown>;
  const name = typeof a.name === "string" ? a.name : "";
  const uid = Number(a.uid);
  const hostname = typeof a.hostname === "string" ? a.hostname.toLowerCase() : "";
  if (appNameProblem(name) || !Number.isInteger(uid) || uid < FIRST_APP_UID || !hostname || !isState(a.state)) return null;
  const passcode = a.passcode && typeof a.passcode === "object" ? (a.passcode as Record<string, unknown>) : null;
  const links = Array.isArray(a.previewLinks) ? a.previewLinks : [];
  const title = cleanTitle(a.title);
  return {
    name,
    ...(title ? { title } : {}),
    ...(isAppIcon(a.icon) ? { icon: a.icon } : {}),
    uid,
    hostname,
    state: a.state,
    ...(a.access === "anyone" || a.access === "passcode" ? { access: a.access } : {}),
    ...(passcode && typeof passcode.hash === "string" && typeof passcode.salt === "string"
      ? { passcode: { hash: passcode.hash, salt: passcode.salt, version: Number(passcode.version) || 1 } }
      : {}),
    previewLinks: links
      .filter((l): l is PreviewLink => Boolean(l) && typeof (l as PreviewLink).tokenHash === "string" && typeof (l as PreviewLink).expiresAt === "string")
      .map((l) => ({ tokenHash: l.tokenHash, expiresAt: l.expiresAt })),
    restartNonce: Number.isInteger(a.restartNonce) ? (a.restartNonce as number) : 0,
    createdAt: typeof a.createdAt === "string" ? a.createdAt : new Date(0).toISOString(),
    ...(typeof a.onlineAt === "string" ? { onlineAt: a.onlineAt } : {}),
    ...(a.shortcutWhenOnline === true ? { shortcutWhenOnline: true as const } : {}),
  };
}

/** A registry from the parsed text of the file. An entry that is not a public app is left out. */
export function normalizeRegistry(value: unknown): RegistryFile {
  const raw = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const apps = (Array.isArray(raw.apps) ? raw.apps : []).map(normalizeApp).filter((a): a is PublicApp => a !== null);
  const maxUid = apps.reduce((max, a) => Math.max(max, a.uid), FIRST_APP_UID - 1);
  const nextUid = Number.isInteger(raw.nextUid) && (raw.nextUid as number) > maxUid ? (raw.nextUid as number) : maxUid + 1;
  const openDeletes = (Array.isArray(raw.openDeletes) ? raw.openDeletes : []).filter((n): n is string => typeof n === "string" && !appNameProblem(n));
  return { version: 1, nextUid, apps, openDeletes };
}

/** The preview links of `app` that still open it at time `now`. */
export function livePreviewLinks(app: PublicApp, now: number): PreviewLink[] {
  return app.previewLinks.filter((link) => Date.parse(link.expiresAt) > now);
}

/**
 * True when the public app service must run the public app: it is online, or it is in preview and a
 * preview link still opens it (spec public-apps, "A preview link opens a public app in preview for one day").
 */
export function appShouldRun(app: PublicApp, now: number): boolean {
  if (app.state === "online") return true;
  return app.state === "preview" && livePreviewLinks(app, now).length > 0;
}

export function onlineCount(registry: RegistryFile): number {
  return registry.apps.filter((a) => a.state === "online").length;
}

export function appByHostname(registry: RegistryFile, hostname: string): PublicApp | undefined {
  const host = hostname.toLowerCase();
  return registry.apps.find((a) => a.hostname === host);
}

/** Who can use the public app, as a sentence for the owner. */
export function accessSentence(access: PublicAppAccess): string {
  return access === "passcode" ? "People with the passcode can use it." : "Anyone with the address can use it.";
}

/** The words for who gets in, as the owner reads them. */
export function accessWords(access: PublicAppAccess): string {
  return access === "passcode" ? "only people with the passcode" : "anyone with the address";
}
