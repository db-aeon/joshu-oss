/** The ArozOS desktop around an app window, shared by jWhiteboard and the Office app. */

export type ArozDesktopWindow = Window & {
  newFloatWindow?: (config: {
    url: string;
    width?: number;
    height?: number;
    appicon?: string;
    title?: string;
    parent?: string;
  }) => void;
};

/** Walk up iframes to the ArozOS desktop (newFloatWindow). */
export function getArozDesktop(): ArozDesktopWindow | null {
  let w: Window | null = window;
  for (let depth = 0; depth < 8 && w; depth += 1) {
    const candidate = w as ArozDesktopWindow;
    if (typeof candidate.newFloatWindow === "function") return candidate;
    if (!w.parent || w.parent === w) break;
    w = w.parent;
  }
  return null;
}
