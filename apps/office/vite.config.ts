import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const appRoot = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  base: "./",
  root: appRoot,
  build: {
    outDir: "../../dist/office-app",
    emptyOutDir: true,
  },
});
