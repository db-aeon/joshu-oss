import type { OwnerMessage } from "../ownerChannel/messageRecord.js";
import type { OwnerProject, OwnerTask } from "./types.js";

/**
 * The project block (design decision 3 of change owner-projects): the short text that each
 * companion turn that answers the owner gets. At most `PROJECT_BLOCK_MAX_CHARS` characters.
 */
export const PROJECT_BLOCK_MAX_CHARS = 4000;

const CHANNEL_WORDS: Record<string, string> = {
  sms: "text message",
  email: "email",
  slack: "Slack",
  telegram: "Telegram",
  jchat: "jChat",
  voice: "a phone call",
  jchat_voice: "a voice chat in jChat",
  team: "a team",
  system: "the box",
};

export type ProjectBlockInput = {
  projects: OwnerProject[];
  tasks: OwnerTask[];
  messages: OwnerMessage[];
  now?: number;
  maxChars?: number;
};

type ProjectLine = {
  project: OwnerProject;
  lastActivity: number;
  open: OwnerTask[];
};

function ms(value: string | null | undefined): number {
  const n = value ? Date.parse(value) : NaN;
  return Number.isFinite(n) ? n : 0;
}

function clip(value: string, max: number): string {
  const one = value.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1).trimEnd()}…` : one;
}

function projectLine(line: ProjectLine): string {
  const counts = { companion: 0, owner: 0, other_person: 0, none: 0 };
  for (const task of line.open) {
    if (task.nextStep === "companion" || task.nextStep === "owner" || task.nextStep === "other_person" || task.nextStep === "none") {
      counts[task.nextStep] += 1;
    }
  }
  const parts: string[] = [];
  if (counts.companion) parts.push(`${counts.companion} in work`);
  if (counts.owner) parts.push(`${counts.owner} wait on the owner`);
  if (counts.other_person) parts.push(`${counts.other_person} wait on another person`);
  // To-dos (change owner-email-companion-turn) are counted apart: nobody acts on them until the owner starts one.
  if (counts.none) parts.push(`${counts.none} to-do${counts.none === 1 ? "" : "s"}`);
  const tasks = line.open
    .slice(0, 4)
    .map((t) => `${clip(t.title, 60)} [${t.taskId}${t.kind === "todo" ? ", to-do" : ""}${t.held ? ", held" : ""}${t.waitsOn ? `, waits on ${clip(t.waitsOn, 30)}` : ""}]`)
    .join("; ");
  return `- ${line.project.name} (slug ${line.project.slug})${parts.length ? `: ${parts.join(", ")}` : ": no open task"}${tasks ? `. Tasks: ${tasks}` : ""}`;
}

/** Build the project block. The most recent projects come first and are kept when the block must shorten. */
export function buildProjectBlock(input: ProjectBlockInput): string {
  const max = input.maxChars ?? PROJECT_BLOCK_MAX_CHARS;
  const openTasks = input.tasks.filter((t) => t.nextStep !== "closed");
  const lines = new Map<string, ProjectLine>();
  for (const project of input.projects) {
    if (project.archived) continue;
    lines.set(project.slug, { project, lastActivity: Math.max(ms(project.createdAt), ms(project.updatedAt)), open: [] });
  }
  for (const task of openTasks) {
    const line = lines.get(task.project);
    if (!line) continue;
    line.open.push(task);
    line.lastActivity = Math.max(line.lastActivity, ms(task.createdAt));
  }
  let last: OwnerMessage | null = null;
  for (const m of input.messages) {
    if (!m.project) continue;
    const line = lines.get(m.project);
    if (line) line.lastActivity = Math.max(line.lastActivity, ms(m.at));
    if (m.direction === "in" && m.channel !== "system" && m.channel !== "team" && (!last || ms(m.at) >= ms(last.at))) last = m;
  }
  // Active projects: a project with an open task, or with an owner message or a task in 30 days.
  const now = input.now ?? Date.now();
  const active = [...lines.values()]
    .filter((l) => l.open.length > 0 || now - l.lastActivity < 30 * 24 * 60 * 60_000)
    .sort((a, b) => b.lastActivity - a.lastActivity || a.project.slug.localeCompare(b.project.slug));

  const head: string[] = [
    "Owner projects (change owner-projects). Use these projects and tasks on every channel. A request that needs a web",
    "search, the browser, several tool calls, or more than a minute is a task: call task_start before any other tool and",
    "do not do the work in this turn. Put new work into one of these projects, a new project that you name, or project",
    "other. Change a task only with the task tools, and say a change only after the tool returned. Ask which one when a",
    "message fits more than one project or open question.",
  ];
  if (last) {
    const name = lines.get(last.project)?.project.name ?? last.project;
    head.push(`The owner talked last about project ${name} (slug ${last.project}) on ${CHANNEL_WORDS[last.channel] ?? last.channel}, at ${last.at}.`);
  }
  const questions = openTasks
    .filter((t) => t.nextStep === "owner" && !t.held)
    .sort((a, b) => ms(b.createdAt) - ms(a.createdAt))
    .slice(0, 6)
    .map((t) => `- [${t.taskId}] ${t.projectName}: ${clip(t.question || t.title, 200)}`);
  const sections: string[] = [head.join(" ")];
  if (questions.length) sections.push(`Open questions to the owner:\n${questions.join("\n")}`);
  // Tasks done in the last 24 hours, with their results, so "anything on Chicago yet?" has an answer.
  const recentDone = input.tasks
    .filter((t) => t.status === "done" && now - ms(t.completedAt ?? t.createdAt) < 24 * 60 * 60_000)
    .sort((a, b) => ms(b.completedAt ?? b.createdAt) - ms(a.completedAt ?? a.createdAt))
    .slice(0, 4)
    .map((t) => `- ${t.projectName}: ${clip(t.title, 80)}. Result: ${clip(t.result || "(no summary)", 240)}`);
  if (recentDone.length) sections.push(`Done in the last 24 hours:\n${recentDone.join("\n")}`);
  const header = sections.join("\n\n");

  const projectLines: string[] = [];
  let used = header.length + "\n\nActive projects:\n".length;
  let left = 0;
  for (const line of active) {
    const s = projectLine(line);
    if (used + s.length + 1 > max - 80) {
      left += 1;
      continue;
    }
    projectLines.push(s);
    used += s.length + 1;
  }
  let block = header;
  if (projectLines.length) block += `\n\nActive projects:\n${projectLines.join("\n")}`;
  else block += "\n\nActive projects: none yet.";
  if (left) block += `\n(${left} older projects are not listed; call project_list for all of them.)`;
  return block.length > max ? block.slice(0, max) : block;
}
