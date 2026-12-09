/**
 * Long content that jChat shows in the side panel (change jchat-full-chat, D8).
 *
 * A finished fenced block of more than 40 lines, or an answer of more than 60 lines with headings,
 * shows as a card in the chat and opens in the side panel. The gateway sends no artifact event, so the
 * rule runs on the text, as Hermes Desktop does.
 */

export const ARTIFACT_CODE_LINES = 40;
export const ARTIFACT_DOC_LINES = 60;

export type Artifact = {
  id: string;
  kind: "code" | "document";
  language: string;
  title: string;
  content: string;
  lines: number;
};

export type TextSegment = { kind: "markdown"; text: string } | { kind: "artifact"; artifact: Artifact };

const FENCE = /^(```+|~~~+)\s*([\w+#.-]*)[^\n]*\n([\s\S]*?)\n\1[ \t]*$/gm;

function lineCount(text: string): number {
  return text.length === 0 ? 0 : text.split("\n").length;
}

function titleFor(language: string, content: string): string {
  const firstHeading = /^#{1,3}\s+(.+)$/m.exec(content)?.[1]?.trim();
  if (firstHeading) return firstHeading.slice(0, 80);
  const names: Record<string, string> = { html: "HTML", svg: "SVG", ts: "TypeScript", tsx: "TypeScript", js: "JavaScript", py: "Python", python: "Python", sh: "Shell", bash: "Shell", json: "JSON", sql: "SQL", css: "CSS", md: "Document", markdown: "Document" };
  return `${names[language.toLowerCase()] ?? (language || "Code")}`;
}

/**
 * Split the text of one answer into markdown and artifacts. `messageId` keeps artifact ids stable
 * across re-renders. Only finished fences count, so a block that is still streaming stays in the chat.
 */
export function splitArtifacts(text: string, messageId: string): TextSegment[] {
  const segments: TextSegment[] = [];
  let last = 0;
  let index = 0;
  FENCE.lastIndex = 0;
  for (let match = FENCE.exec(text); match; match = FENCE.exec(text)) {
    const [whole, , language = "", body = ""] = match;
    if (lineCount(body) <= ARTIFACT_CODE_LINES) continue;
    if (match.index > last) segments.push({ kind: "markdown", text: text.slice(last, match.index) });
    segments.push({
      kind: "artifact",
      artifact: {
        id: `${messageId}:${index}`,
        kind: "code",
        language,
        title: titleFor(language, body),
        content: body,
        lines: lineCount(body),
      },
    });
    index += 1;
    last = match.index + whole.length;
  }
  if (segments.length === 0) {
    const lines = lineCount(text.trim());
    if (lines > ARTIFACT_DOC_LINES && /^#{1,3}\s+\S/m.test(text)) {
      const intro = text.trim().split(/\n\s*\n/)[0] ?? "";
      const introIsHeading = /^#/.test(intro);
      return [
        ...(introIsHeading ? [] : [{ kind: "markdown" as const, text: intro }]),
        {
          kind: "artifact",
          artifact: { id: `${messageId}:doc`, kind: "document", language: "markdown", title: titleFor("markdown", text), content: text.trim(), lines },
        },
      ];
    }
    return [{ kind: "markdown", text }];
  }
  if (last < text.length) segments.push({ kind: "markdown", text: text.slice(last) });
  return segments;
}
