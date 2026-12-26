/**
 * The side panel for long code or writing, with Copy and close (spec A5, design D8), in the box UI design language
 * (change jchat-box-ui).
 */
import React, { useState } from "react";
import { Check, Copy, X } from "lucide-react";

import type { Artifact } from "./artifacts";
import { Button } from "./components/ui/button";
import { cn } from "./lib/utils";
import { Markdown } from "./parts";

export function SidePanel({ artifact, onClose, overlay }: { artifact: Artifact; onClose: () => void; overlay?: boolean }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(artifact.content);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };
  const body =
    artifact.kind === "code" ? "```" + artifact.language + "\n" + artifact.content + "\n```" : artifact.content;
  return (
    <section
      className={cn("flex min-h-0 min-w-0 flex-col bg-surface", overlay ? "absolute inset-0 z-30" : "border-l border-hairline")}
      aria-label={artifact.title}
    >
      <header className="flex h-[46px] shrink-0 items-center gap-2 border-b border-hairline px-3">
        <div className="flex min-w-0 flex-1 items-baseline gap-2">
          <span className="truncate text-md font-semibold">{artifact.title}</span>
          <span className="shrink-0 text-sm text-muted-foreground">{artifact.lines} lines</span>
        </div>
        <Button variant="ghost" size="sm" onClick={() => void copy()}>
          {copied ? <Check /> : <Copy />}
          {copied ? "Copied" : "Copy"}
        </Button>
        <Button variant="ghost" size="icon-sm" title="Close" onClick={onClose}>
          <X />
          <span className="sr-only">Close</span>
        </Button>
      </header>
      <div className="jc-panel-body min-h-0 flex-1 overflow-auto px-4 py-3">
        <Markdown text={body} />
      </div>
    </section>
  );
}
