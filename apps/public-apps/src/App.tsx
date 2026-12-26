/**
 * The desktop app Apps (change public-apps): the public apps of the box on the left, the open one in
 * the middle, and the chat of jChat on the right. On a narrow window the chat takes the place of the list, and
 * on a phone the list and the open app take turns.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ChevronLeft, MessageSquare, Plus } from "lucide-react";
import { Button, Spinner, cn, useIdentity, type JChat } from "@joshu/jchat";

import { listApps } from "./api";
import { AppPage } from "./AppPage";
import { APP_ID, ChatPanel } from "./ChatPanel";
import { appView, iconUrl, type AppRow } from "./appsView";

const REFRESH_MS = 15_000;
/** While the companion works, a new app or a new state shows soon. */
const REFRESH_AT_WORK_MS = 3_000;

function useMedia(query: string): boolean {
  const media = useMemo(() => window.matchMedia(query), [query]);
  return useSyncExternalStore(
    (changed) => {
      media.addEventListener("change", changed);
      return () => media.removeEventListener("change", changed);
    },
    () => media.matches,
  );
}

/**
 * Show a changed shortcut on the open desktop now. The desktop looks for a new or a removed file only
 * every 15 seconds, and it never looks into a file, so it would miss a new name until its next load.
 */
function refreshDesktop(): void {
  try {
    const desktop = window.parent as Window & { refresh?: (done: undefined, noFlash: boolean) => void };
    if (desktop !== window) desktop.refresh?.(undefined, true);
  } catch {
    // The window is in a page of another address.
  }
}

const TONE_TEXT = { default: "text-muted-foreground", info: "text-info", ok: "text-ok", err: "text-err" } as const;

/** What the middle shows. `panel` numbers the chat: it stays when New app becomes the app that the chat made. */
type Open = { name: string | null; panel: number };

