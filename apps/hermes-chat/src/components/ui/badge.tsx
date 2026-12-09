/*
 * Badge from shadcn/ui (MIT, https://ui.shadcn.com, registry style new-york-v4), adapted to the chip of the box UI
 * design language: a 6-pixel radius, 22 pixels high, and one variant for each status (a text color on its tint).
 * A status chip always has a word, so the owner never needs the color alone.
 */
import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "../../lib/utils";

const badgeVariants = cva(
  "inline-flex h-[22px] w-fit shrink-0 items-center gap-1.5 rounded-sm px-2 text-sm font-medium whitespace-nowrap [&>svg]:pointer-events-none [&>svg]:size-3.5",
  {
    variants: {
      variant: {
        default: "bg-sunken text-ink-2",
        outline: "bg-transparent text-ink-2 shadow-[inset_0_0_0_1px_var(--ui-border)]",
        info: "bg-info-tint text-info",
        ok: "bg-ok-tint text-ok",
        warn: "bg-warn-tint text-warn",
        err: "bg-err-tint text-err",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  },
);

function Badge({ className, variant = "default", ...props }: React.ComponentProps<"span"> & VariantProps<typeof badgeVariants>) {
  return <span data-slot="badge" data-variant={variant} className={cn(badgeVariants({ variant }), className)} {...props} />;
}

export { Badge, badgeVariants };
