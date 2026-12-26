/**
 * Desktop links (change jchat-desktop-links): finds the names of folders and files of the owner in an
 * answer of the companion. This file reads only the text. `DesktopLink.tsx` asks the box which of the names
 * are really there, and shows those as links.
 */

/** The parts of a markdown tree (mdast) that this file reads. */
type MdNode = { type: string; value?: string; url?: string; children?: MdNode[] };

/** A name that starts like one of these is a place on the desktop of the owner, and it can have spaces. */
const PLACE =
  /(?<![\p{L}\p{N}/])(?:user:\/|joshu:\/\/|(?:file:\/\/)?\/[^\s]*\/files\/users\/|~\/Desktop(?![\p{L}\p{N}])|Desktop\/|joshu['’]s files(?![\p{L}\p{N}]))/u;

/** A path with no spaces, for example `Projects/harbor/plan.md`. Also finds `and/or`, which is never on the disk. */
const SHORT_PATH = /(?<![\p{L}\p{N}/:.@~-])[\p{L}\p{N}_][\p{L}\p{N}_.&+-]*(?:\/[\p{L}\p{N}_.&+-]+)+\/?|(?<![\p{L}\p{N}/:.@~-])[\p{L}\p{N}_][\p{L}\p{N}_.&+-]*\/(?![^\s])/u;

/** The rest of the name after the start of a place: at most 12 more words of the same line. */
const WORDS = /\S*(?:[^\S\n]+\S+){0,12}/u;
const END_MARKS = /[.,;:!?)\]}"'’”»…*]+$/u;

/** The address of a link that this file made. `.invalid` never reaches a server (RFC 2606). */
const MARK = "https://desktop-link.invalid/";

export type DesktopMark =
  /**
   * Text of the answer with a possible name in it. How much of it is a name depends on what is on the disk.
   * `whole`: the companion wrote the text in bold, so all of it can be one name.
   */
  | { kind: "text"; text: string; whole?: boolean }
  /** The target of a markdown link. */
  | { kind: "target"; name: string };

function markUrl(mark: DesktopMark): string {
  return `${MARK}?${new URLSearchParams(mark.kind === "text" ? { text: mark.text, ...(mark.whole ? { whole: "1" } : {}) } : { name: mark.name })}`;
}

/** What a link of `markDesktopLinks` carries, or null for each other link. */
export function readDesktopMark(href: string | undefined): DesktopMark | null {
  if (!href?.startsWith(MARK)) return null;
  const params = new URL(href).searchParams;
  const text = params.get("text");
  if (text !== null) return params.has("whole") ? { kind: "text", text, whole: true } : { kind: "text", text };
  const name = params.get("name");
  return name === null ? null : { kind: "target", name };
}

/** The names that a text can start with, the longest one first: a name can have spaces, and a sentence can go on after it. */
export function namesAtStart(text: string): string[] {
  const names = new Set<string>();
  const add = (candidate: string) => {
    // A name can end in a mark, for example `Plan (final)`, so both forms count.
    for (const name of [candidate.replace(/[.,;:!?]+$/u, ""), candidate.replace(END_MARKS, "")]) if (name) names.add(name);
  };
  add(text);
  for (const space of [...text.matchAll(/\s+/gu)].reverse()) add(text.slice(0, space.index));
  return [...names].sort((a, b) => b.length - a.length);
}

/** The first match at or after `from`. It searches the whole text, so the pattern sees the character before the match. */
function matchFrom(pattern: RegExp, text: string, from: number): RegExpExecArray | null {
  const search = new RegExp(pattern.source, "gu");
  search.lastIndex = from;
  return search.exec(text);
}

export type DesktopName = {
  /** Where the name starts in the text. */
  start: number;
  /** Where to look for the next name when no name at `start` is on the disk. */
  end: number;
  /** The names that can start there, the longest one first. */
  names: string[];
};

