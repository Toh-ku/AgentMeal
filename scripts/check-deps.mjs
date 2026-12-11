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
  "@earendil-works/pi-agent-core",
  "@earendil-works/pi-ai",
  "@agent-meal/adapters",
  "@agent-meal/server",
  "@agent-meal/web",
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
  const forbiddenImports = ["node:sqlite", "hono", "react", "@agent-meal/adapters", "@agent-meal/server"];
  for (const imp of forbiddenImports) {
    if (content.includes(`"${imp}"`) || content.includes(`'${imp}'`)) {
      errors.push(`${file} must not import "${imp}"`);
    }
  }
}

const adapterPeers = ["sqlite", "storage", "secrets", "security", "pi", "webhook"];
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

if (errors.length > 0) {
  console.error("Dependency boundary check failed:");
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log("Dependency boundary check passed.");
