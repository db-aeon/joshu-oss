/**
 * The parts of a note that the Milkdown editor does not know, and that Joshu and the File Brain
 * read: the front matter at the top, and wiki links such as `[[Acme]]`.
 */

/** Splits the front matter from the text of a note. The two parts together are the note. */
export function splitFrontMatter(markdown: string): { frontMatter: string; body: string } {
  const match = /^\uFEFF?---[ \t]*\r?\n(?:[^\r\n]*\r?\n)*?---[ \t]*(?:\r?\n[ \t]*)*(?:\r?\n|$)/.exec(markdown);
  // Front matter starts with a field. A rule at the top of a note, without a field, is text.
  if (!match || !/^\uFEFF?---[ \t]*\r?\n[ \t]*[\w-]+[ \t]*:/.test(match[0])) return { frontMatter: "", body: markdown };
  return { frontMatter: match[0], body: markdown.slice(match[0].length) };
}

/** Takes back the backslashes that the Markdown writer puts into a wiki link. */
export function keepWikiLinks(text: string): string {
  return text.replace(/\\\[\\\[((?:[^[\]\n\\]|\\.)+)\\?\]\\?\]/g, (_all, name: string) => `[[${name.replace(/\\([!-/:-@[-`{-~])/g, "$1")}]]`);
}
