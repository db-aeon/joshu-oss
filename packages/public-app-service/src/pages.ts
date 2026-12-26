/**
 * The pages of the public app gate (change public-apps, design.md, D5): "This app is not available",
 * the passcode page, the wait page, and the page for too many requests. Each page works on a phone,
 * loads nothing from another place, and names no owner and no box.
 */

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
}

const STYLE = `
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; box-sizing: border-box;
    font: 16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; background: #f6f5f2; color: #1c1b19; }
  main { width: 100%; max-width: 360px; }
  h1 { font-size: 20px; margin: 0 0 8px; }
  p { margin: 0 0 16px; color: #55524c; }
  label { display: block; font-weight: 600; margin-bottom: 6px; }
  input { width: 100%; box-sizing: border-box; font: inherit; padding: 10px 12px; border: 1px solid #b9b5ab; border-radius: 8px; background: #fff; color: inherit; }
  button { margin-top: 12px; width: 100%; font: inherit; font-weight: 600; padding: 10px 12px; border: 0; border-radius: 8px; background: #1c1b19; color: #fff; }
  .error { color: #a3271a; }
  @media (prefers-color-scheme: dark) {
    body { background: #171614; color: #f1efe9; } p { color: #b5b1a7; }
    input { background: #22211e; border-color: #55524c; } button { background: #f1efe9; color: #171614; } .error { color: #ff9a8a; }
  }`;

function layout(title: string, inner: string, head = ""): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
${head}<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body><main>${inner}</main></body>
</html>
`;
}

export function unavailablePage(): string {
  return layout("This app is not available", "<h1>This app is not available</h1><p>The address is right, but the app is not open now.</p>");
}

export function waitPage(): string {
  return layout(
    "This app is starting",
    "<h1>This app is starting</h1><p>The page loads again in a few seconds.</p>",
    '<meta http-equiv="refresh" content="4">\n',
  );
}

export function tooManyRequestsPage(): string {
  return layout("Too many requests", "<h1>Too many requests</h1><p>Wait a minute, and then load the page again.</p>");
}

export function passcodePage(opts: { next: string; wrong?: boolean; blockedMinutes?: number }): string {
  const message = opts.blockedMinutes
    ? `<p class="error" role="alert">Too many wrong passcodes. Wait ${opts.blockedMinutes} minute${opts.blockedMinutes === 1 ? "" : "s"}, and then try again.</p>`
    : opts.wrong
      ? '<p class="error" role="alert">That passcode is not right. Try again.</p>'
      : "<p>Type the passcode that you got with the address of this app.</p>";
  return layout(
    "Passcode",
    `<h1>This app needs a passcode</h1>${message}
<form method="post" action="/__joshu/passcode">
<input type="hidden" name="next" value="${escapeHtml(opts.next)}">
<label for="passcode">Passcode</label>
<input id="passcode" name="passcode" type="text" autocomplete="off" autocapitalize="none" spellcheck="false" required autofocus>
<button type="submit">Open the app</button>
</form>`,
  );
}
