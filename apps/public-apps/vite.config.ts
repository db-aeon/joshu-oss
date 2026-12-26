import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const appRoot = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  base: "./",
  root: appRoot,
  server: {
    proxy: {
      "/joshu": { target: "http://127.0.0.1:8788", ws: true },
      // The pictures of the icons, from ArozOS of scripts/dev-arozos.sh.
      "/img": { target: "http://127.0.0.1:8787" },
    },
  },
  build: {
    outDir: "../../dist/public-apps-app",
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
