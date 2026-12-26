/*
 * The done check (change jchat-motion). It takes the place of the spinner, with the same size, when the steps ended and
 * no step failed. The path is the icon Check of Lucide (ISC), as a path of its own so that it can draw itself.
 */
import * as React from "react";

import { cn } from "../../lib/utils";

/** `draws`: the steps ended while the owner could see the spinner. Without it, the check is there at once. */
function DoneCheck({ draws, className }: { draws: boolean; className?: string }) {
  return (
    <svg aria-hidden data-slot="done-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className={cn("size-3.5 text-muted-foreground", className)}>
      <path d="M4 12l5 5L20 6" pathLength={1} className={draws ? "jc-draws" : undefined} />
    </svg>
  );
}

export { DoneCheck };
