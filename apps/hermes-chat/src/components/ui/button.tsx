/*
 * Button from shadcn/ui (MIT, https://ui.shadcn.com, registry style new-york-v4), adapted to the box UI tokens:
 * control heights of 28 and 32 pixels, the 8-pixel radius, no hover transition, no dark: classes (the tokens
 * switch), the focus ring from the base styles in app.css, and forwardRef for React 18.
 */
import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { Slot } from "radix-ui";

import { cn } from "../../lib/utils";

const buttonVariants = cva(
  "inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-md border border-transparent text-md font-medium whitespace-nowrap disabled:cursor-default disabled:border-hairline disabled:bg-sunken disabled:text-faint [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground hover:bg-brand-hover",
        destructive: "bg-err-tint text-err hover:bg-selected",
        outline: "border-border bg-surface text-ink hover:bg-hover",
        secondary: "bg-sunken text-ink hover:bg-hover",
        ghost: "text-ink-2 hover:bg-hover hover:text-ink",
        link: "h-auto px-0 text-brand underline underline-offset-2 hover:text-brand-hover",
      },
      size: {
        default: "h-8 px-3",
        sm: "h-7 px-2.5 text-sm",
        lg: "h-10 px-4 text-base",
        // Under the narrow width of jChat (760 pixels, App.tsx), an icon button is a tap target of 44 pixels
        // (change mobile-view).
        icon: "size-8 max-[760px]:size-11",
        "icon-sm": "size-7 max-[760px]:size-11",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

// forwardRef, because jChat runs on React 18, where a ref is not a prop. Radix needs the ref of a trigger button
// (for example the menu of a past chat) to place its popup.
const Button = React.forwardRef<
  HTMLButtonElement,
  React.ComponentPropsWithoutRef<"button"> &
    VariantProps<typeof buttonVariants> & {
      asChild?: boolean;
    }
>(function Button({ className, variant = "default", size = "default", asChild = false, ...props }, ref) {
  const Comp = asChild ? Slot.Root : "button";
  return (
    <Comp
      ref={ref}
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  );
});

export { Button, buttonVariants };
