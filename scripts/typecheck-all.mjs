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
  "packages/fakes/tsconfig.json",
  "apps/server/tsconfig.json",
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
