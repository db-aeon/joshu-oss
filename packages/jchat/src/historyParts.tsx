/**
 * What the window shows for the saved messages of a chat that are not on the screen (change jchat-fast-open):
 * a past chat that loads, the top of a chat with older messages, and a step that failed.
 */
import React from "react";
import { CircleAlert } from "lucide-react";

import { Alert, AlertDescription } from "./components/ui/alert";
import { Button } from "./components/ui/button";
import { Spinner } from "./components/ui/spinner";
import { cn } from "./lib/utils";

/** A past chat whose messages are on their way. It takes the place of the screen of a new chat (change jchat-fast-open, D3). */
export function ChatLoading() {
  return (
    <div role="status" className="m-auto flex items-center justify-center gap-2 py-10 text-base text-muted-foreground">
      <Spinner aria-hidden />
      <span>Loading this chat…</span>
    </div>
  );
}

/** Under the narrow width of jChat (760 pixels), the row and its button are a tap target of 44 pixels (change mobile-view). */
const OLDER_ROW = "h-8 shrink-0 max-[760px]:h-11";

/**
 * The place of the row of older messages after the last page came in. The row goes one draw before the
 * messages show, and at the top of the chat no scroll can make up for a row that goes, so the first message
 * would move up for a moment. The empty row keeps the place.
 */
export function OlderMessagesEnd() {
  return <div aria-hidden className={OLDER_ROW} />;
}

/** The top of a chat that has older messages: they load when the owner scrolls here, or with the button. */
export function OlderMessages({ loading, onLoad }: { loading: boolean; onLoad: () => void }) {
  return (
    <div data-jchat-older className={cn("flex items-center justify-center text-sm text-muted-foreground", OLDER_ROW)}>
      {loading ? (
        <span role="status" className="flex items-center gap-2">
          <Spinner aria-hidden />
          Loading older messages…
        </span>
      ) : (
        <Button variant="ghost" size="sm" className="max-[760px]:h-11 max-[760px]:px-4" onClick={onLoad}>
          Show older messages
        </Button>
      )}
    </div>
  );
}

/** A step that failed, in plain words, with a button that does the step again (change jchat-fast-open, D6). */
export function StepError({ text, onRetry }: { text: string; onRetry: () => void }) {
  return (
    <Alert variant="warn" role="alert" className="mx-4 mt-2 w-auto items-center [&>svg]:translate-y-0">
      <CircleAlert aria-hidden />
      <AlertDescription className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span>{text}</span>
        <Button variant="link" size="sm" className="h-auto text-sm max-[760px]:min-h-11 max-[760px]:px-2" onClick={onRetry}>
          Try again
        </Button>
      </AlertDescription>
    </Alert>
  );
}
