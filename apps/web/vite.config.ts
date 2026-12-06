import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const webDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(webDir, "../..");
const webRequire = createRequire(import.meta.url);
const reactDomRequire = createRequire(webRequire.resolve("react-dom/package.json"));
const schedulerEntry = reactDomRequire.resolve("scheduler");

export default defineConfig({
  root: webDir,
  plugins: [react(), tailwindcss()],
  resolve: {
    preserveSymlinks: true,
    alias: {
      "@agent-meal/protocol": path.resolve(
        rootDir,
        "packages/protocol/src/index.ts",
      ),
      scheduler: schedulerEntry,
    },
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:3000",
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: path.resolve(webDir, "dist"),
    emptyOutDir: true,
  },
});
