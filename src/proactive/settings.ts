/**
 * The owner changes the nudge settings in plain words (change owner-projects, task 8.2, spec
 * owner-nudge "The owner changes the nudge settings in plain words"). The companion reads what the
 * owner wants and calls the tool `nudge_settings`, which posts here. No reply word is parsed.
 */
import { applyKeyword, type FeedbackKeyword } from "./feedback.js";
import { readProactiveState, writeProactiveState } from "./state.js";
import type { ProactiveState } from "./types.js";

export type NudgeSettingsChange = {
  /** "more": one more nudge each day (at most 5). "fewer": at most one nudge each day. */
  nudges?: "more" | "fewer";
  /** Nudges in the evening are allowed (true) or not (false). */
  evenings?: boolean;
  /** Nudges on weekends are allowed (true) or not (false). */
  weekends?: boolean;
};

export type NudgeSettings = { dailyCap: number; evenings: boolean; weekends: boolean };

/** Read a change from a request body. Returns null when the body changes nothing. */
export function parseNudgeSettingsChange(body: unknown): NudgeSettingsChange | null {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const out: NudgeSettingsChange = {};
  const nudges = typeof b.nudges === "string" ? b.nudges.trim().toLowerCase() : "";
  if (nudges === "more") out.nudges = "more";
  else if (nudges === "fewer" || nudges === "less") out.nudges = "fewer";
  const flag = (v: unknown): boolean | undefined =>
    v === true || v === "true" || v === "on" ? true : v === false || v === "false" || v === "off" ? false : undefined;
  const evenings = flag(b.evenings);
  const weekends = flag(b.weekends);
  if (evenings !== undefined) out.evenings = evenings;
  if (weekends !== undefined) out.weekends = weekends;
  return Object.keys(out).length ? out : null;
}

/** Apply a change to the proactive state, with the same rules as the old reply words. */
export function applyNudgeSettingsChange(state: ProactiveState, change: NudgeSettingsChange): ProactiveState {
  const words: FeedbackKeyword[] = [];
  if (change.nudges === "more") words.push("MORE");
  if (change.nudges === "fewer") words.push("LESS");
  if (change.evenings !== undefined) words.push(change.evenings ? "EVENINGS_OK" : "NO_EVENINGS");
  if (change.weekends !== undefined) words.push(change.weekends ? "WEEKENDS_OK" : "NO_WEEKENDS");
  return words.reduce(applyKeyword, state);
}

export function nudgeSettingsOf(state: ProactiveState): NudgeSettings {
  return { dailyCap: state.dailyCap, evenings: state.preferences.allowEvenings, weekends: state.preferences.allowWeekends };
}

/** Read, change, and write the nudge settings of the box. Returns the settings after the change. */
export function changeNudgeSettings(projectRoot: string, change: NudgeSettingsChange, timezone?: string): NudgeSettings {
  const next = applyNudgeSettingsChange(readProactiveState(projectRoot, timezone), change);
  writeProactiveState(next, projectRoot);
  return nudgeSettingsOf(next);
}
