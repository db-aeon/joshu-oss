/** The page of one public app: its name, its address, who gets in, and what the owner can do with it. */
import React, { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, Copy } from "lucide-react";
import { Badge, Button, Input } from "@joshu/jchat";

import { APP_ICONS, DEFAULT_APP_ICON } from "../../../packages/public-app-service/src/shared/appIcons";
import * as api from "./api";
import { ACCESS_LABELS, appView, iconUrl, shareText, type Access, type AppRow } from "./appsView";

/** The question that the page asks before it does something, in the place of the buttons. */
type Question = "online" | "open-to-anyone" | "new-passcode" | "delete";

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => setCopied(false), [text]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      // The browser refused. The text is on the screen, so the owner can select it.
    }
  };
  return (
    <Button variant="outline" size="sm" className="max-[760px]:h-11" onClick={() => void copy()}>
      {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
      <span aria-live="polite">{copied ? "Copied" : label}</span>
    </Button>
  );
}

/** The name of the app. The owner clicks it, types a new one, and presses Enter. */
function AppName({ app, onRename }: { app: AppRow; onRename: (title: string) => Promise<boolean> }) {
  const [text, setText] = useState(app.title);
  const field = useRef<HTMLInputElement>(null);
  const editing = useRef(false);
  useEffect(() => {
    if (!editing.current) setText(app.title);
  }, [app.title]);
  const save = async () => {
    editing.current = false;
    const title = text.trim();
    if (!title || title === app.title || !(await onRename(title))) setText(app.title);
  };
  return (
    <Input
      ref={field}
      aria-label="Name of the app"
      title="Click to change the name"
      maxLength={60}
      value={text}
      className="-ml-2 h-10 flex-1 truncate border-transparent bg-transparent text-xl font-semibold hover:bg-hover focus-visible:bg-surface"
      onFocus={() => (editing.current = true)}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => void save()}
      onKeyDown={(e) => {
        if (e.key === "Enter" && !e.nativeEvent.isComposing) field.current?.blur();
        if (e.key === "Escape") {
          setText(app.title);
          // The new text is on the field only after this event, so the save finds the old name.
          requestAnimationFrame(() => field.current?.blur());
        }
      }}
    />
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-1.5">
      <h2 className="text-sm text-muted-foreground">{label}</h2>
      {children}
    </div>
  );
}

function Confirm({ text, children }: { text: string; children: ReactNode }) {
  return (
    <div role="group" aria-label={text} className="grid gap-3 rounded-lg bg-surface p-4 shadow-sm">
      <p className="text-md">{text}</p>
      <div className="flex flex-wrap gap-2">{children}</div>
    </div>
  );
}

const TALL = "max-[760px]:h-11";

/** All icons that an app can have. A click picks one. */
function IconPicker({ icon, busy, onPick, onCancel }: { icon: string; busy: boolean; onPick: (icon: string) => void; onCancel: () => void }) {
  const current = useRef<HTMLButtonElement>(null);
  useEffect(() => current.current?.focus(), []);
  return (
    <div
      role="group"
      aria-label="Pick an icon"
      className="grid gap-3 rounded-lg bg-surface p-4 shadow-sm"
      onKeyDown={(e) => {
        if (e.key === "Escape") onCancel();
      }}
    >
      <p className="text-md">Pick an icon</p>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(44px,1fr))] gap-1">
        {Object.entries(APP_ICONS).map(([id, { label }]) => (
          <button
            key={id}
            ref={id === icon ? current : undefined}
            type="button"
            title={label}
            aria-label={label}
            aria-pressed={id === icon}
            disabled={busy}
            className="grid h-11 cursor-pointer place-items-center rounded-md hover:bg-hover aria-pressed:bg-selected"
            onClick={() => (id === icon ? onCancel() : onPick(id))}
          >
            <img src={iconUrl(id)} alt="" className="size-8" />
          </button>
        ))}
      </div>
      <div>
        <Button variant="outline" className={TALL} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

