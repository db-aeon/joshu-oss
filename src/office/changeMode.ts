/**
 * The setting "Changes in Office" (change office-companion-edits, design decision 15): whether the
 * companion asks before it changes an open Office file. One value for all files of the box, in the
 * settings file of the Safety app. Only the owner changes it: see the callers of
 * `writeOfficeChangeMode`.
 */

import { readLocalEnv, writeLocalEnvOverrides } from "../safetySettings/localEnv.js";

/** Ask for each change, make the changes without asking, or make no changes. */
export type OfficeChangeMode = "ask" | "apply" | "off";

const KEY = "JOSHU_OFFICE_CHANGES";
const listeners = new Set<(mode: OfficeChangeMode) => void>();

export function isOfficeChangeMode(value: unknown): value is OfficeChangeMode {
  return value === "ask" || value === "apply" || value === "off";
}

export function readOfficeChangeMode(projectRoot: string): OfficeChangeMode {
  const value = readLocalEnv(KEY, projectRoot);
  return isOfficeChangeMode(value) ? value : "ask";
}

export function writeOfficeChangeMode(mode: OfficeChangeMode, projectRoot: string): void {
  writeLocalEnvOverrides({ [KEY]: mode }, projectRoot);
  for (const listener of listeners) listener(mode);
}

/** Tells the open Office windows about a change that the owner made in the Safety app. */
export function onOfficeChangeMode(listener: (mode: OfficeChangeMode) => void): void {
  listeners.add(listener);
}
