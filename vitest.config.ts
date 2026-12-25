import { defineConfig } from "vitest/config";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    preserveSymlinks: true,
    alias: {
      "@agent-meal/protocol": path.resolve(rootDir, "packages/protocol/src/index.ts"),
      "@agent-meal/core": path.resolve(rootDir, "packages/core/src/index.ts"),
      "@agent-meal/adapters": path.resolve(rootDir, "packages/adapters/src/index.ts"),
      "@agent-meal/server": path.resolve(rootDir, "apps/server/src/index.ts"),
      "@agent-meal/llm-gateway": path.resolve(rootDir, "apps/llm-gateway/src/index.ts"),
      "@agent-meal/worker-agent": path.resolve(rootDir, "apps/worker-agent/src/index.ts"),
      "@agent-meal/worker-receipt": path.resolve(rootDir, "apps/worker-receipt/src/index.ts"),
      "@agent-meal/worker-async": path.resolve(rootDir, "apps/worker-async/src/index.ts"),
      "@agent-meal/cron": path.resolve(rootDir, "apps/cron/src/index.ts"),
    },
  },
  test: {
    environment: "node",
    fileParallelism: false,
    include: [
      "packages/*/test/**/*.test.ts",
      "apps/*/test/**/*.test.ts",
      "tests/**/*.test.ts",
    ],
  },
});
