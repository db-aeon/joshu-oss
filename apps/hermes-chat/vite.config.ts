import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { defineConfig } from "vite";

const appRoot = fileURLToPath(new URL(".", import.meta.url));
const voiceClientRoot = path.resolve(appRoot, "../../packages/voice-client/src/index.ts");
const jchatUiRoot = path.resolve(appRoot, "../../packages/jchat-ui/src");

export default defineConfig({
  base: "./",
  root: appRoot,
  build: {
    outDir: "../../dist/hermes-chat",
    emptyOutDir: true,
  },
  resolve: {
    alias: {
      "@joshu/voice-client": voiceClientRoot,
      "@joshu/jchat-ui": jchatUiRoot,
      "@joshu/jchat": path.resolve(appRoot, "../../packages/jchat/src"),
      "@joshu/app-agent": path.resolve(appRoot, "../../packages/app-agent/src"),
    },
  },
  plugins: [react(), tailwindcss()],
  // Local development against a local box (change jchat-full-chat, D13): HTTP and the jChat relay socket.
  server: {
    port: 3003,
    proxy: {
      "/joshu": {
        target: process.env.JCHAT_DEV_BOX || "http://127.0.0.1:18081",
        changeOrigin: true,
        ws: true,
      },
    },
  },
});
