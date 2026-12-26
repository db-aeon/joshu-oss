/**
 * The list of past jChat chats: search by title, rename, and delete with a confirmation (spec A7), in the box UI
 * design language (change jchat-box-ui).
 */
import React, { useMemo, useState } from "react";
import { formatSessionWhen } from "@joshu/jchat-ui";
import { Ellipsis, Pencil, Plus, Trash2, X } from "lucide-react";

import {
  Button,
  cn,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Input,
  Spinner,
} from "@joshu/jchat";

export type ChatListItem = {
  id: string;
  title: string;
  lastActiveAt: number | null;
  startedAt: number | null;
  running: boolean;
  messageCount?: number;
  /** The file of a chat in the panel of a desktop app, for example "brief.docx". */
  file?: string;
};

type Props = {
  items: ChatListItem[];
  activeId: string | null;
  loading: boolean;
  error: string;
  /** Reads the list again after a read that failed. */
  onRetry: () => void;
  onNewChat: () => void;
  onOpen: (id: string) => void;
  onRename: (id: string, title: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onClose?: () => void;
};

function whenLabel(item: ChatListItem): string {
  const seconds = item.lastActiveAt ?? item.startedAt;
  return seconds ? formatSessionWhen(seconds) : "";
}

export function Sidebar({ items, activeId, loading, error, onRetry, onNewChat, onOpen, onRename, onDelete, onClose }: Props) {
  const [query, setQuery] = useState("");
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; title: string } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [rowError, setRowError] = useState("");

  const shown = useMemo(() => {
    // A chat with no message yet (for example a microphone that never connected) stays out of the list,
    // unless it is the open chat.
    const used = items.filter((item) => item.id === activeId || item.running || (item.messageCount ?? 1) > 0);
    const q = query.trim().toLowerCase();
    return q ? used.filter((item) => `${item.title || "New chat"} ${item.file ?? ""}`.toLowerCase().includes(q)) : used;
  }, [items, query, activeId]);

  const submitRename = async () => {
    if (!renaming) return;
    const title = renaming.title.trim();
    if (!title) return;
    try {
      setRowError("");
      await onRename(renaming.id, title);
      setRenaming(null);
    } catch (e) {
      setRowError(e instanceof Error ? e.message : String(e));
    }
  };

  const submitDelete = async (id: string) => {
    try {
      setRowError("");
      await onDelete(id);
      setConfirmDelete(null);
    } catch (e) {
      setRowError(e instanceof Error ? e.message : String(e));
    }
  };

  const note = "px-2 py-1.5 text-sm";
  return (
    <aside
      className={cn(
        "flex min-h-0 flex-col gap-3 border-r border-hairline bg-sidebar px-2.5 py-3",
        onClose && "fixed inset-y-0 left-0 z-20 w-[min(300px,86vw)] shadow-xl",
      )}
      aria-label="Past chats"
    >
      <div className="flex items-center gap-1.5">
        <Button variant="outline" className="flex-1 justify-start" onClick={onNewChat}>
          <Plus />
          New chat
        </Button>
        {onClose ? (
          <Button variant="ghost" size="icon" title="Close the list" onClick={onClose}>
            <X />
            <span className="sr-only">Close the list</span>
          </Button>
        ) : null}
      </div>
      <Input type="search" placeholder="Search chats" aria-label="Search chats by title" value={query} onChange={(e) => setQuery(e.target.value)} />
      {rowError ? <div className={cn(note, "text-err")}>{rowError}</div> : null}
      <nav className="-mx-1 flex min-h-0 flex-col gap-px overflow-y-auto px-1">
        {loading && items.length === 0 ? <div className={cn(note, "text-muted-foreground")}>Loading your chats…</div> : null}
        {error ? (
          <div role="alert" className={cn(note, "flex flex-wrap items-center gap-x-2 text-err")}>
            <span>{error}</span>
            <Button variant="link" size="sm" className="h-auto p-0 text-sm max-[760px]:min-h-11 max-[760px]:px-2" onClick={onRetry}>
              Try again
            </Button>
          </div>
        ) : null}
        {!loading && !error && shown.length === 0 ? (
          <div className={cn(note, "text-muted-foreground")}>{query ? "No chat has that in its title." : "Your chats appear here."}</div>
        ) : null}
        {shown.map((item) => {
          const active = item.id === activeId;
          if (renaming?.id === item.id) {
            return (
              <form
                key={item.id}
                className="flex gap-1.5 rounded-md bg-surface p-1.5 shadow-sm"
                onSubmit={(e) => {
                  e.preventDefault();
                  void submitRename();
                }}
              >
                <Input
                  className="h-7"
                  value={renaming.title}
                  aria-label="New name of the chat"
                  autoFocus
                  onChange={(e) => setRenaming({ id: item.id, title: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") setRenaming(null);
                  }}
                />
                <Button type="submit" size="sm">
                  Save
                </Button>
              </form>
            );
          }
          if (confirmDelete === item.id) {
            return (
              <div key={item.id} className="flex flex-col gap-2 rounded-md bg-surface p-2.5 shadow-sm" role="alertdialog" aria-label="Delete this chat?">
                <div className="text-sm">Delete “{item.title || "New chat"}”? A deleted chat cannot be brought back.</div>
                <div className="flex gap-1.5">
                  <Button variant="destructive" size="sm" onClick={() => void submitDelete(item.id)}>
                    Delete
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => setConfirmDelete(null)}>
                    Cancel
                  </Button>
                </div>
              </div>
            );
          }
          return (
            <div key={item.id} className={cn("group/item flex items-center rounded-md hover:bg-hover", active && "bg-selected hover:bg-selected")}>
              <button
                type="button"
                className="flex min-w-0 flex-1 cursor-pointer flex-col items-start rounded-md px-2 py-1.5 text-left"
                onClick={() => onOpen(item.id)}
                aria-current={active ? "page" : undefined}
              >
                <span className={cn("w-full truncate text-md", active ? "text-ink" : "text-ink-2")}>{item.title || "New chat"}</span>
                {item.running ? (
                  <span className="flex items-center gap-1 text-xs text-info">
                    <Spinner className="size-3" />
                    working…
                  </span>
                ) : (
                  <span className="flex w-full gap-2 text-xs text-muted-foreground">
                    {item.file ? <span className="min-w-0 truncate">{item.file}</span> : null}
                    <span className="shrink-0">{whenLabel(item)}</span>
                  </span>
                )}
              </button>
              <DropdownMenu modal={false} open={menuFor === item.id} onOpenChange={(open) => setMenuFor(open ? item.id : null)}>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="icon-sm" className="mr-0.5 text-faint" title="Rename or delete">
                    <Ellipsis />
                    <span className="sr-only">Rename or delete</span>
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onSelect={() => setRenaming({ id: item.id, title: item.title })}>
                    <Pencil />
                    Rename
                  </DropdownMenuItem>
                  <DropdownMenuItem variant="destructive" onSelect={() => setConfirmDelete(item.id)}>
                    <Trash2 />
                    Delete
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          );
        })}
      </nav>
    </aside>
  );
}