/** The first place at or after `from` where a name can start, or null. */
export function nextDesktopName(text: string, from = 0): DesktopName | null {
  const place = matchFrom(PLACE, text, from);
  const short = matchFrom(SHORT_PATH, text, from);
  const first = place && (!short || place.index <= short.index) ? place : short;
  if (!first) return null;
  const start = first.index;
  const matched = start + first[0].length;
  const words = matchFrom(WORDS, text, matched)?.[0] ?? "";
  const end = matched + (/^\S*/.exec(words)?.[0].length ?? 0);
  return { start, end, names: namesAtStart(text.slice(start, matched + words.length)) };
}

/** The name in the target of a markdown link, or null when the link goes to a web page or to a route of the box. */
export function nameInTarget(url: string): string | null {
  if (/^(?:user:\/|joshu:\/\/|~\/)/.test(url)) return url;
  const onBox = url.replace(/^file:\/\//, "");
  if (onBox.startsWith("/")) return onBox.includes("/files/users/") ? onBox : null;
  return /^(?:[a-z][a-z0-9+.-]*:|#|\?)/i.test(onBox) || !onBox ? null : onBox;
}

/** A bold text that can be one name: it has a slash, or it ends in a file type. One word, such as "Research", does not count. */
const BOLD_NAME = /\/|\.[a-z][a-z0-9]{0,9}[.,;:!?]*$/iu;

/** The names that a whole text can be: with and without the mark at its end. */
export function namesOfWhole(text: string): string[] {
  const name = text.trim();
  return [...new Set([name, name.replace(/[.,;:!?]+$/u, "")])].filter(Boolean);
}

/** A remark plugin that marks each text with a possible name in it, and each link whose target is a name. */
export function markDesktopLinks() {
  const visit = (node: MdNode): void => {
    if (!node.children) return;
    node.children = node.children.flatMap((child): MdNode[] => {
      if (child.type === "link") {
        const name = nameInTarget(child.url ?? "");
        return [name === null ? child : { ...child, url: markUrl({ kind: "target", name }) }];
      }
      if (child.type !== "text") {
        visit(child);
        return [child];
      }
      const text = child.value ?? "";
      const whole = node.type === "strong" && node.children?.length === 1 && BOLD_NAME.test(text);
      return [whole || nextDesktopName(text) ? { type: "link", url: markUrl({ kind: "text", text, whole }), children: [child] } : child];
    });
  };
  return visit;
}

/**
 * Markdown ends the target of a link at the first space, so `[plan](user:/Desktop/joshu's files/plan.md)` is not
 * a link. Put the targets that are places on the desktop in `<...>`, where markdown takes spaces.
 */
export function wrapSpacedTargets(markdown: string): string {
  return markdown.replace(
    /\]\(((?:user:\/|joshu:\/\/|(?:file:\/\/)?\/[^\s()]*\/files\/users\/|~\/|Desktop\/|joshu['’]s files\/)[^()<>\n]*(?:\([^()<>\n]*\)[^()<>\n]*)*)\)/gu,
    (whole, target: string) => (/\s/.test(target) ? `](<${target}>)` : whole),
  );
}

export type BoxPage = { kind: "name"; name: string } | { kind: "page"; pathname: string };

/**
 * What a web link to the box itself means: a file (`/media?file=user:/...`), a whiteboard (`/joshu/whiteboard?path=...`),
 * the start page of an app, or null. A whiteboard link with `open` shows one media card, so it stays a web page.
 */
export function boxPageOf(href: string | undefined, origin: string): BoxPage | null {
  let url: URL;
  try {
    url = new URL(href ?? "", origin);
  } catch {
    return null;
  }
  if (url.origin !== origin) return null;
  const file = url.searchParams.get("file");
  if (/^\/media(?:\/download)?\/?$/.test(url.pathname) && file?.startsWith("user:/")) return { kind: "name", name: file };
  const board = url.searchParams.get("path");
  if (url.pathname === "/joshu/whiteboard" && board && !url.searchParams.has("open")) return { kind: "name", name: board };
  if (url.search || url.hash || !/^\/[^/]+\/(?:index\.html)?$/.test(url.pathname)) return null;
  return { kind: "page", pathname: url.pathname };
}
