/**
 * Image links of a note. Markdown links to an image from the folder of the note, for example
 * `images/chart.png`. The browser would look for that link next to the page of jNotes, so jNotes
 * loads such an image through the ArozOS route /media, as it loads the note itself. Only the
 * address that the browser loads changes. The link in the note stays as it is.
 */
import type { FilesContext, OpenTarget } from "../../shared/fileOpen.js";

/** The ArozOS path of the open note, for example `user:/Desktop/Report/report.md`. */
export function noteArozPath(target: OpenTarget, ctx: FilesContext | null): string {
  if (target.arozFilepath) return target.arozFilepath;
  const desktop = ctx?.arozDesktopPrefix ?? "user:/Desktop";
  const root = target.root === "desktop" ? desktop : (ctx?.arozPathPrefix ?? `${desktop}/joshu's files`);
  return `${root}/${target.relativePath.replace(/^\/+/, "")}`;
}

/** The address that the browser loads for the image link `src` of the note at `notePath`. */
export function resolveImageUrl(src: string, notePath: string | null): string {
  // A web address, a data link, and an address from the site root already work as they are.
  if (!src || !notePath || /^([a-z][a-z0-9+.-]*:|[/\\#?])/i.test(src)) return src;

  let link = src.replace(/[?#].*$/, "");
  try {
    link = decodeURIComponent(link);
  } catch {
    /* A file name with a bare percent sign: use it as it is. */
  }

  const root = notePath.indexOf(":/") + 2;
  const folders = notePath.slice(root).split("/").filter(Boolean).slice(0, -1);
  for (const part of link.split("/")) {
    if (!part || part === ".") continue;
    if (part !== "..") folders.push(part);
    else if (folders.pop() === undefined) return src;
  }
  return `/media?file=${encodeURIComponent(notePath.slice(0, root) + folders.join("/"))}`;
}
