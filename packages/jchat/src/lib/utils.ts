import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

// The box UI theme adds the text size "prose" (packages/design-system/box-ui/theme.css). Without this,
// tailwind-merge reads "text-prose" as a color and drops it next to a text color.
const twMerge = extendTailwindMerge({ extend: { theme: { text: ["prose"] } } });

/** Joins class names and lets a later Tailwind class win over an earlier one (the cn helper of shadcn/ui). */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
