/*
 * Alert from shadcn/ui (MIT, https://ui.shadcn.com, registry style new-york-v4), adapted to the alert of the box UI
 * design language: no border, the 8-pixel radius, and a tint for each status. The words of the alert say what
 * happened and what to do next, so the color is never the only signal.
 */
import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "../../lib/utils";

const alertVariants = cva(
  "relative grid w-full grid-cols-[0_1fr] items-start gap-y-0.5 rounded-md px-3 py-2.5 text-md has-[>svg]:grid-cols-[16px_1fr] has-[>svg]:gap-x-2 [&>svg]:size-4 [&>svg]:translate-y-0.5 [&>svg]:text-current",
  {
    variants: {
      variant: {
        default: "bg-sunken text-ink-2",
        info: "bg-info-tint text-info",
        warn: "bg-warn-tint text-warn",
        destructive: "bg-err-tint text-err",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  },
);

function Alert({ className, variant, ...props }: React.ComponentProps<"div"> & VariantProps<typeof alertVariants>) {
  return <div data-slot="alert" role="alert" className={cn(alertVariants({ variant }), className)} {...props} />;
}

function AlertDescription({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="alert-description" className={cn("col-start-2 text-ink-2", className)} {...props} />;
}

export { Alert, AlertDescription };
