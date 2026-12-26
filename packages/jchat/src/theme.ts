/**
 * Light and dark mode of jChat (change jchat-box-ui). The box UI tokens set the dark values under
 * [data-theme="dark"] on the root element, and jChat follows the dark mode setting of the computer, so this sets
 * data-theme from the media query and again each time the setting changes.
 */
export function followComputerTheme(root: HTMLElement = document.documentElement): () => void {
  const query = window.matchMedia("(prefers-color-scheme: dark)");
  const apply = () => {
    root.dataset.theme = query.matches ? "dark" : "light";
  };
  apply();
  query.addEventListener("change", apply);
  return () => query.removeEventListener("change", apply);
}
