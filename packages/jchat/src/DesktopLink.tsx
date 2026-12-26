/**
 * Desktop links in an answer of the companion (change jchat-desktop-links): a name of a folder, a file, or an app
 * of the owner opens it on the desktop, as a double-click on its icon does.
 */
import React, { Children, createContext, isValidElement, useContext, useEffect, useState, type ComponentProps, type MouseEvent, type ReactNode } from "react";
import { defaultComponents } from "streamdown";

import { appOfPage, openDesktopItem, type DesktopItem } from "./desktopActions";
import { boxPageOf, namesOfWhole, nextDesktopName, readDesktopMark, type DesktopName } from "./desktopLinks";
import { knownDesktopItem, locateDesktopItem } from "./desktopLookup";
import { useJChatUi } from "./jchatContext";

/** An answer that streams changes its last name with each word, so ask only for a name that stays. */
const SETTLE_MS = 300;

type Found = { name: string; item: DesktopItem };

function firstKnown(names: string[]): Found | null {
  for (const name of names) {
    const item = knownDesktopItem(name);
    if (item) return { name, item };
  }
  return null;
}

/** The first of the names that is there. A name that is not there gets a new look when a turn ends. */
function useDesktopItem(names: string[]): Found | null {
  const { running } = useJChatUi();
  const key = names.join("\n");
  const [result, setResult] = useState<{ key: string; found: Found | null }>(() => ({ key, found: firstKnown(names) }));
  const found = result.key === key ? result.found : firstKnown(names);
  const settled = found !== null;
  useEffect(() => {
    if (settled || !key) return;
    let current = true;
    const timer = setTimeout(async () => {
      const wanted = key.split("\n");
      const items = await Promise.all(wanted.map(locateDesktopItem));
      const index = items.findIndex((item) => item !== null);
      const item = items[index];
      if (current && item) setResult({ key, found: { name: wanted[index], item } });
    }, SETTLE_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [key, settled, running]);
  return found;
}

/** True inside a link, where a name must not become a second link. */
const InsideLink = createContext(false);

/** The address of an item, for a click that opens a new browser tab. */
function addressOf(item: DesktopItem): string {
  if (item.kind === "folder") return `/SystemAO/file_system/file_explorer.html#${encodeURIComponent(item.path)}`;
  return item.kind === "app" ? "#" : `/media?file=${encodeURIComponent(item.path)}`;
}

const OPENS: Record<DesktopItem["kind"], string> = {
  folder: "Open this folder on your desktop",
  file: "Open this file on your desktop",
  app: "Open this app on your desktop",
};

function ItemLink({ found, children }: { found: Found; children: ReactNode }) {
  const ui = useJChatUi();
  const open = async (event: MouseEvent) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    // The owner or the companion can move a file after the answer, so look again.
    const item = await locateDesktopItem(found.name);
    if (!item) ui.notify(`"${found.item.path.split("/").pop()}" is not there anymore.`);
    else if (!(await openDesktopItem(item))) ui.notify("This opens only on your Joshu desktop.");
  };
  return (
    <a data-streamdown="link" data-desktop-link className="cursor-pointer underline wrap-anywhere" href={addressOf(found.item)} title={OPENS[found.item.kind]} onClick={(e) => void open(e)}>
      <InsideLink.Provider value={true}>{children}</InsideLink.Provider>
    </a>
  );
}

/** Content that opens the first of the names that is there. When none is, `otherwise`, or the content alone. */
export function DesktopLink({ names, otherwise, children }: { names: string[]; otherwise?: ReactNode; children: ReactNode }) {
  const found = useDesktopItem(names);
  return found ? <ItemLink found={found}>{children}</ItemLink> : <>{otherwise ?? children}</>;
}

/** Text from `from` on, with each name that is on the disk as a link. */
function DesktopText({ text, from = 0 }: { text: string; from?: number }) {
  const next = nextDesktopName(text, from);
  if (!next) return <>{text.slice(from)}</>;
  return (
    <>
      {text.slice(from, next.start)}
      <DesktopTextName text={text} name={next} />
    </>
  );
}

/** The name as a link when it is on the disk, and then the rest of the text. */
function DesktopTextName({ text, name }: { text: string; name: DesktopName }) {
  const found = useDesktopItem(name.names);
  const end = found ? name.start + found.name.length : name.end;
  const own = text.slice(name.start, end);
  return (
    <>
      {found ? <ItemLink found={found}>{own}</ItemLink> : own}
      <DesktopText text={text} from={end} />
    </>
  );
}

/** A link to the start page of an app of the box opens the app on the desktop. */
function AppPageLink({ href, pathname, children }: { href: string; pathname: string; children: ReactNode }) {
  const open = async (event: MouseEvent) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    const app = await appOfPage(pathname);
    if (!app || !(await openDesktopItem(app))) window.open(href, "_blank", "noreferrer");
  };
  return (
    <a data-streamdown="link" className="cursor-pointer underline wrap-anywhere" href={href} onClick={(e) => void open(e)}>
      <InsideLink.Provider value={true}>{children}</InsideLink.Provider>
    </a>
  );
}

const WebLink = defaultComponents.a;
const InlineCode = defaultComponents.code;

function MarkdownLink(props: ComponentProps<"a">) {
  const mark = readDesktopMark(props.href);
  if (mark?.kind === "text") {
    const text = <DesktopText text={mark.text} />;
    return mark.whole ? <DesktopLink names={namesOfWhole(mark.text)} otherwise={text}>{mark.text}</DesktopLink> : text;
  }
  if (mark) return <DesktopLink names={[mark.name]}>{props.children}</DesktopLink>;
  const page = boxPageOf(props.href, window.location.origin);
  const web = (
    <InsideLink.Provider value={true}>
      <WebLink {...props} />
    </InsideLink.Provider>
  );
  if (page?.kind === "name") return <DesktopLink names={[page.name]} otherwise={web}>{props.children}</DesktopLink>;
  if (page) return <AppPageLink href={props.href ?? ""} pathname={page.pathname}>{props.children}</AppPageLink>;
  return web;
}

/** The text of a part. While an answer streams, each word is in a `span` of its own, so that it can fade in. */
function textOf(node: ReactNode): string {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return Children.toArray(node).map(textOf).join("");
  return isValidElement<{ children?: ReactNode }>(node) ? textOf(node.props.children) : "";
}

function MarkdownInlineCode(props: ComponentProps<"code">) {
  const inside = useContext(InsideLink);
  const text = textOf(props.children);
  return (
    <DesktopLink names={inside || !text ? [] : [text]}>
      <InlineCode {...props} />
    </DesktopLink>
  );
}

/** The parts of Streamdown that show desktop links. */
export const DESKTOP_LINK_COMPONENTS = { a: MarkdownLink, inlineCode: MarkdownInlineCode };
