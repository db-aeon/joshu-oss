#!/usr/bin/env npx tsx
/**
 * Channel order (change owner-direct-channels, tasks 2.1 and 2.2): the resolver and its default,
 * the copy of the rule in the voice service, a save of the channel choice that moves the channel to
 * the front of a saved order, the localhost routes GET and PUT /api/owner-channel/order, and field
 * ownerChannelOrder of PUT /api/telephone.
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

import express from "express";

const BOX = "box.example.test";
const GOOD_COOKIE = "session-cookie=owner-session-ok";
const temp = await mkdtemp(path.join(tmpdir(), "joshu-owner-channel-order-"));
const userDir = path.join(temp, "aroz", "files", "users", "owner");
Object.assign(process.env, {
  AROZ_DATA: path.join(temp, "aroz"),
  JOSHU_AROZ_USER: "owner",
  CUSTOMER_DOMAIN: BOX,
  // Keep the bot tokens of the Hermes gateway file of this machine out of the test.
  HERMES_HOME: path.join(temp, "hermes"),
  TWILIO_ACCOUNT_SID: "AC1",
  TWILIO_AUTH_TOKEN: "tok",
  TWILIO_PHONE_NUMBER: "+13105550000",
  TWILIO_SMS_WEBHOOK_URL: `https://${BOX}/joshu/api/twilio/sms`,
});
for (const key of ["TWILIO_OWNER_CALLER", "SLACK_BOT_TOKEN", "TELEGRAM_BOT_TOKEN", "TWILIO_MEDIA_STREAM_SECRET"]) {
  delete process.env[key];
}
// The voice service picks the Aroz user that has a Desktop.
await mkdir(path.join(userDir, "Desktop"), { recursive: true });
const settingsFile = path.join(userDir, ".joshu", "telephone", "settings.json");
await mkdir(path.dirname(settingsFile), { recursive: true });

const { channelOrderOf, channelChoiceOf, resolveOwnerChannelOrder, resolveOwnerChannelChoice, DEFAULT_OWNER_CHANNEL_ORDER } =
  await import("../src/telephoneSettings/resolve.ts");
const { readTelephoneSettingsFile, writeTelephoneSettingsFile } = await import("../src/telephoneSettings/store.ts");
const { registerTelephoneRoutes } = await import("../src/telephoneSettings/routes.ts");
const { saveTelephoneFromDraft } = await import("../src/onboarding/workspaceWriter.ts");
const { validateOwnerChannelOrder } = await import("../src/ownerTextChannel.ts");
const voice = await import("../packages/voice-realtime/src/gate/settings.ts");

const writeSettings = (settings) => writeFile(settingsFile, JSON.stringify(settings));

const servers = [];
try {
  // ---- 2.1 The resolver ----
  // Scenario "Box without a saved order".
  assert.deepEqual(channelOrderOf({}), ["sms", "email", "slack", "telegram"]);
  assert.equal(channelChoiceOf(channelOrderOf({})), "sms");
  assert.deepEqual([...DEFAULT_OWNER_CHANNEL_ORDER], ["sms", "email", "slack", "telegram"]);
  // Scenario "Owner chose email before this change".
  assert.deepEqual(channelOrderOf({ ownerChannelChoice: "email" }), ["email", "sms", "slack", "telegram"]);
  assert.equal(channelChoiceOf(channelOrderOf({ ownerChannelChoice: "email" })), "email");
  assert.deepEqual(channelOrderOf({ ownerChannelChoice: "sms" }), ["sms", "email", "slack", "telegram"]);
  // Unknown and repeated values are dropped; a list with nothing left gives the default.
  assert.deepEqual(channelOrderOf({ ownerChannelOrder: ["slack", "fax", "email", "slack", 7, "sms"] }), [
    "slack",
    "email",
    "sms",
  ]);
  assert.deepEqual(channelOrderOf({ ownerChannelOrder: ["fax", null] }), ["sms", "email", "slack", "telegram"]);
  assert.deepEqual(channelOrderOf({ ownerChannelOrder: "email" }), ["sms", "email", "slack", "telegram"]);
  // A saved order wins over the saved channel choice.
  assert.deepEqual(channelOrderOf({ ownerChannelOrder: ["sms", "call"], ownerChannelChoice: "email" }), ["sms", "call"]);
  // The channel choice is the first of sms and email in the order.
  assert.equal(channelChoiceOf(["call", "slack", "email", "sms"]), "email");
  assert.equal(channelChoiceOf(["telegram", "sms", "email"]), "sms");
  assert.equal(channelChoiceOf(["call", "slack"]), "sms");

  // From the file, for the Joshu reader and the voice service reader.
  const fileCases = [
    {},
    { ownerChannelChoice: "email" },
    { ownerChannelChoice: "sms" },
    { ownerChannelOrder: ["call", "email", "sms"] },
    { ownerChannelOrder: ["telegram", "telegram", "fax", "slack"] },
    { ownerChannelOrder: [], ownerChannelChoice: "email" },
    { ownerChannelOrder: ["sms", "email"], ownerChannelChoice: "email" },
    { ownerChannelOrder: ["call"] },
  ];
  for (const settings of fileCases) {
    await writeSettings(settings);
    const order = resolveOwnerChannelOrder();
    assert.deepEqual(order, channelOrderOf(settings), JSON.stringify(settings));
    // The voice service gives the same order and the same channel choice.
    assert.deepEqual(voice.ownerChannelOrderOf(settings), channelOrderOf(settings), `voice: ${JSON.stringify(settings)}`);
    assert.deepEqual(voice.readOwnerChannelOrder(), order, `voice file: ${JSON.stringify(settings)}`);
    assert.equal(voice.readOwnerChannelChoice(), resolveOwnerChannelChoice(), `voice choice: ${JSON.stringify(settings)}`);
    const gate = voice.readGateSettings();
    assert.deepEqual(gate.ownerChannelOrder, order);
    assert.equal(gate.channelChoice, channelChoiceOf(order));
  }
  assert.deepEqual([...voice.DEFAULT_OWNER_CHANNEL_ORDER], [...DEFAULT_OWNER_CHANNEL_ORDER]);
  await writeSettings({ ownerChannelOrder: ["call", "email", "sms"] });
  assert.equal(voice.ownerTextVerb(), "email", "the voice service follows the order");

  // ---- Validation of a new order ----
  assert.deepEqual(validateOwnerChannelOrder(["email", "sms", "email"]), ["email", "sms"]);
  assert.throws(() => validateOwnerChannelOrder([]), /at least one channel/);
  assert.throws(() => validateOwnerChannelOrder(["email", "fax"]), /Unknown channel "fax"/);
  assert.throws(() => validateOwnerChannelOrder("email"), /must be a list/);

  // ---- 2.2 A save of the channel choice moves the channel to the front of a saved order ----
  await writeSettings({});
  writeTelephoneSettingsFile({ ownerChannelChoice: "email" });
  assert.equal(readTelephoneSettingsFile().ownerChannelOrder, undefined, "no saved order: none is made");
  assert.deepEqual(resolveOwnerChannelOrder(), ["email", "sms", "slack", "telegram"]);

  writeTelephoneSettingsFile({ ownerChannelOrder: ["call", "slack", "sms", "email"] });
  assert.equal(readTelephoneSettingsFile().ownerChannelChoice, "sms", "the saved choice follows a new order");
  writeTelephoneSettingsFile({ ownerChannelChoice: "email" });
  assert.deepEqual(readTelephoneSettingsFile().ownerChannelOrder, ["email", "call", "slack", "sms"]);
  assert.equal(resolveOwnerChannelChoice(), "email");
  // The same choice again leaves the order as it is.
  writeTelephoneSettingsFile({ ownerChannelOrder: ["slack", "email", "sms"] });
  writeTelephoneSettingsFile({ ownerChannelChoice: "email" });
  assert.deepEqual(readTelephoneSettingsFile().ownerChannelOrder, ["slack", "email", "sms"]);
  // A choice of a channel that the owner took out of the order puts it back at the front.
  writeTelephoneSettingsFile({ ownerChannelOrder: ["slack", "email"] });
  writeTelephoneSettingsFile({ ownerChannelChoice: "sms" });
  assert.deepEqual(readTelephoneSettingsFile().ownerChannelOrder, ["sms", "slack", "email"]);

  // The Welcome save.
  writeTelephoneSettingsFile({ ownerChannelOrder: ["sms", "telegram", "email"] });
  saveTelephoneFromDraft(
    { ownerName: "O", assistantName: "A", communicationContacts: { sms: "(310) 555-0100" }, ownerChannelChoice: "email" },
    process.cwd(),
  );
  assert.deepEqual(readTelephoneSettingsFile().ownerChannelOrder, ["email", "sms", "telegram"]);
  assert.equal(resolveOwnerChannelChoice(), "email");

  // ---- Routes ----
  const arozPort = await (async () => {
    const server = http.createServer((req, res) => {
      const ok = req.url === "/system/auth/checkLogin" && req.headers.cookie === GOOD_COOKIE;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(ok));
    });
    servers.push(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return server.address().port;
  })();
  process.env.PUBLIC_AROZ_PORT = String(arozPort);

  const app = express();
  app.use(express.json());
  const router = express.Router();
  registerTelephoneRoutes(router, { projectRoot: process.cwd(), reconcileOnboarding: () => {} });
  app.use(router);
  const server = http.createServer(app);
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;

  /** One request. `via: "caddy"` adds the headers that Caddy adds to a public request. */
  const call = (method, urlPath, { via = "local", cookie, body } = {}) =>
    new Promise((resolve, reject) => {
      const headers =
        via === "caddy" ? { Host: BOX, "X-Forwarded-For": "203.0.113.9", "Sec-Fetch-Site": "same-origin" } : {};
      if (cookie) headers.Cookie = cookie;
      const payload = body === undefined ? undefined : JSON.stringify(body);
      if (payload) headers["Content-Type"] = "application/json";
      const req = http.request({ host: "127.0.0.1", port, method, path: urlPath, headers }, (res) => {
        let text = "";
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => resolve({ status: res.statusCode, json: text ? JSON.parse(text) : undefined }));
      });
      req.on("error", reject);
      req.end(payload);
    });

  await writeSettings({ ownerCaller: "+13105550100" });

  // Localhost only, also with a desktop session.
  assert.equal((await call("GET", "/api/owner-channel/order", { via: "caddy", cookie: GOOD_COOKIE })).status, 403);
  const refusedRemote = await call("PUT", "/api/owner-channel/order", {
    via: "caddy",
    cookie: GOOD_COOKIE,
    body: { order: ["email"] },
  });
  assert.equal(refusedRemote.status, 403);
  assert.equal(readTelephoneSettingsFile().ownerChannelOrder, undefined);

  // GET: the default order and the setup of each channel.
  const got = await call("GET", "/api/owner-channel/order");
  assert.equal(got.status, 200);
  assert.deepEqual(got.json.ownerChannelOrder, ["sms", "email", "slack", "telegram"]);
  assert.equal(got.json.ownerChannelChoice, "sms");
  assert.equal(got.json.approvalRequests, "sms");
  assert.deepEqual(got.json.channelSetup, { sms: true, email: false, call: false, slack: false, telegram: false });
  // The companion route of the channel choice shows the order too.
  assert.deepEqual((await call("GET", "/api/owner-channel")).json.ownerChannelOrder, got.json.ownerChannelOrder);

  // Unknown channel and empty list: refused, nothing saved.
  const unknown = await call("PUT", "/api/owner-channel/order", { body: { order: ["email", "pager"] } });
  assert.equal(unknown.status, 400);
  assert.match(unknown.json.error, /Unknown channel "pager"/);
  const empty = await call("PUT", "/api/owner-channel/order", { body: { order: [] } });
  assert.equal(empty.status, 400);
  assert.match(empty.json.error, /at least one channel/);
  assert.equal((await call("PUT", "/api/owner-channel/order", { body: {} })).status, 400);
  assert.equal(readTelephoneSettingsFile().ownerChannelOrder, undefined);

  // Scenario "Owner wants email first": "Email me first, then text".
  const emailFirst = await call("PUT", "/api/owner-channel/order", {
    body: { order: ["email", "sms", "slack", "telegram", "email"] },
  });
  assert.equal(emailFirst.status, 200);
  assert.deepEqual(emailFirst.json.ownerChannelOrder, ["email", "sms", "slack", "telegram"]);
  assert.equal(emailFirst.json.ownerChannelChoice, "email");
  assert.match(emailFirst.json.note, /Joshu will try email, text message, Slack, then Telegram\./);
  assert.match(emailFirst.json.note, /Not set up on the box yet, so Joshu skips them: email, Slack, Telegram\./);
  assert.deepEqual(readTelephoneSettingsFile().ownerChannelOrder, ["email", "sms", "slack", "telegram"]);
  assert.equal(resolveOwnerChannelChoice(), "email");

  // Scenario "Owner does not want calls": the order call, sms, email loses call.
  await call("PUT", "/api/owner-channel/order", { body: { order: ["call", "sms", "email"] } });
  assert.deepEqual(readTelephoneSettingsFile().ownerChannelOrder, ["call", "sms", "email"]);
  const noCalls = await call("PUT", "/api/owner-channel/order", { body: { order: ["sms", "email"] } });
  assert.equal(noCalls.status, 200);
  assert.deepEqual(noCalls.json.ownerChannelOrder, ["sms", "email"]);
  assert.equal(readTelephoneSettingsFile().ownerChannelOrder.includes("call"), false);

  // A bot token makes Slack set up.
  process.env.SLACK_BOT_TOKEN = "xoxb-test";
  assert.equal((await call("GET", "/api/owner-channel/order")).json.channelSetup.slack, true);
  delete process.env.SLACK_BOT_TOKEN;

  // PUT /api/owner-channel (tool owner_channel_set) moves the channel to the front of the order.
  const nylasDir = path.join(userDir, ".joshu", "nylas");
  await mkdir(nylasDir, { recursive: true });
  await writeFile(path.join(nylasDir, "agent.json"), JSON.stringify({ grantId: "g1", email: "companion@box.test" }));
  await writeFile(path.join(nylasDir, "profile.json"), JSON.stringify({ primaryWorkEmail: "owner@example.com" }));
  const toEmail = await call("PUT", "/api/owner-channel", { body: { channel: "email" } });
  assert.equal(toEmail.status, 200);
  assert.deepEqual(toEmail.json.ownerChannelOrder, ["email", "sms"]);
  assert.equal(toEmail.json.channelSetup.email, true);

  // ---- PUT /api/telephone field ownerChannelOrder (the Telephone app) ----
  // A desktop session is needed through Caddy.
  assert.equal(
    (await call("PUT", "/api/telephone", { via: "caddy", body: { ownerChannelOrder: ["sms"] } })).status,
    401,
  );
  // Same checks as the companion route; a refused order saves nothing else either.
  const badApp = await call("PUT", "/api/telephone", {
    via: "caddy",
    cookie: GOOD_COOKIE,
    body: { ownerChannelOrder: ["sms", "carrier pigeon"], trustVerifiedCallerId: true },
  });
  assert.equal(badApp.status, 400);
  assert.match(badApp.json.error, /Unknown channel/);
  assert.equal(readTelephoneSettingsFile().trustVerifiedCallerId, undefined);
  assert.equal(
    (await call("PUT", "/api/telephone", { via: "caddy", cookie: GOOD_COOKIE, body: { ownerChannelOrder: [] } })).status,
    400,
  );

  // Scenario "Owner moves email up in the Telephone app": the order sms, email, then email up.
  await call("PUT", "/api/owner-channel/order", { body: { order: ["sms", "email", "slack", "telegram"] } });
  const status = await call("GET", "/api/telephone", { via: "caddy", cookie: GOOD_COOKIE });
  assert.deepEqual(status.json.telephone.ownerChannelOrder, ["sms", "email", "slack", "telegram"]);
  assert.deepEqual(status.json.telephone.channelSetup, { sms: true, email: true, call: false, slack: false, telegram: false });
  const moved = await call("PUT", "/api/telephone", {
    via: "caddy",
    cookie: GOOD_COOKIE,
    body: { ownerChannelOrder: ["email", "sms", "slack", "telegram"] },
  });
  assert.equal(moved.status, 200);
  assert.deepEqual(moved.json.telephone.ownerChannelOrder, ["email", "sms", "slack", "telegram"]);
  assert.equal(moved.json.telephone.ownerChannelChoice, "email");
  assert.match(moved.json.note, /Joshu will try email, text message, Slack, then Telegram\./);
  assert.deepEqual(readTelephoneSettingsFile().ownerChannelOrder, ["email", "sms", "slack", "telegram"]);
  assert.equal(readTelephoneSettingsFile().ownerCaller, "+13105550100", "the owner mobile stays");

  console.log("owner channel order: ok");
} finally {
  for (const server of servers) server.close();
  await rm(temp, { recursive: true, force: true });
}
