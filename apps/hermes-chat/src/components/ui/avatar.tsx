/*
 * Avatar from shadcn/ui (MIT, https://ui.shadcn.com, registry style new-york-v4), cut down to the parts that jChat
 * uses. The fallback shows when the portrait is missing or fails to load.
 */
import * as React from "react";
import { Avatar as AvatarPrimitive } from "radix-ui";

import { cn } from "../../lib/utils";

function Avatar({ className, ...props }: React.ComponentProps<typeof AvatarPrimitive.Root>) {
  return (
    <AvatarPrimitive.Root
      data-slot="avatar"
      className={cn("relative flex size-7 shrink-0 overflow-hidden rounded-(--ui-radius-pill) select-none", className)}
      {...props}
    />
  );
}

function AvatarImage({ className, ...props }: React.ComponentProps<typeof AvatarPrimitive.Image>) {
  return <AvatarPrimitive.Image data-slot="avatar-image" className={cn("aspect-square size-full object-cover", className)} {...props} />;
}

function AvatarFallback({ className, ...props }: React.ComponentProps<typeof AvatarPrimitive.Fallback>) {
  return (
    <AvatarPrimitive.Fallback
      data-slot="avatar-fallback"
      className={cn("flex size-full items-center justify-center rounded-(--ui-radius-pill) bg-sunken text-sm font-semibold text-ink-2", className)}
      {...props}
    />
  );
}

export { Avatar, AvatarImage, AvatarFallback };
