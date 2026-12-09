#!/usr/bin/env node
/**
 * Local development of jChat against a local box container (change jchat-full-chat, D13).
 *
 * Forwards a port on this machine to the Joshu server inside the container (127.0.0.1:8788) through
 * `docker exec`, so the Vite dev server reaches the box as a direct loopback client, with no Caddy
 * and no forwarded headers. Only for a local test container: never point it at a box with owner data.
 *
 *   node scripts/jchat-dev-forward.mjs <container> [local port, default 18788]
 *   JCHAT_DEV_BOX=http://127.0.0.1:18788 npm run dev:hermes-chat
 */
import { spawn } from "node:child_process";
import net from "node:net";

const container = process.argv[2];
const port = Number(process.argv[3] || 18788);
if (!container) {
  console.error("usage: node scripts/jchat-dev-forward.mjs <container> [port]");
  process.exit(2);
}

const BRIDGE =
  'const s=require("net").connect(8788,"127.0.0.1");process.stdin.pipe(s);s.pipe(process.stdout);' +
  's.on("close",()=>process.exit(0));s.on("error",()=>process.exit(1));process.stdin.on("end",()=>s.end());';

net
  .createServer((client) => {
    const child = spawn("docker", ["exec", "-i", container, "node", "-e", BRIDGE], { stdio: ["pipe", "pipe", "inherit"] });
    client.pipe(child.stdin);
    child.stdout.pipe(client);
    const end = () => {
      client.destroy();
      child.kill();
    };
    client.on("close", end);
    client.on("error", end);
    child.on("exit", () => client.destroy());
  })
  .listen(port, "127.0.0.1", () => console.log(`[jchat-dev-forward] 127.0.0.1:${port} -> ${container}:8788`));
