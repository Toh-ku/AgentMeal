import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const rootDir = process.cwd();
const tscScript = path.resolve(rootDir, "node_modules", "typescript", "bin", "tsc");
const cacheDir = path.resolve(rootDir, "node_modules", ".cache", "tsc");
fs.mkdirSync(cacheDir, { recursive: true });

// Node packages & tests share identical compilerOptions (NodeNext + strict), so one
// unified incremental graph checks all 10 Node/test projects in parallel with apps/web.
const projects = [
  { name: "workspace-node", config: "tsconfig.typecheck.json" },
  { name: "apps-web", config: "apps/web/tsconfig.json" },
];

function runTsc(project) {
  return new Promise((resolve, reject) => {
    const tsBuildInfoFile = path.join(cacheDir, `${project.name}.tsbuildinfo`);
    const child = spawn(
      process.execPath,
      [
        tscScript,
        "-p",
        project.config,
        "--noEmit",
        "--incremental",
        "--tsBuildInfoFile",
        tsBuildInfoFile,
      ],
      { stdio: "inherit" },
    );
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`Typecheck failed for ${project.config} (exit ${code})`));
      }
    });
  });
}

await Promise.all(projects.map(runTsc));
console.log("All TypeScript projects passed strict typecheck.");
