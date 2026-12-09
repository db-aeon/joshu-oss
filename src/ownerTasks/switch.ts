/**
 * Switch `JOSHU_OWNER_PROJECTS` of change owner-projects, off by default. While it is off, the box
 * runs the old paths (realtime goals, nudge reply words, direct owner senders) unchanged.
 */
export function isOwnerProjectsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(1|true|yes|on)$/i.test(String(env.JOSHU_OWNER_PROJECTS ?? "").trim());
}
