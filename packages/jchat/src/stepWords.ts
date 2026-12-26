/**
 * The words for the steps of the companion: the words of one step, and the one line that stands for a run of steps
 * (change jchat-quiet-thread). Pure functions only, so tests can check the words.
 */
import { calledStep, type ChatPart, type StepPart } from "./chatStore";

/** Words for a step, from the tool name; the owner never sees a raw tool name alone. */
const STEP_LABELS: Record<string, [running: string, done: string]> = {
  web_search: ["Searching the web", "Searched the web"],
  web_extract: ["Reading a page", "Read a page"],
  browser_exec: ["Using the browser", "Used the browser"],
  read_file: ["Reading a file", "Read a file"],
  write_file: ["Writing a file", "Wrote a file"],
  patch: ["Editing a file", "Edited a file"],
  search_files: ["Searching files", "Searched files"],
  terminal: ["Running a command", "Ran a command"],
  execute_code: ["Running code", "Ran code"],
  vision_analyze: ["Looking at the image", "Looked at the image"],
  clarify: ["Asking you", "Asked you"],
  memory: ["Checking memory", "Checked memory"],
  skill_view: ["Reading a skill", "Read a skill"],
  delegate_task: ["Handing off a task", "Handed off a task"],
  desktop_open: ["Opening on your desktop", "Opened on your desktop"],
  todo: ["Updating the plan", "Updated the plan"],
  office_read: ["Reading the file", "Read the file"],
  office_suggest: ["Making suggestions", "Made suggestions"],
};

export function stepLabel(step: StepPart, running = step.status === "running"): string {
  const name = step.name.replace(/^.*\./, "");
  const pair = STEP_LABELS[name];
  if (pair) return running ? pair[0] : pair[1];
  const words = name.replace(/^mcp_/, "").replace(/_/g, " ");
  if (/^mcp_/.test(name)) return running ? `Using ${words}` : `Used ${words}`;
  return running ? `Running ${words}` : `Ran ${words}`;
}

/** The line names at most this many kinds of steps; the others are a count at its end. */
const KINDS_MAX = 3;

/** "Ran a command" for 7 steps is "Ran 7 commands", and "Searched the web" is "Searched the web 7 times". */
function countedLabel(label: string, count: number): string {
  if (count === 1) return label;
  return / a \w+$/.test(label) ? label.replace(/ a (\w+)$/, ` ${count} $1s`) : `${label} ${count} times`;
}

/** The steps of a run that ended, in one line: "Ran 7 commands, read a skill, ran code". */
export function stepsSummary(steps: StepPart[]): string {
  const counts = new Map<string, number>();
  for (const step of steps) {
    const label = stepLabel(calledStep(step), false);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const kinds = [...counts];
  const named = kinds.slice(0, KINDS_MAX).map(([label, count], index) => {
    const words = countedLabel(label, count);
    return index === 0 ? words : words[0].toLowerCase() + words.slice(1);
  });
  const others = kinds.slice(KINDS_MAX).reduce((sum, [, count]) => sum + count, 0);
  if (others > 0) named.push(`${others} more ${others === 1 ? "step" : "steps"}`);
  return named.join(", ");
}

export type StepRunLine = {
  words: string;
  /** What the step works on. Only when the line is about one step. */
  context?: string;
  /** Text at the end of the line. */
  note?: string;
};

/** The line of a run of steps and reasoning: what the companion does now, or what it did when the run ended. */
export function stepRunLine(parts: ChatPart[], working: boolean): StepRunLine {
  const steps = parts.filter((part): part is StepPart => part.type === "step");
  if (working) {
    const now = steps.filter((step) => step.status === "running").pop() ?? parts[parts.length - 1];
    const note = steps.length > 1 ? `${steps.length} steps` : undefined;
    if (now?.type !== "step") return { words: "Thinking…", note };
    const step = calledStep(now);
    return { words: stepLabel(step, true), context: step.context, note };
  }
  if (steps.length === 0) return { words: "Reasoning" };
  const failed = steps.filter((step) => step.status === "failed").length;
  return {
    words: stepsSummary(steps),
    context: steps.length === 1 ? calledStep(steps[0]).context : undefined,
    note: failed > 0 ? `${failed} failed` : undefined,
  };
}
