#!/usr/bin/env npx tsx
/**
 * Tests: the connection of the jChat window to the relay (change jchat-fast-open, task 4.2). A request
 * waits as long as the relay sends its keep-alive messages. After 45 seconds of silence in a tab that is
 * in view, the client fails the waiting requests with a connection error and connects again.
 *
 * Usage: npm run test:jchat-relay-client
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { mock } from "node:test";
import { fileURLToPath } from "node:url";

mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_800_000_000_000 });

const sockets = [];
class FakeSocket {
  static OPEN = 1;
  constructor(url) {
    this.url = url;
    this.readyState = 1;
    this.sent = [];
    this.closed = false;
    sockets.push(this);
  }
  send(text) {
    this.sent.push(JSON.parse(text));
  }
  close() {
    this.closed = true;
    this.readyState = 3;
  }
  /** A message from the relay. */
  hear(frame) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}
const visibility = { state: "visible", listeners: new Set() };
globalThis.WebSocket = FakeSocket;
globalThis.window = globalThis;
globalThis.document = {
  get visibilityState() {
    return visibility.state;
  },
  addEventListener: (_name, listener) => visibility.listeners.add(listener),
  removeEventListener: (_name, listener) => visibility.listeners.delete(listener),
};
const show = (state) => {
  visibility.state = state;
  for (const listener of visibility.listeners) listener();
};
/** Let the promises that are ready run. */
const settle = async () => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};

const { CONNECTION_DROPPED, RELAY_SILENCE_MS, RelayClient } = await import("../packages/jchat/src/relayClient.ts");
assert.equal(RELAY_SILENCE_MS, 45_000);

function connected() {
  const client = new RelayClient("ws://box/joshu/api/jchat/ws");
  const statuses = [];
  client.onStatus((status) => statuses.push(status));
  client.start();
  const socket = sockets.at(-1);
  socket.hear({ event: "relay.ready" });
  return { client, socket, statuses };
}

// A request that waits five minutes with keep-alive messages gets its answer, with no error.
{
  const { client, socket, statuses } = connected();
  let outcome = "waiting";
  const request = client.request("send", { text: "a long step" }).then(
    (result) => (outcome = result),
    (error) => (outcome = error),
  );
  await settle();
  assert.deepEqual(socket.sent, [{ id: 1, op: "send", text: "a long step" }]);
  for (let seconds = 0; seconds < 300; seconds += 15) {
    mock.timers.tick(15_000);
    socket.hear({ event: "relay.ping" });
    await settle();
    assert.equal(outcome, "waiting", `still waiting after ${seconds + 15} seconds`);
  }
  assert.equal(sockets.length, 1, "the same socket");
  socket.hear({ id: 1, ok: true, result: "done" });
  await request;
  assert.equal(outcome, "done");
  assert.deepEqual(statuses, ["connecting", "ready"]);
  let events = 0;
  client.onEvent(() => (events += 1));
  socket.hear({ event: "relay.ping" });
  assert.equal(events, 0, "a keep-alive message is no event of the chat");
  client.close();
  console.log("test-jchat-relay-client: a slow answer is no error ok");
}

// 45 seconds of silence: the waiting request fails with a connection error, and the client connects again.
{
  const { client, socket, statuses } = connected();
  const before = sockets.length;
  let failure = null;
  const request = client.request("open", { sessionId: "local-a" }).catch((error) => (failure = error));
  await settle();
  mock.timers.tick(40_000);
  await settle();
  assert.equal(failure, null, "40 seconds of silence is not enough");
  mock.timers.tick(10_000);
  await request;
  assert.equal(failure.message, CONNECTION_DROPPED);
  assert.match(CONNECTION_DROPPED, /connection to your box dropped/i);
  assert.equal(socket.closed, true, "the dead socket is closed");
  assert.equal(statuses.at(-1), "reconnecting");
  assert.equal(sockets.length, before, "the next socket waits for the reconnect delay");
  mock.timers.tick(1_000);
  assert.equal(sockets.length, before + 1, "a new socket");
  sockets.at(-1).hear({ event: "relay.ready" });
  assert.equal(statuses.at(-1), "ready");
  // The old socket reports its close late: it changes nothing.
  socket.onclose?.();
  assert.equal(statuses.at(-1), "ready");
  // A request on the new connection works.
  const again = client.request("open", { sessionId: "local-a" });
  await settle();
  sockets.at(-1).hear({ id: sockets.at(-1).sent.at(-1).id, ok: true, result: { rows: [] } });
  assert.deepEqual(await again, { rows: [] });
  client.close();
  console.log("test-jchat-relay-client: silence fails the request and connects again ok");
}

// A hidden tab: the browser slows its timers, so the client judges the silence only when the tab is in view.
{
  const { client, socket } = connected();
  const before = sockets.length;
  show("hidden");
  mock.timers.tick(10 * 60_000);
  assert.equal(socket.closed, false, "no close while the tab is hidden");
  assert.equal(sockets.length, before);
  // Back in view: the relay has 20 seconds to send a message.
  show("visible");
  assert.equal(socket.closed, false, "no close at the moment that the tab comes into view");
  mock.timers.tick(10_000);
  socket.hear({ event: "relay.ping" });
  mock.timers.tick(30_000);
  assert.equal(socket.closed, false, "a message came in time: the connection is alive");
  // Hidden and back again, and this time the relay stays silent.
  show("hidden");
  mock.timers.tick(10 * 60_000);
  show("visible");
  mock.timers.tick(15_000);
  assert.equal(socket.closed, false);
  mock.timers.tick(10_000);
  assert.equal(socket.closed, true, "no message 20 seconds after the tab came into view: the connection is dead");
  client.close();
  console.log("test-jchat-relay-client: a hidden tab is judged when it comes into view ok");
}

// The socket closes: the waiting request fails at once, and a closed client connects no more.
{
  const { client, socket, statuses } = connected();
  let failure = null;
  const request = client.request("list").catch((error) => (failure = error));
  await settle();
  socket.onclose();
  await request;
  assert.equal(failure.message, CONNECTION_DROPPED);
  assert.equal(statuses.at(-1), "reconnecting");
  client.close();
  const count = sockets.length;
  mock.timers.tick(60_000);
  assert.equal(sockets.length, count, "a closed client does not connect again");
  console.log("test-jchat-relay-client: a closed socket fails the request ok");
}

// The fixed limit of 120 seconds and its message are gone.
{
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const source = fs.readFileSync(path.join(root, "packages/jchat/src/relayClient.ts"), "utf8");
  assert.doesNotMatch(source, /did not answer in time/);
  assert.doesNotMatch(source, /120_000/);
  console.log("test-jchat-relay-client: no fixed time limit ok");
}

mock.timers.reset();
console.log("test-jchat-relay-client: all ok");
