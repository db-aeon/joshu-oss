/**
 * The variables of a public app (spec public-app-isolation, "A public app has its own secrets").
 *
 * A public app gets the values of its `secrets.env`, the variables that a program needs to run, and
 * `PORT`, `HTTP_PROXY`, and `HTTPS_PROXY`. It gets no variable of the box. The public app service
 * never writes a value of `secrets.env` to a log: `redactor` replaces each value in the output of a
 * public app before the output is kept.
 */
import { SANDBOX_VIEW } from "./shared/paths.js";

const KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Variables that the box sets. A line of `secrets.env` cannot change them. */
const RESERVED = new Set([
  "PORT",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "http_proxy",
  "https_proxy",
  "NO_PROXY",
  "no_proxy",
  "NODE_USE_ENV_PROXY",
  "PATH",
  "HOME",
  "DATA_DIR",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
]);

/** The lines `KEY=value` of a `secrets.env` file. A line that is not of that form is left out. */
export function parseSecretsEnv(text: string): Record<string, string> {
  const secrets: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).replace(/^export\s+/, "").trim();
    if (!KEY.test(key) || RESERVED.has(key)) continue;
    let value = line.slice(eq + 1).trim();
    const quote = value[0];
    if (value.length >= 2 && (quote === '"' || quote === "'") && value.endsWith(quote)) value = value.slice(1, -1);
    secrets[key] = value;
  }
  return secrets;
}

/** All variables of a public app. `timezone` is the time zone of the box, when the box sets one. */
export function buildAppEnv(secrets: Record<string, string>, timezone?: string): Record<string, string> {
  const proxy = `http://127.0.0.1:${SANDBOX_VIEW.proxyPort}`;
  return {
    ...secrets,
    PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    HOME: "/tmp",
    LANG: "C.UTF-8",
    ...(timezone ? { TZ: timezone } : {}),
    PORT: String(SANDBOX_VIEW.port),
    DATA_DIR: SANDBOX_VIEW.data,
    HTTP_PROXY: proxy,
    HTTPS_PROXY: proxy,
    http_proxy: proxy,
    https_proxy: proxy,
    NO_PROXY: "localhost,127.0.0.1",
    no_proxy: "localhost,127.0.0.1",
    // Node.js reads the proxy variables only with this variable.
    NODE_USE_ENV_PROXY: "1",
  };
}

/** A function that replaces each secret value in a text. Short values are left, because they match by chance. */
export function redactor(secrets: Record<string, string>): (text: string) => string {
  const values = [...new Set(Object.values(secrets))].filter((v) => v.length >= 6).sort((a, b) => b.length - a.length);
  if (values.length === 0) return (text) => text;
  return (text) => values.reduce((out, value) => out.split(value).join("[secret]"), text);
}
