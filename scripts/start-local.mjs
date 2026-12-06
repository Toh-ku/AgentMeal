import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const rootDir = process.cwd();
const args = process.argv.slice(2);
const forceRebuild = args.includes("--rebuild");
const serverArgs = args.filter((arg) => arg !== "--rebuild");

const webDistIndex = path.resolve(rootDir, "apps", "web", "dist", "index.html");
const viteBin = path.resolve(
  rootDir,
  "apps",
  "web",
  "node_modules",
  "vite",
  "bin",
  "vite.js",
);
const tsxBin = path.resolve(rootDir, "node_modules", "tsx", "dist", "cli.mjs");
const serverEntry = path.resolve(rootDir, "apps", "server", "src", "main.ts");

if (forceRebuild || !fs.existsSync(webDistIndex)) {
  console.log("[AgentMeal] Building Web UI static assets (apps/web/dist)...");
  execFileSync(process.execPath, [viteBin, "build", "apps/web"], {
    cwd: rootDir,
    stdio: "inherit",
  });
}

const child = spawn(process.execPath, [tsxBin, serverEntry, ...serverArgs], {
  cwd: rootDir,
  env: process.env,
  stdio: "inherit",
});

const forwardSignal = (signal) => {
  if (!child.killed) {
    child.kill(signal);
  }
};
process.on("SIGINT", () => forwardSignal("SIGINT"));
process.on("SIGTERM", () => forwardSignal("SIGTERM"));

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
