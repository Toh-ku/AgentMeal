import fs from "node:fs";
import path from "node:path";

const rootDir = process.cwd();
const errors = [];

function readJson(relPath) {
  return JSON.parse(fs.readFileSync(path.join(rootDir, relPath), "utf8"));
}

function listTsFiles(dirRel) {
  const full = path.join(rootDir, dirRel);
  if (!fs.existsSync(full)) return [];
  const results = [];
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    const entryRel = path.join(dirRel, entry.name);
    if (entry.isDirectory()) {
      results.push(...listTsFiles(entryRel));
    } else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) {
      results.push(entryRel);
    }
  }
  return results;
}

function listWorkspacePackageDirs() {
  const dirs = [];
  for (const parent of ["packages", "apps"]) {
    const parentFull = path.join(rootDir, parent);
    if (!fs.existsSync(parentFull)) continue;
    for (const entry of fs.readdirSync(parentFull, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pkgRel = path.join(parent, entry.name);
      if (fs.existsSync(path.join(rootDir, pkgRel, "package.json"))) {
        dirs.push(pkgRel);
      }
    }
  }
  return dirs;
}

if (fs.existsSync(path.join(rootDir, "packages/fakes"))) {
  errors.push("packages/fakes must be completely removed (ADR 0041)");
}

for (const pkgDir of listWorkspacePackageDirs()) {
  const pkg = readJson(path.join(pkgDir, "package.json"));
  const allDeps = Object.keys({
    ...pkg.dependencies,
    ...pkg.peerDependencies,
    ...pkg.devDependencies,
  });
  if (allDeps.includes("@agent-meal/fakes")) {
    errors.push(`${pkgDir}/package.json must not depend on @agent-meal/fakes`);
  }
  for (const sub of ["src"]) {
    for (const file of listTsFiles(path.join(pkgDir, sub))) {
      const content = fs.readFileSync(path.join(rootDir, file), "utf8");
      if (content.includes('"@agent-meal/fakes"') || content.includes("'@agent-meal/fakes'")) {
        errors.push(`${file} must not import "@agent-meal/fakes"`);
      }
    }
  }
}

for (const testDir of ["packages/protocol/test", "packages/core/test"]) {
  for (const file of listTsFiles(testDir)) {
    const content = fs.readFileSync(path.join(rootDir, file), "utf8");
    if (content.includes('"@agent-meal/fakes"') || content.includes("'@agent-meal/fakes'")) {
      errors.push(`${file} must not import "@agent-meal/fakes"`);
    }
  }
}

const protocolPkg = readJson("packages/protocol/package.json");
const protocolDeps = Object.keys({
  ...protocolPkg.dependencies,
  ...protocolPkg.peerDependencies,
});
for (const dep of protocolDeps) {
  if (dep.startsWith("@agent-meal/")) {
    errors.push(`packages/protocol must not depend on internal package: ${dep}`);
  }
}

const corePkg = readJson("packages/core/package.json");
const forbiddenCoreDeps = [
  "hono",
  "@hono/node-server",
  "react",
  "better-sqlite3",
  "pg",
  "ioredis",
  "kafkajs",
  "@aws-sdk/client-s3",
  "@aws-sdk/s3-request-presigner",
  "@earendil-works/pi-agent-core",
  "@earendil-works/pi-ai",
  "@agent-meal/adapters",
  "@agent-meal/server",
  "@agent-meal/web",
  "@agent-meal/fakes",
];
const coreDeps = Object.keys({
  ...corePkg.dependencies,
  ...corePkg.peerDependencies,
});
for (const dep of coreDeps) {
  if (forbiddenCoreDeps.includes(dep)) {
    errors.push(`packages/core must not depend on forbidden package: ${dep}`);
  }
}

for (const file of listTsFiles("packages/core/src")) {
  const content = fs.readFileSync(path.join(rootDir, file), "utf8");
  const forbiddenImports = [
    "node:sqlite",
    "pg",
    "ioredis",
    "kafkajs",
    "@aws-sdk/client-s3",
    "@aws-sdk/s3-request-presigner",
    "hono",
    "react",
    "@earendil-works/pi-agent-core",
    "@earendil-works/pi-ai",
    "@agent-meal/adapters",
    "@agent-meal/server",
    "@agent-meal/fakes",
  ];
  for (const imp of forbiddenImports) {
    if (content.includes(`"${imp}"`) || content.includes(`'${imp}'`)) {
      errors.push(`${file} must not import "${imp}"`);
    }
  }
}

const adapterPeers = [
  "postgres",
  "redis",
  "kafka",
  "s3",
  "security",
  "pi",
  "webhook",
  "llm-gateway-client",
  "email",
];
for (const peer of adapterPeers) {
  for (const file of listTsFiles(path.join("packages/adapters/src", peer))) {
    const content = fs.readFileSync(path.join(rootDir, file), "utf8");
    for (const other of adapterPeers) {
      if (other === peer) continue;
      if (content.includes(`../${other}/`) || content.includes(`../${other}"`) || content.includes(`../${other}'`)) {
        errors.push(`${file} must not import peer adapter "${other}"`);
      }
    }
  }
}

if (fs.existsSync(path.join(rootDir, "apps/web/package.json"))) {
  const webPkg = readJson("apps/web/package.json");
  const webDeps = Object.keys({
    ...webPkg.dependencies,
    ...webPkg.peerDependencies,
    ...webPkg.devDependencies,
  });
  const forbiddenWebDeps = [
    "@agent-meal/core",
    "@agent-meal/adapters",
    "@agent-meal/server",
    "@agent-meal/fakes",
    "hono",
    "@hono/node-server",
    "@earendil-works/pi-agent-core",
    "@earendil-works/pi-ai",
  ];
  for (const dep of webDeps) {
    if (forbiddenWebDeps.includes(dep)) {
      errors.push(`apps/web must not depend on forbidden package: ${dep}`);
    }
  }

  for (const file of listTsFiles("apps/web/src")) {
    const content = fs.readFileSync(path.join(rootDir, file), "utf8");
    const forbiddenWebImports = [
      "@agent-meal/core",
      "@agent-meal/adapters",
      "@agent-meal/server",
      "@agent-meal/fakes",
      "node:sqlite",
      "hono",
    ];
    for (const imp of forbiddenWebImports) {
      if (content.includes(`"${imp}"`) || content.includes(`'${imp}'`)) {
        errors.push(`${file} must not import "${imp}"`);
      }
    }
  }
}

function checkAppBoundaries({ appDir, forbiddenPackages, forbiddenSymbols = [] }) {
  const pkgJsonPath = path.join(appDir, "package.json");
  if (!fs.existsSync(path.join(rootDir, pkgJsonPath))) return;

  const pkg = readJson(pkgJsonPath);
  const allDeps = Object.keys({
    ...pkg.dependencies,
    ...pkg.peerDependencies,
    ...pkg.devDependencies,
  });
  for (const dep of allDeps) {
    if (forbiddenPackages.includes(dep)) {
      errors.push(`${pkgJsonPath} must not depend on forbidden package: ${dep}`);
    }
  }

  for (const file of listTsFiles(path.join(appDir, "src"))) {
    const content = fs.readFileSync(path.join(rootDir, file), "utf8");
    for (const imp of forbiddenPackages) {
      if (content.includes(`"${imp}"`) || content.includes(`'${imp}'`)) {
        errors.push(`${file} must not import "${imp}"`);
      }
    }
    for (const sym of forbiddenSymbols) {
      const symRe = new RegExp(`\\b${sym}\\b`);
      if (symRe.test(content)) {
        errors.push(`${file} must not reference business service "${sym}"`);
      }
    }
  }
}

checkAppBoundaries({
  appDir: "apps/server",
  forbiddenPackages: [
    "@earendil-works/pi-agent-core",
    "@earendil-works/pi-ai",
    "node:sqlite",
    "@agent-meal/fakes",
  ],
});

checkAppBoundaries({
  appDir: "apps/llm-gateway",
  forbiddenPackages: [
    "@agent-meal/server",
    "@earendil-works/pi-agent-core",
    "node:sqlite",
    "@agent-meal/fakes",
  ],
  forbiddenSymbols: [
    "InventoryService",
    "AgentService",
    "IntakeService",
    "MealLogService",
    "PendingActionService",
    "ProfileService",
    "ReminderService",
    "ShoppingListService",
    "ConversationService",
    "AuthService",
    "AdminService",
    "CreditService",
  ],
});

for (const workerDir of [
  "apps/worker-agent",
  "apps/worker-receipt",
  "apps/worker-async",
  "apps/cron",
]) {
  checkAppBoundaries({
    appDir: workerDir,
    forbiddenPackages: [
      "node:sqlite",
      "@agent-meal/fakes",
      "@agent-meal/server",
    ],
  });
}

if (errors.length > 0) {
  console.error("Dependency boundary check failed:");
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log("Dependency boundary check passed.");
