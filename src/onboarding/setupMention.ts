/**
 * Setup mention (openspec/glossary.md): while a required setup step is open, the companion ends
 * one reply each day on each channel with one sentence about the first open required setup step.
 * When required setup is done, the companion names each open setup tip once, at most one setup tip
 * each day over all channels.
 * No LLM: the sentence is field `mention` of the setup step in factory/onboarding-prompts.yaml.
 */
import { getOwnerTimeAnchor } from "../ownerLocalTime.js";
import { evaluateOnboardingPredicate } from "./promptPredicates.js";
import { listActiveOnboardingPrompts } from "./promptRegistry.js";
import { readOnboardingPromptState, shouldSuppressPrompt, writeOnboardingPromptState } from "./promptState.js";

export type SetupMentionChannel = "jchat" | "sms" | "pstn_voice" | "slack" | "telegram" | "email";

const SETUP_MENTION_CHANNELS = new Set<string>(["jchat", "sms", "pstn_voice", "slack", "telegram", "email"]);

export function isSetupMentionChannel(channel: string): channel is SetupMentionChannel {
  return SETUP_MENTION_CHANNELS.has(channel);
}

type SetupMentionTarget = { mention: string; tipId?: string };

/** The first open required setup step, or null when required setup is done. */
async function firstOpenRequiredMention(projectRoot: string): Promise<string | null> {
  const state = readOnboardingPromptState(projectRoot);
  for (const prompt of await listActiveOnboardingPrompts(projectRoot)) {
    if (prompt.type !== "required" || !prompt.mention) continue;
    if (shouldSuppressPrompt(state, prompt.id)) continue;
    if (await evaluateOnboardingPredicate(prompt.completeWhen, projectRoot)) continue;
    return prompt.mention;
  }
  return null;
}

/** The first open setup tip that was never mentioned, or null. A tip with `showWhen` must also pass that check. */
async function firstUnmentionedTip(projectRoot: string): Promise<SetupMentionTarget | null> {
  const state = readOnboardingPromptState(projectRoot);
  for (const prompt of await listActiveOnboardingPrompts(projectRoot)) {
    if (prompt.type !== "tip" || !prompt.mention) continue;
    if (state.tipMentions?.[prompt.id]) continue;
    if (shouldSuppressPrompt(state, prompt.id)) continue;
    if (prompt.showWhen && !(await evaluateOnboardingPredicate(prompt.showWhen, projectRoot))) continue;
    if (await evaluateOnboardingPredicate(prompt.completeWhen, projectRoot)) continue;
    return { mention: prompt.mention, tipId: prompt.id };
  }
  return null;
}

/** The sentence of the first open required setup step, or null when required setup is done. */
export async function firstOpenSetupMention(projectRoot = process.cwd()): Promise<string | null> {
  return firstOpenRequiredMention(projectRoot);
}

/** What `channel` should mention now: open required setup (once a day on each channel), else one setup tip a day. */
async function dueSetupMention(
  projectRoot: string,
  channel: SetupMentionChannel,
  now: Date,
): Promise<SetupMentionTarget | null> {
  const today = getOwnerTimeAnchor(projectRoot, now).localDate;
  const state = readOnboardingPromptState(projectRoot);
  const required = await firstOpenRequiredMention(projectRoot);
  if (required) return state.mentions?.[channel] === today ? null : { mention: required };
  if (Object.values(state.tipMentions ?? {}).includes(today)) return null;
  return firstUnmentionedTip(projectRoot);
}

/** The setup mention of `channel` when one is due today; records nothing. */
export async function peekSetupMention(
  projectRoot: string,
  channel: SetupMentionChannel,
  now = new Date(),
): Promise<string | null> {
  return (await dueSetupMention(projectRoot, channel, now))?.mention ?? null;
}

function saveMention(projectRoot: string, channel: SetupMentionChannel, target: SetupMentionTarget, now: Date): boolean {
  const today = getOwnerTimeAnchor(projectRoot, now).localDate;
  const state = readOnboardingPromptState(projectRoot);
  const next = target.tipId
    ? { ...state, tipMentions: { ...state.tipMentions, [target.tipId]: today } }
    : { ...state, mentions: { ...state.mentions, [channel]: today } };
  try {
    writeOnboardingPromptState(next, projectRoot);
    return true;
  } catch (err) {
    console.warn(`[onboarding] setup mention date not saved: ${(err as Error).message}`);
    return false;
  }
}

/**
 * Record that `channel` got the setup mention that is due now (a required step for that channel and day,
 * or a setup tip for good). Returns false when nothing was due or the date was not saved.
 */
export async function recordSetupMention(
  projectRoot: string,
  channel: SetupMentionChannel,
  now = new Date(),
): Promise<boolean> {
  const target = await dueSetupMention(projectRoot, channel, now);
  return target ? saveMention(projectRoot, channel, target, now) : false;
}

/**
 * The setup mention for one turn on `channel`. Records the date when it returns a sentence, so the next
 * call returns null until another mention is due.
 */
export async function takeSetupMention(
  projectRoot: string,
  channel: SetupMentionChannel,
  now = new Date(),
): Promise<string | null> {
  const target = await dueSetupMention(projectRoot, channel, now);
  if (!target) return null;
  // Without a stored date the mention would repeat on every turn. Skip it.
  return saveMention(projectRoot, channel, target, now) ? target.mention : null;
}

/** Context line for the companion. The caller adds it to the turn as a system message. */
export function setupMentionInstruction(mention: string): string {
  return `Setup reminder: end your reply with this one sentence, in your own voice: ${mention}`;
}
