/**
 * The icons that the owner can give a public app (change public-app-icons). Each id is the file name of
 * an icon of the shared icon set, `folder` is its folder there, and `label` names what it shows. The
 * Joshu API takes only these ids. No import here, because the desktop app Apps runs this file in a browser.
 *
 * After a change of this list, run scripts/build-arozos-desktop-file-icons.sh: it reads the ids and the
 * folders from here and makes the desktop picture of each icon.
 */
export const APP_ICONS: Readonly<Record<string, { folder: string; label: string }>> = {
  "preferences-system-windows": { folder: "apps", label: "Windows" },
  "accessories-calculator": { folder: "apps", label: "Calculator" },
  "package-x-generic": { folder: "mimetypes", label: "Box" },
  "x-office-calendar": { folder: "mimetypes", label: "Calendar" },
  "appointment-new": { folder: "actions", label: "Clock" },
  "edit-paste": { folder: "actions", label: "Clipboard" },
  "accessories-text-editor": { folder: "apps", label: "Notepad" },
  "x-office-document": { folder: "mimetypes", label: "Document" },
  "x-office-spreadsheet": { folder: "mimetypes", label: "Spreadsheet" },
  "x-office-presentation": { folder: "mimetypes", label: "Presentation" },
  "x-office-address-book": { folder: "mimetypes", label: "Address book" },
  "contact-new": { folder: "actions", label: "Name card" },
  "system-users": { folder: "apps", label: "People" },
  "internet-group-chat": { folder: "apps", label: "Chat" },
  "internet-mail": { folder: "apps", label: "Letter" },
  "internet-news-reader": { folder: "apps", label: "Newspaper" },
  "internet-web-browser": { folder: "apps", label: "Globe" },
  "help-browser": { folder: "apps", label: "Question mark" },
  "dialog-information": { folder: "status", label: "Light bulb" },
  "system-search": { folder: "actions", label: "Magnifying glass" },
  "utilities-system-monitor": { folder: "apps", label: "Monitor with a line" },
  "computer": { folder: "devices", label: "Computer" },
  "printer": { folder: "devices", label: "Printer" },
  "system-file-manager": { folder: "apps", label: "Drawers" },
  "folder": { folder: "places", label: "Folder" },
  "mail-attachment": { folder: "status", label: "Paper clip" },
  "application-certificate": { folder: "mimetypes", label: "Seal" },
  "go-home": { folder: "actions", label: "House" },
  "applications-development": { folder: "categories", label: "Hard hat" },
  "preferences-system": { folder: "categories", label: "Tools" },
  "applications-system": { folder: "categories", label: "Gear" },
  "applications-accessories": { folder: "categories", label: "Scissors and ruler" },
  "applications-graphics": { folder: "categories", label: "Paintbrush" },
  "applications-office": { folder: "categories", label: "Pens" },
  "edit-clear": { folder: "actions", label: "Broom" },
  "user-trash": { folder: "places", label: "Recycling bin" },
  "preferences-desktop-theme": { folder: "apps", label: "Clothes" },
  "image-x-generic": { folder: "mimetypes", label: "Picture" },
  "camera-photo": { folder: "devices", label: "Camera" },
  "applications-multimedia": { folder: "categories", label: "Film clapper" },
  "audio-x-generic": { folder: "mimetypes", label: "Music" },
  "audio-input-microphone": { folder: "devices", label: "Microphone" },
  "applications-games": { folder: "categories", label: "Playing cards" },
  "input-gaming": { folder: "devices", label: "Joystick" },
  "emblem-favorite": { folder: "emblems", label: "Heart" },
  "face-smile": { folder: "emotes", label: "Smile" },
  "start-here": { folder: "places", label: "Footprints" },
  "weather-clear": { folder: "status", label: "Sun" },
};

/** The icon of a public app that nobody gave one. */
export const DEFAULT_APP_ICON = "preferences-system-windows";

export function isAppIcon(value: unknown): value is string {
  return typeof value === "string" && Object.hasOwn(APP_ICONS, value);
}

/** The picture of an icon in the shared icon set, from the root of the desktop address. */
export function appIconPicture(icon: string | null | undefined): string {
  const id = isAppIcon(icon) ? icon : DEFAULT_APP_ICON;
  return `img/tango/${APP_ICONS[id]!.folder}/${id}.png`;
}

/** The same picture with the clear margin of the desktop icons, so it is as big as the icons next to it. */
export function appIconDesktopPicture(icon: string | null | undefined): string {
  return `img/desktop/app_icon/${isAppIcon(icon) ? icon : DEFAULT_APP_ICON}.png`;
}
