/**
 * Phone layout check of the Joshu apps (change mobile-view, design D8).
 *
 * Opens each app of a running ArozOS desktop at 375 by 812 pixels with the user agent of an
 * iPhone, and fails when a page scrolls sideways or when a visible button, link, or field is
 * smaller than 44 pixels in both directions. It needs a running desktop and a sign-in, so it is
 * not a unit test (list EXCLUDED of scripts/run-unit-tests.mjs).
 *
 * Usage:
 *   PHONE_CHECK_USER=<user> PHONE_CHECK_PASSWORD=<password> \
 *     npx tsx scripts/check-phone-layout.mjs [--url http://localhost:8790] [app name ...]
 *
 * With no app names, the check opens jChat, jMail, Research, Welcome, and File Manager.
 * PHONE_CHECK_PASSWORD_FILE can name a file with a line `password=<password>` instead.
 */
import fs from "node:fs";
import { chromium } from "playwright-core";
import { resolveChromiumBin } from "../src/research/pdf.ts";

const DEFAULT_APPS = ["jChat", "jMail", "Research", "Welcome", "File Manager"];
const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
const MIN_TAP = 44;
const MAX_LISTED = 12;

const args = process.argv.slice(2);
let base = process.env.PHONE_CHECK_URL || "http://localhost:8790";
const apps = [];
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--url") base = args[++i];
  else apps.push(args[i]);
}
if (apps.length === 0) apps.push(...DEFAULT_APPS);
base = base.replace(/\/+$/, "");

function readPassword() {
  if (process.env.PHONE_CHECK_PASSWORD) return process.env.PHONE_CHECK_PASSWORD;
  const file = process.env.PHONE_CHECK_PASSWORD_FILE;
  if (!file) return "";
  const line = fs.readFileSync(file, "utf8").split("\n").find((l) => l.startsWith("password="));
  return line ? line.slice("password=".length).trim() : "";
}
const user = process.env.PHONE_CHECK_USER || "";
const password = readPassword();
if (!user || !password) {
  console.error("check-phone-layout: set PHONE_CHECK_USER and PHONE_CHECK_PASSWORD (or PHONE_CHECK_PASSWORD_FILE)");
  process.exit(2);
}

/** Runs in the page: sideways scroll and the tap targets that are too small. */
function measure(minTap) {
  const doc = document.documentElement;
  const sideways = Math.max(doc.scrollWidth, document.body ? document.body.scrollWidth : 0) - doc.clientWidth;
  const selector = 'button, a[href], input:not([type="hidden"]), select, textarea, [role="button"], [role="tab"], [role="link"]';
  const small = [];
  for (const el of document.querySelectorAll(selector)) {
    const style = getComputedStyle(el);
    if (style.visibility === "hidden" || style.display === "none" || Number(style.opacity) === 0) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;
    if (rect.bottom < 0 || rect.top > window.innerHeight * 3) continue;
    if (el.closest("[hidden], [aria-hidden='true']")) continue;
    // A field inside a label of 44 pixels is tapped through the label.
    const label = el.closest("label");
    const box = label ? label.getBoundingClientRect() : rect;
    if (Math.max(box.width, rect.width) >= minTap || Math.max(box.height, rect.height) >= minTap) continue;
    const name = (el.getAttribute("aria-label") || el.textContent || el.getAttribute("placeholder") || el.getAttribute("title") || "")
      .trim()
      .replace(/\s+/g, " ")
      .slice(0, 40);
    const id = el.id ? `#${el.id}` : el.classList.length ? `.${[...el.classList].slice(0, 2).join(".")}` : "";
    small.push(`${el.tagName.toLowerCase()}${id} "${name}" ${Math.round(rect.width)}x${Math.round(rect.height)}`);
  }
  return { sideways, small };
}

const browser = await chromium.launch({ executablePath: resolveChromiumBin() ?? undefined, headless: true });
let failed = false;
try {
  const context = await browser.newContext({
    viewport: { width: 375, height: 812 },
    userAgent: IPHONE_UA,
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
  });
  const page = await context.newPage();
  const login = await page.request.post(`${base}/system/auth/login`, {
    form: { username: user, password, rmbme: "false" },
  });
  const loginText = await login.text();
  if (!login.ok() || /error/i.test(loginText)) {
    console.error(`check-phone-layout: sign-in failed (${login.status()}): ${loginText.slice(0, 200)}`);
    process.exit(2);
  }

  for (const app of apps) {
    const para = await page.request.get(`${base}/system/modules/getLaunchPara?module=${encodeURIComponent(app)}`);
    const info = await para.json().catch(() => null);
    if (!info || info.error || !info.StartDir) {
      console.log(`SKIP ${app}: not installed on this desktop`);
      continue;
    }
    const url = `${base}/${String(info.StartDir).replace(/^\/+/, "")}`;
    await page.goto(url, { waitUntil: "networkidle", timeout: 30_000 }).catch(() => {});
    await page.waitForTimeout(1500);
    const result = await page.evaluate(measure, MIN_TAP);
    const problems = [];
    if (result.sideways > 1) problems.push(`the page scrolls sideways by ${result.sideways} px`);
    if (result.small.length) {
      problems.push(`${result.small.length} tap targets under ${MIN_TAP} px in both directions:`);
      for (const line of result.small.slice(0, MAX_LISTED)) problems.push(`    ${line}`);
      if (result.small.length > MAX_LISTED) problems.push(`    and ${result.small.length - MAX_LISTED} more`);
    }
    if (problems.length) {
      failed = true;
      console.log(`FAIL ${app} (${url})`);
      for (const line of problems) console.log(`  ${line}`);
    } else {
      console.log(`PASS ${app}`);
    }
  }
} finally {
  await browser.close();
}
process.exit(failed ? 1 : 0);
