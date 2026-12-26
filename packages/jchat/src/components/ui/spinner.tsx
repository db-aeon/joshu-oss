/*
 * Spinner from shadcn/ui (MIT, https://ui.shadcn.com, registry style new-york-v4). It shows running work. With
 * reduced motion on, it stands still, and the words next to it still say that the work runs.
 */
import * as React from "react";
import { Loader2Icon } from "lucide-react";

import { cn } from "../../lib/utils";

function Spinner({ className, ...props }: React.ComponentProps<"svg">) {
  return <Loader2Icon aria-hidden className={cn("size-3.5 animate-spin motion-reduce:animate-none", className)} {...props} />;
}

export { Spinner };
