import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { defineConfig } from "vite";
import svgr from "vite-plugin-svgr";
import { excalidrawRoot, excalidrawViteAliases, repoRoot } from "../../scripts/excalidraw-vite-aliases.mjs";

const appRoot = fileURLToPath(new URL(".", import.meta.url));
const forkNodeModules = path.join(excalidrawRoot, "node_modules");

export default defineConfig({
  base: "./",
  root: appRoot,
  build: {
    // Shares dist/excalidraw with tsc output from src/excalidraw/*.ts.
    // emptyOutDir wipes errors.js/service.js/etc — `npm run build:excalidraw` re-runs tsc after Vite.
    outDir: "../../dist/excalidraw",
    emptyOutDir: true,
    rollupOptions: {
      // Two pages: jWhiteboard, and the whiteboard view that the Joshu API serves at /whiteboard.
      input: {
        index: path.resolve(appRoot, "index.html"),
        view: path.resolve(appRoot, "view.html"),
      },
      output: {
        manualChunks(id) {
          if (id.includes("@excalidraw/mermaid-to-excalidraw")) {
            return "mermaid-to-excalidraw";
          }
          if (id.includes("@codemirror/") || id.includes("@lezer/")) {
            return "codemirror.chunk";
          }
        },
      },
    },
  },
  resolve: {
    alias: [
      {
        find: /^@joshu\/app-agent$/,
        replacement: path.resolve(repoRoot, "packages/app-agent/src/index.ts"),
      },
      {
        find: /^@joshu\/jchat-ui$/,
        replacement: path.resolve(repoRoot, "packages/jchat-ui/src/index.ts"),
      },
      {
        find: /^@joshu\/jchat-ui\/(.*)$/,
        replacement: path.resolve(repoRoot, "packages/jchat-ui/src/$1"),
      },
      {
        find: /^@joshu\/platform-data$/,
        replacement: path.resolve(repoRoot, "packages/platform-data/src/index.ts"),
      },
      {
        find: /^@joshu\/whiteboard-cwm$/,
        replacement: path.resolve(repoRoot, "packages/whiteboard-cwm/src/index.ts"),
      },
      ...excalidrawViteAliases(),
    ],
    dedupe: ["react", "react-dom"],
    modules: [forkNodeModules, path.join(repoRoot, "node_modules"), "node_modules"],
  },
  css: {
    preprocessorOptions: {
      scss: {
        api: "modern-compiler",
      },
    },
  },
  plugins: [
    react(),
    svgr({
      svgrOptions: {
        ref: true,
        titleProp: true,
      },
      include: [
        path.resolve(appRoot, "../../vendor/excalidraw/**/*.svg"),
        path.resolve(appRoot, "../../node_modules/@excalidraw/**/*.svg"),
      ],
    }),
  ],
});
