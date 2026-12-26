import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const appRoot = fileURLToPath(new URL(".", import.meta.url));

// public/bridge/ is the office bridge, a plugin that the office editor loads. It is copied as it is.
export default defineConfig({
  base: "./",
  root: appRoot,
  build: {
    outDir: "../../dist/office-app",
    emptyOutDir: true,
  },
  resolve: {
    alias: {
      "@joshu/jchat": path.resolve(appRoot, "../../packages/jchat/src"),
      "@joshu/app-agent": path.resolve(appRoot, "../../packages/app-agent/src"),
      "@joshu/jchat-ui": path.resolve(appRoot, "../../packages/jchat-ui/src"),
    },
  },
  plugins: [react(), tailwindcss()],
});
