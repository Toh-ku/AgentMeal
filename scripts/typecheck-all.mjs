import { execFileSync } from "node:child_process";
import path from "node:path";

const tscScript = path.resolve(
  process.cwd(),
  "node_modules",
  "typescript",
  "bin",
  "tsc",
);

const configs = [
  "packages/protocol/tsconfig.json",
  "packages/core/tsconfig.json",
  "packages/adapters/tsconfig.json",
  "apps/llm-gateway/tsconfig.json",
  "apps/server/tsconfig.json",
  "apps/worker-agent/tsconfig.json",
  "apps/worker-receipt/tsconfig.json",
  "apps/worker-async/tsconfig.json",
  "apps/cron/tsconfig.json",
  "apps/web/tsconfig.json",
  "tsconfig.tests.json",
];

for (const cfg of configs) {
  console.log(`Typechecking ${cfg}...`);
  execFileSync(process.execPath, [tscScript, "-p", cfg], {
    stdio: "inherit",
  });
}

console.log("All TypeScript projects passed strict typecheck.");
