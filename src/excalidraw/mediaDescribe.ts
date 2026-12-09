/**
 * The description of a picture or a video that the owner dropped on a whiteboard. One model
 * call looks at the thumbnail and writes a few sentences. The call uses no-training routing,
 * because the picture is a file of the owner.
 */
import type { CwmMediaKind, CwmObject } from "@joshu/whiteboard-cwm";
import { readFile } from "node:fs/promises";

import { JOSHU_OPENROUTER_SESSION_SEARCH_MODEL, withOpenRouterDataPolicy, joshuOpenRouterHeaders } from "../joshuOpenRouterDefaults.js";
import type { CwmMediaService } from "./media.js";

const MAX_DESCRIPTION_LENGTH = 600;
const REQUEST_TIMEOUT_MS = 60_000;

export const MEDIA_DESCRIBE_INSTRUCTION =
  "Describe what this picture shows in three to five short sentences: the subject, the setting, " +
  "any visible text or logos, the style, and the main colors. Write plain sentences with no list " +
  "and no opening phrase such as \"This image shows\".";

export interface MediaDescribeDependencies {
  readonly fetchImpl?: typeof fetch;
  /** Without a key, the box makes no call, and the media card keeps its file name. */
  readonly apiKey?: string;
  readonly model?: string;
  readonly baseUrl?: string;
}

/** The model that describes a picture. It must take a picture as input. */
export function resolveMediaDescribeModel(): string {
  return process.env.JOSHU_MEDIA_DESCRIBE_MODEL?.trim() || JOSHU_OPENROUTER_SESSION_SEARCH_MODEL;
}

/** The request body for OpenRouter, with no-training routing. Exported for tests. */
export function buildDescribeRequest(
  model: string,
  jpegBase64: string,
  mediaKind: CwmMediaKind,
): Record<string, unknown> {
  const subject = mediaKind === "video" ? "The picture is one frame of a video. " : "";
  return withOpenRouterDataPolicy({
    model,
    max_tokens: 300,
    temperature: 0.2,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: `${subject}${MEDIA_DESCRIBE_INSTRUCTION}` },
          { type: "image_url", image_url: { url: `data:image/jpeg;base64,${jpegBase64}` } },
        ],
      },
    ],
  });
}

function cleanDescription(raw: string): string {
  const text = raw.replace(/\s+/g, " ").trim();
  if (text.length <= MAX_DESCRIPTION_LENGTH) return text;
  // Cut at the end of the last whole sentence that fits.
  const cut = text.slice(0, MAX_DESCRIPTION_LENGTH);
  const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
  return end > 80 ? cut.slice(0, end + 1) : cut;
}

/** Ask the model for the description of a thumbnail. Null when no description could be made. */
export async function describeThumbnail(
  thumbnailPath: string,
  mediaKind: CwmMediaKind,
  deps: MediaDescribeDependencies = {},
): Promise<string | null> {
  const apiKey = deps.apiKey ?? process.env.OPENROUTER_API_KEY?.trim() ?? "";
  if (!apiKey) return null;
  const jpeg = await readFile(thumbnailPath);
  const baseUrl = (deps.baseUrl ?? "https://openrouter.ai/api/v1").replace(/\/$/, "");
  const response = await (deps.fetchImpl ?? fetch)(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      ...joshuOpenRouterHeaders("whiteboard-media"),
    },
    body: JSON.stringify(
      buildDescribeRequest(deps.model ?? resolveMediaDescribeModel(), jpeg.toString("base64"), mediaKind),
    ),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`description model answered HTTP ${response.status}`);
  }
  const json = (await response.json()) as {
    choices?: { message?: { content?: string } }[];
    error?: { message?: string };
  };
  if (json.error?.message) throw new Error(json.error.message);
  const description = cleanDescription(json.choices?.[0]?.message?.content ?? "");
  return description || null;
}

/**
 * Describe the picture or the video of one media card and write the description to the media
 * card. A media card with no thumbnail, an audio file, and a failed call keep the file name.
 */
export async function describeUploadedMediaCard(
  media: CwmMediaService,
  input: { readonly path: string; readonly card: CwmObject },
  deps: MediaDescribeDependencies = {},
): Promise<string | null> {
  const mediaKind = input.card.media?.mediaKind;
  if (mediaKind === undefined || mediaKind === "audio" || input.card.media?.thumbnail === undefined) {
    return null;
  }
  const thumbnail = await media.resolveMediaCardFile(input.path, input.card.id, "thumbnail");
  const description = await describeThumbnail(thumbnail.absolutePath, mediaKind, deps);
  if (description === null) return null;
  await media.describeMediaCard({ path: input.path, id: input.card.id, description });
  return description;
}
