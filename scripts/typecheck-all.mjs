import { execFileSync } from "node:child_process";
import path from "node:path";

const tscScript = path.resolve(
  process.cwd(),
  "node_modules",
  "typescript",
  "bin",
  "tsc",
);

// Temporarily scoped to packages/protocol and packages/core during Plan 018
// before adapters/gateway/services are rebuilt in Plans 019-021.
const configs = [
  "packages/protocol/tsconfig.json",
  "packages/core/tsconfig.json",
];

for (const cfg of configs) {
  console.log(`Typechecking ${cfg}...`);
  execFileSync(process.execPath, [tscScript, "-p", cfg], {
    stdio: "inherit",
  });
}

console.log("All TypeScript projects passed strict typecheck.");
