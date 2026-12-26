// Test of the links to public apps in jChat (change public-apps): only a public app of the box opens
// without the question "Open external link?". Run: npm run test:jchat-public-app-links
import assert from "node:assert/strict";
import test from "node:test";

import { isPublicAppAddress, opensAtOnce } from "../packages/jchat/src/publicAppLinks.ts";

const APP = "https://maya-quotes.box.example.com";

test("only the exact address of a public app counts", () => {
  assert.equal(isPublicAppAddress(`${APP}/?__joshu_preview=abc`, [APP]), true);
  assert.equal(isPublicAppAddress(APP, [APP]), true);
  for (const url of [
    "https://maya-other.box.example.com/",
    "https://maya-quotes.box.example.com.evil.example/",
    "https://maya-quotes.box.example.com@evil.example/",
    "https://evil.example/?u=https://maya-quotes.box.example.com",
    "http://maya-quotes.box.example.com/",
    "https://maya-quotes.box.example.com:8443/",
    "javascript:alert(1)",
    "not a link",
  ]) assert.equal(isPublicAppAddress(url, [APP]), false, url);
});

test("the box says which links open at once, and the question shows when it does not answer", async (t) => {
  const reply = (make) => t.mock.method(globalThis, "fetch", make);
  reply(async () => Response.json({ ok: true, apps: [{ address: APP }] }));
  assert.equal(await opensAtOnce(`${APP}/page`), true);
  assert.equal(await opensAtOnce("https://example.com/"), false);
  reply(async () => new Response("", { status: 401 }));
  assert.equal(await opensAtOnce(APP), false);
  reply(async () => { throw new Error("no connection"); });
  assert.equal(await opensAtOnce(APP), false);
});
