/**
 * Whether jChat runs inside the phone home screen of the desktop (mobile.html), change mobile-view.
 * jChat then names the surface `phone` in each `send`, so the relay can count the owner messages
 * from a phone (design D9). The desktop and jChat have the same origin, so the top window is readable.
 */
export function onPhoneHomeScreen(win: Window = window): boolean {
  try {
    return win.top !== win && /\/mobile\.html$/.test(win.top?.location.pathname ?? "");
  } catch {
    return false;
  }
}
