import { defineConfig } from "vitest/config";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.dirname(fileURLToPath(import.meta.url));

const workspaceAliases = {
  "@agent-meal/protocol": path.resolve(rootDir, "packages/protocol/src/index.ts"),
  "@agent-meal/core": path.resolve(rootDir, "packages/core/src/index.ts"),
  "@agent-meal/adapters": path.resolve(rootDir, "packages/adapters/src/index.ts"),
  "@agent-meal/server": path.resolve(rootDir, "apps/server/src/index.ts"),
  "@agent-meal/llm-gateway": path.resolve(rootDir, "apps/llm-gateway/src/index.ts"),
  "@agent-meal/worker-agent": path.resolve(rootDir, "apps/worker-agent/src/index.ts"),
  "@agent-meal/worker-receipt": path.resolve(rootDir, "apps/worker-receipt/src/index.ts"),
  "@agent-meal/worker-async": path.resolve(rootDir, "apps/worker-async/src/index.ts"),
  "@agent-meal/cron": path.resolve(rootDir, "apps/cron/src/index.ts"),
};

export default defineConfig({
  resolve: {
    preserveSymlinks: true,
    alias: workspaceAliases,
  },
  test: {
    environment: "node",
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          pool: "threads",
          fileParallelism: true,
          isolate: false,
          include: [
            "packages/protocol/test/**/*.test.ts",
            "packages/core/test/**/*.test.ts",
            "packages/adapters/test/*.test.ts",
            "apps/server/test/**/*.test.ts",
            "apps/web/test/**/*.test.ts",
          ],
        },
      },
      {
        extends: true,
        test: {
          name: "integration",
          pool: "forks",
          poolOptions: {
            forks: {
              singleFork: true,
            },
          },
          fileParallelism: false,
          include: [
            "packages/adapters/test/integration/**/*.test.ts",
            "apps/llm-gateway/test/**/*.test.ts",
            "tests/**/*.test.ts",
          ],
        },
      },
    ],
  },
});
