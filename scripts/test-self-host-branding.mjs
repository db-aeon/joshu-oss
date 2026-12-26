#!/usr/bin/env npx tsx
/**
 * Spec self-host-branding: a self-hosted box names no address, link, or footer of the hosted
 * service in SMS HELP, in the email signature, and on the pages of Share Chat. A managed box keeps
 * each text.
 *
 * Usage: npm run test:self-host-branding
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import express from "express";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "joshu-self-host-branding-"));
const instanceEnv = path.join(tmp, "instance.env");
const SHARE = "00000000-0000-4000-8000-000000000001";
const sharedFile = path.join(tmp, "notes.md");
fs.writeFileSync(sharedFile, "# Notes\n");
fs.mkdirSync(path.join(tmp, "aroz", "system"), { recursive: true });
fs.writeFileSync(
  path.join(tmp, "aroz", "system", "ao.db"),
  JSON.stringify({ UUID: SHARE, FileVirtualPath: "user:/Desktop/notes.md", FileRealPath: sharedFile, Owner: "owner", Permission: "anyone", IsFolder: false }),
);
for (const name of ["JOSHU_STANDALONE", "INSTANCE_AGENT_TOKEN"]) delete process.env[name];
Object.assign(process.env, {
  AROZ_DATA: path.join(tmp, "aroz"),
  JOSHU_AROZ_USER: "owner",
  JOSHU_COMPOSE_ENV_FILE: instanceEnv,
});

const { carrierKeywordReply } = await import("../src/twilioSmsGateway.js");
const { buildJoshuSignedEmailHtml } = await import("../src/email/joshuEmailSignature.js");
const { registerShareChatRoutes } = await import("../src/shareChat/routes.js");

const router = express.Router();
registerShareChatRoutes(router);
const app = express();
app.use("/joshu", router);
const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

async function page(uuid, status) {
  const res = await fetch(`http://127.0.0.1:${server.address().port}/joshu/share-chat/${uuid}`);
  const html = await res.text();
  assert.equal(res.status, status, html.slice(0, 200));
  assert.ok(!html.includes("{{"), "each placeholder of the page is filled");
  return html.replace(/>\s+/g, ">").replace(/\s+</g, "<");
}

async function outputs() {
  return {
    help: carrierKeywordReply("help"),
    info: carrierKeywordReply("INFO"),
    email: buildJoshuSignedEmailHtml("Hello", { name: "Mina", ownerDisplayName: "Maya" }),
    chat: await page(SHARE, 200),
    notFound: await page("00000000-0000-4000-8000-000000000002", 404),
  };
}

let writes = 0;
/** Write the instance config of one kind of box. The time stamp makes the reader load the file again. */
function setBox(config) {
  fs.writeFileSync(instanceEnv, `${config}\n`);
  const stamp = new Date(Date.now() + ++writes * 1000);
  fs.utimesSync(instanceEnv, stamp, stamp);
}

const HELP = "Joshu owner-only SMS with your box. Msg frequency varies. Reply STOP to cancel.";
const FOOTER =
  '<footer class="jp-public-footer"><strong>Joshu</strong>· File chat by<a href="https://joshu.me" target="_blank" rel="noopener noreferrer">joshu.me</a></footer>';

setBox("INSTANCE_AGENT_TOKEN=test-token");
const managed = await outputs();
assert.equal(managed.help, `${HELP} Support: info@joshu.me`);
assert.equal(managed.info, managed.help);
assert.ok(managed.email.includes('<a href="https://joshu.me"') && managed.email.includes("Get your Joshu: https://joshu.me"));
assert.ok(managed.chat.includes(FOOTER), "chat page");
assert.ok(managed.notFound.includes(FOOTER), "page of a link that does not work");

for (const config of ["JOSHU_STANDALONE=1", "JOSHU_STANDALONE=true\nINSTANCE_AGENT_TOKEN=test-token", "JOSHU_NAME=Mina"]) {
  setBox(config);
  const own = await outputs();
  assert.equal(own.help, HELP, config);
  assert.equal(own.info, HELP, config);
  for (const [surface, text] of Object.entries(own)) {
    assert.ok(!/joshu\.me/i.test(text), `${surface} names joshu.me with ${config}`);
  }
  assert.ok(own.email.includes("Mina") && own.email.includes("Maya&#39;s Joshu"), "the signature keeps the name and the role");
  assert.ok(!own.chat.includes("<footer") && !own.notFound.includes("<footer"), "no empty footer");
  assert.ok(own.chat.includes("notes.md"), "the chat page still works");
}

// Each email of the box goes through src/email/joshuEmailSignature.ts, which holds the rule.
const direct = fs
  .readdirSync("src", { recursive: true })
  .filter((file) => file.endsWith(".ts") && file !== path.join("email", "joshuEmailSignature.ts"))
  .filter((file) => /build\w*Email\w*Html[^;]*from "@joshu\/email-signature"/.test(fs.readFileSync(path.join("src", file), "utf8")));
assert.deepEqual(direct, [], "a signed email that does not use src/email/joshuEmailSignature.ts");

server.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log("self-host branding: ok");
process.exit(0);