/** The owner types an app passcode, or lets the box make one. */
function NewPasscode({ busy, onSave, onCancel }: { busy: boolean; onSave: (own?: string) => void; onCancel: () => void }) {
  const [own, setOwn] = useState("");
  return (
    <form
      aria-label="New passcode"
      className="grid gap-3 rounded-lg bg-surface p-4 shadow-sm"
      onSubmit={(e) => {
        e.preventDefault();
        if (own.trim() && !busy) onSave(own);
      }}
    >
      <p className="text-md">Type your own passcode, or let the box make one. The old one stops working for everybody.</p>
      <Input
        aria-label="Your own passcode"
        placeholder="At least 6 characters"
        autoFocus
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        maxLength={60}
        value={own}
        className={TALL}
        onChange={(e) => setOwn(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") onCancel();
        }}
      />
      <div className="flex flex-wrap gap-2">
        <Button type="submit" className={TALL} disabled={busy || !own.trim()}>
          Use this passcode
        </Button>
        <Button type="button" variant="outline" className={TALL} disabled={busy} onClick={() => onSave()}>
          Make one for me
        </Button>
        <Button type="button" variant="ghost" className={TALL} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

export function AppPage({
  app,
  companion,
  passcode,
  onPasscode,
  onChanged,
  onDeleted,
  onError,
  onAskForFix,
}: {
  app: AppRow;
  companion: string;
  /** A new app passcode, which the page shows one time, or "". */
  passcode: string;
  onPasscode: (passcode: string) => void;
  onChanged: (change: Partial<AppRow> & { name: string }) => void;
  onDeleted: () => void;
  onError: (text: string) => void;
  onAskForFix: () => void;
}) {
  const [question, setQuestion] = useState<Question | null>(null);
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  const view = appView(app, companion);

  /** Do one thing. True when the box did it. */
  const run = async (work: () => Promise<api.Answer>): Promise<boolean> => {
    setBusy(true);
    onError("");
    try {
      const answer = await work();
      setQuestion(null);
      if (answer.passcode) onPasscode(answer.passcode);
      else if (answer.app?.access !== "passcode") onPasscode("");
      if (answer.app) onChanged(answer.app);
      return true;
    } catch (e) {
      onError((e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };
  /** Apart from `run`: the click that ends the edit of the name can be on a button, which must still work. */
  const rename = async (title: string): Promise<boolean> => {
    onError("");
    try {
      const answer = await api.rename(app.name, title);
      // Only the name: another change can be on its way at the same time.
      if (answer.app) onChanged({ name: app.name, title: answer.app.title });
      return true;
    } catch (e) {
      onError((e as Error).message);
      return false;
    }
  };
  const pickIcon = async (icon: string) => {
    setBusy(true);
    onError("");
    try {
      const answer = await api.changeIcon(app.name, icon);
      if (answer.app) onChanged({ name: app.name, icon: answer.app.icon });
      setPicking(false);
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    setBusy(true);
    onError("");
    try {
      await api.deleteApp(app.name);
      onDeleted();
    } catch (e) {
      onError((e as Error).message);
      setBusy(false);
    }
  };
  const putOnline = (access?: Access) => void run(() => api.putOnline(app.name, access));
  const setAccess = (access: Access) => void run(() => api.changeAccess(app.name, access));
  const cancel = (
    <Button variant="outline" className={TALL} onClick={() => setQuestion(null)}>
      Cancel
    </Button>
  );

  return (
    <div className="mx-auto grid w-full max-w-[560px] gap-6 p-6 max-[760px]:p-4">
      <div className="grid gap-1">
        <div className="flex items-center gap-2">
          <button
            type="button"
            aria-label="Change the icon"
            title="Click to change the icon"
            aria-expanded={picking}
            className="-ml-1.5 grid size-11 shrink-0 cursor-pointer place-items-center rounded-md hover:bg-hover aria-expanded:bg-selected"
            onClick={() => setPicking(!picking)}
          >
            <img src={iconUrl(app.icon)} alt="" className="size-8" />
          </button>
          <AppName app={app} onRename={rename} />
          <Badge variant={view.tone}>{view.status}</Badge>
        </div>
        <p className="flex flex-wrap items-center gap-x-3 text-md text-muted-foreground">
          {view.note}
          {view.askForFix ? (
            <Button variant="link" onClick={onAskForFix}>
              Ask {companion} to fix it
            </Button>
          ) : null}
        </p>
      </div>

      {picking ? <IconPicker icon={app.icon ?? DEFAULT_APP_ICON} busy={busy} onPick={(icon) => void pickIcon(icon)} onCancel={() => setPicking(false)} /> : null}

      {app.state === "preview" ? null : (
        <Field label="Address">
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 text-md break-all">{app.address}</span>
            <CopyButton text={app.address} label="Copy" />
          </div>
        </Field>
      )}

      {passcode && question !== "new-passcode" ? (
        <div role="status" className="grid gap-3 rounded-lg bg-info-tint p-4">
          <p className="text-md">
            The passcode is <code className="font-semibold">{passcode}</code>
          </p>
          <p className="text-sm text-ink-2">Copy it now, because it shows this one time. Send it with the address to the people who use the app.</p>
          <div className="flex flex-wrap gap-2">
            <CopyButton text={shareText(app.address, passcode)} label="Copy address and passcode" />
            <Button variant="outline" size="sm" className="max-[760px]:h-11" disabled={busy} onClick={() => setQuestion("new-passcode")}>
              Choose your own
            </Button>
            <Button variant="ghost" size="sm" className="max-[760px]:h-11" onClick={() => onPasscode("")}>
              Done
            </Button>
          </div>
        </div>
      ) : null}

      {app.access ? (
        <Field label="Who gets in">
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Who gets in"
              className={`h-8 min-w-0 flex-1 cursor-pointer max-[640px]:flex-none max-[640px]:w-full rounded-md border border-border bg-surface px-2 text-md text-ink hover:border-border-strong ${TALL}`}
              value={app.access}
              disabled={busy}
              onChange={(e) => {
                const access = e.target.value as Access;
                // A click by mistake must not open an online app to everybody.
                if (access === "anyone" && app.state === "online") setQuestion("open-to-anyone");
                else setAccess(access);
              }}
            >
              <option value="passcode">{ACCESS_LABELS.passcode}</option>
              <option value="anyone">{ACCESS_LABELS.anyone}</option>
            </select>
            {app.has_passcode ? (
              <Button variant="outline" className={TALL} disabled={busy} onClick={() => setQuestion("new-passcode")}>
                New passcode
              </Button>
            ) : null}
          </div>
        </Field>
      ) : null}

      {question === "open-to-anyone" ? (
        <Confirm text="Let anyone with the address open this app?">
          <Button className={TALL} disabled={busy} onClick={() => setAccess("anyone")}>
            Let anyone in
          </Button>
          {cancel}
        </Confirm>
      ) : question === "new-passcode" ? (
        <NewPasscode busy={busy} onSave={(own) => void run(() => api.newPasscode(app.name, own))} onCancel={() => setQuestion(null)} />
      ) : question === "online" ? (
        <Confirm text="Who gets in?">
          <Button variant="outline" className={TALL} disabled={busy} onClick={() => putOnline("passcode")}>
            {ACCESS_LABELS.passcode}
          </Button>
          <Button variant="outline" className={TALL} disabled={busy} onClick={() => putOnline("anyone")}>
            {ACCESS_LABELS.anyone}
          </Button>
          <Button variant="ghost" className={TALL} onClick={() => setQuestion(null)}>
            Cancel
          </Button>
        </Confirm>
      ) : question === "delete" ? null : (
        <div className="flex flex-wrap gap-2">
          {app.state === "online" ? (
            <>
              <Button asChild className={TALL}>
                <a href={app.address} target="_blank" rel="noreferrer">
                  Open app
                </a>
              </Button>
              <Button
                variant="outline"
                className={TALL}
                disabled={busy}
                onClick={() => void run(() => (app.on_desktop ? api.removeFromDesktop(app.name) : api.addToDesktop(app.name)))}
              >
                {app.on_desktop ? "Remove from desktop" : "Add to desktop"}
              </Button>
              <Button variant="outline" className={TALL} disabled={busy} onClick={() => void run(() => api.takeOffline(app.name))}>
                Take offline
              </Button>
            </>
          ) : null}
          {view.canPreview ? (
            <Button asChild variant="outline" className={TALL}>
              <a href={api.previewUrl(app.name)} target="_blank" rel="noreferrer">
                Open preview
              </a>
            </Button>
          ) : null}
          {view.canPutOnline ? (
            <Button className={TALL} disabled={busy} onClick={() => (app.access ? putOnline() : setQuestion("online"))}>
              Put online
            </Button>
          ) : null}
        </div>
      )}

      <div className="border-t border-hairline pt-4">
        {question === "delete" ? (
          <Confirm text={`Delete ${app.title} and what people typed into it? The address stops working for good.`}>
            <Button variant="destructive" className={TALL} disabled={busy} onClick={() => void remove()}>
              Delete app
            </Button>
            {cancel}
          </Confirm>
        ) : (
          <Button variant="ghost" className={`-ml-3 text-err hover:text-err ${TALL}`} disabled={busy} onClick={() => setQuestion("delete")}>
            Delete app
          </Button>
        )}
      </div>
    </div>
  );
}