export function App() {
  const identity = useIdentity();
  const [apps, setApps] = useState<AppRow[] | null>(null);
  const [problem, setProblem] = useState("");
  const [error, setError] = useState("");
  const [open, setOpen] = useState<Open | null>(null);
  const phone = useMedia("(max-width: 640px)");
  const narrow = useMedia("(max-width: 820px)");
  const [chatShown, setChatShown] = useState(!narrow);
  const [listShown, setListShown] = useState(true);
  /** The app passcodes that the box showed one time, so they stay when the owner looks at another app. */
  const [passcodes, setPasscodes] = useState<Record<string, string>>({});
  const chat = useRef<JChat | null>(null);
  const [chatRunning, setChatRunning] = useState(false);

  useEffect(() => setChatShown(!narrow), [narrow]);

  /** The text of the last failed load. The next load that works takes it away, and no other text. */
  const loadError = useRef("");

  const load = useCallback(async () => {
    try {
      const list = await listApps();
      setApps(list.apps);
      setProblem(list.problem ?? "");
      setError((old) => (old && old === loadError.current ? "" : old));
      loadError.current = "";
    } catch (e) {
      loadError.current = (e as Error).message;
      setError(loadError.current);
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), chatRunning ? REFRESH_AT_WORK_MS : REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [load, chatRunning]);

  const shortcuts = apps && JSON.stringify(apps.filter((a) => a.on_desktop).map((a) => [a.name, a.title, a.icon]));
  const shownShortcuts = useRef<string | null>(null);
  useEffect(() => {
    if (shownShortcuts.current !== null && shownShortcuts.current !== shortcuts) refreshDesktop();
    shownShortcuts.current = shortcuts;
  }, [shortcuts]);

  const show = useCallback((name: string) => {
    setError("");
    setListShown(false);
    setOpen((old) => (old && old.name === name ? old : { name, panel: (old?.panel ?? 0) + 1 }));
  }, []);

  // The first list opens its first app. An open app that is gone (the companion deleted it) gives way to the next one.
  useEffect(() => {
    if (!apps) return;
    setOpen((old) =>
      old && (old.name === null || apps.some((a) => a.name === old.name)) ? old : { name: apps[0]?.name ?? null, panel: (old?.panel ?? 0) + 1 },
    );
  }, [apps]);

  // New app: when the chat made a public app, the box gave the chat to it, and the window goes there.
  useEffect(() => {
    const { relay, chat: state } = chat.current ?? {};
    const sessionId = state?.sessionId;
    if (!apps || open?.name !== null || !relay || !sessionId) return;
    let live = true;
    for (const { name } of apps) {
      relay
        .request<{ sessionId: string | null }>("find", { app: { id: APP_ID, scope: name } })
        .then((found) => {
          if (live && found.sessionId === sessionId) setOpen((old) => (old?.name === null ? { ...old, name } : old));
        })
        .catch(() => undefined); // the next list tries again
    }
    return () => {
      live = false;
    };
  }, [apps, open?.name]);

  const onChat = useCallback((next: JChat) => {
    chat.current = next;
    setChatRunning(next.chat.running);
  }, []);

  const newApp = () => {
    setError("");
    setListShown(false);
    // Each click starts a new chat, also when New app is open already.
    setOpen((old) => ({ name: null, panel: (old?.panel ?? 0) + 1 }));
    setChatShown(true);
  };
  const app = (open?.name && apps?.find((a) => a.name === open.name)) || null;
  const changed = (next: Partial<AppRow> & { name: string }) => setApps((old) => old?.map((a) => (a.name === next.name ? { ...a, ...next } : a)) ?? old);

  if (!apps || !open) {
    return (
      <div className="grid h-dvh place-items-center bg-canvas text-md text-muted-foreground">
        {error ? <p role="alert">{error}</p> : <Spinner aria-label="Loading" />}
      </div>
    );
  }

  const list = (
    <nav aria-label="Your apps" className={cn("flex min-h-0 flex-col gap-3 overflow-y-auto border-r border-hairline bg-sidebar p-3", phone && "border-r-0")}>
      <Button variant="outline" className="max-[760px]:h-11" onClick={newApp}>
        <Plus aria-hidden />
        New app
      </Button>
      <ul className="grid gap-0.5">
        {apps.map((a) => {
          const view = appView(a, identity.name);
          return (
            <li key={a.name}>
              <button
                type="button"
                aria-current={!phone && a.name === open.name ? "page" : undefined}
                className="flex w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-2 text-left hover:bg-hover aria-[current]:bg-selected"
                onClick={() => show(a.name)}
              >
                <img src={iconUrl(a.icon)} alt="" className="size-7 shrink-0" />
                <span className="grid min-w-0 gap-0.5">
                  <span className="truncate text-md font-medium">{a.title}</span>
                  <span className="text-sm text-muted-foreground">
                    <span className={TONE_TEXT[view.tone]}>{view.status}</span>
                    {view.fact ? ` · ${view.fact}` : ""}
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );

  const showList = phone ? listShown : !(narrow && chatShown);
  const showPage = !phone || !listShown;

  return (
    <div
      className={cn(
        "relative grid h-dvh grid-rows-[minmax(0,1fr)] overflow-hidden bg-canvas text-ink",
        phone
          ? "grid-cols-1"
          : !chatShown
            ? "grid-cols-[200px_minmax(0,1fr)]"
            : narrow
              ? "grid-cols-[minmax(0,1fr)_320px]"
              : "grid-cols-[200px_minmax(0,1fr)_clamp(320px,36vw,360px)]",
      )}
    >
      {showList ? list : null}
      {showPage ? (
        <main className="flex min-h-0 min-w-0 flex-col overflow-y-auto">
          {narrow || !chatShown ? (
            <div className="flex shrink-0 items-center gap-2 px-4 pt-3">
              {!showList ? (
                <Button variant="ghost" className="-ml-3 max-[760px]:h-11" onClick={() => (phone ? setListShown(true) : setChatShown(false))}>
                  <ChevronLeft aria-hidden />
                  Your apps
                </Button>
              ) : null}
              <span className="flex-1" />
              {phone || !chatShown ? (
                <Button variant="ghost" className="max-[760px]:h-11" onClick={() => setChatShown(true)}>
                  <MessageSquare aria-hidden />
                  Ask {identity.name}
                </Button>
              ) : null}
            </div>
          ) : null}
          {error || problem ? (
            <p role="alert" className="mx-6 mt-4 rounded-md bg-err-tint px-3 py-2 text-md text-err">
              {error || problem}
            </p>
          ) : null}
          {app ? (
            <AppPage
              key={app.name}
              app={app}
              companion={identity.name}
              passcode={passcodes[app.name] ?? ""}
              onPasscode={(passcode) => setPasscodes((old) => ({ ...old, [app.name]: passcode }))}
              onChanged={changed}
              onError={setError}
              onDeleted={() => {
                setApps((old) => old?.filter((a) => a.name !== app.name) ?? old);
                setListShown(true);
              }}
              onAskForFix={() => {
                setChatShown(true);
                void chat.current?.sendText("This app does not start. Please find out why and fix it.");
              }}
            />
          ) : (
            <div className="m-auto grid max-w-[380px] gap-2 p-6 text-center">
              <h1 className="text-xl font-semibold">{apps.length ? "New app" : "Make an app for other people"}</h1>
              <p className="text-md text-muted-foreground">
                Tell {identity.name} what the app should do, for example a shipping calculator for your team or a quote page for your customers. It shows in your
                list while {identity.name} builds it.
              </p>
            </div>
          )}
        </main>
      ) : null}
      {/* The chat stays loaded while it is hidden, so an answer goes on. */}
      <aside
        aria-label={`Chat with ${identity.name}`}
        hidden={!chatShown}
        className={cn("min-h-0 min-w-0 border-l border-hairline", phone && "absolute inset-0 z-10 border-l-0")}
      >
        <ChatPanel key={open.panel} app={app} identity={identity} onHide={() => setChatShown(false)} onChat={onChat} />
      </aside>
    </div>
  );
}
