/**
 * What the desktop app Apps shows for one public app (change public-apps, spec public-apps, "The
 * desktop app Apps lists the public apps and lets the owner manage them"). No React here, so a unit
 * test can check the words and the buttons.
 */

import { appIconPicture } from "../../../packages/public-app-service/src/shared/appIcons";

/** The picture of an icon, from the shared icon set that the desktop serves. */
export const iconUrl = (icon: string | null): string => `/${appIconPicture(icon)}`;

export type Access = "anyone" | "passcode";

/** A public app as `GET /joshu/api/public-apps-owner` returns it. */
export type AppRow = {
  name: string;
  title: string;
  /** The id of the icon that the owner picked, or null. */
  icon: string | null;
  address: string;
  /** The app has a shortcut on the desktop now. */
  on_desktop: boolean;
  state: "preview" | "online" | "offline";
  access: Access | null;
  has_passcode: boolean;
  /** False while the companion still writes the first version. */
  has_code: boolean;
  answering: boolean;
  failing: boolean;
  visitors_today: number;
};

export type AppView = {
  status: string;
  tone: "default" | "info" | "ok" | "err";
  /** The one fact next to the state in the list, or "". */
  fact: string;
  /** A sentence under the name when the owner should know more, or "". */
  note: string;
  /** The companion can help with what `note` says. */
  askForFix: boolean;
  canPreview: boolean;
  canPutOnline: boolean;
};

export const ACCESS_LABELS: Record<Access, string> = {
  passcode: "Only people with the passcode",
  anyone: "Anyone with the address",
};

export function appView(app: AppRow, companion: string): AppView {
  const people = app.visitors_today === 1 ? "1 person" : `${app.visitors_today} people`;
  if (app.state === "online") {
    const broken = app.failing;
    return {
      status: broken ? "Not working" : "Online",
      tone: broken ? "err" : "ok",
      fact: `${app.visitors_today} today`,
      note: broken ? "This app does not start." : app.answering ? `${people} opened it today.` : "This app is starting. It opens in a moment.",
      askForFix: broken,
      canPreview: false,
      canPutOnline: false,
    };
  }
  if (app.state === "offline") {
    return { status: "Offline", tone: "default", fact: "", note: "Nobody can open it now.", askForFix: false, canPreview: false, canPutOnline: true };
  }
  if (app.failing && app.has_code) {
    return { status: "Not working", tone: "err", fact: "", note: "This app does not start.", askForFix: true, canPreview: true, canPutOnline: true };
  }
  return app.has_code
    ? { status: "Preview", tone: "info", fact: "", note: "Only you can open it. Try it, and then put it online.", askForFix: false, canPreview: true, canPutOnline: true }
    : { status: "Building", tone: "info", fact: "", note: `${companion} is building this app.`, askForFix: false, canPreview: false, canPutOnline: false };
}

/** The text that the owner sends to the people who use the app. */
export function shareText(address: string, passcode?: string): string {
  return passcode ? `${address}\nPasscode: ${passcode}` : address;
}

/** The text for the owner when a request to the box failed. */
export function failureText(status: number, body: unknown): string {
  const text = body && typeof body === "object" ? (body as { error?: unknown }).error : undefined;
  if (status === 401) return "Sign in to your desktop again, then try once more.";
  if (typeof text === "string" && text) return text;
  return "The box could not do that. Try again in a moment.";
}
