/*
 * Input from shadcn/ui (MIT, https://ui.shadcn.com, registry style new-york-v4), adapted to the field of the box
 * UI design language: 32 pixels high, the 8-pixel radius, the surface color, and a stronger edge on hover and focus.
 */
import * as React from "react";

import { cn } from "../../lib/utils";

const Input = React.forwardRef<HTMLInputElement, React.ComponentPropsWithoutRef<"input">>(function Input({ className, type, ...props }, ref) {
  return (
    <input
      ref={ref}
      type={type}
      data-slot="input"
      className={cn(
        "h-8 w-full min-w-0 rounded-md border border-border bg-surface px-2.5 text-md text-ink placeholder:text-faint hover:border-border-strong focus-visible:border-border-strong disabled:cursor-default disabled:bg-sunken disabled:text-faint",
        className,
      )}
      {...props}
    />
  );
});

export { Input };
