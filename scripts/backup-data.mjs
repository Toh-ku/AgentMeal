#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const SAFE_USER_ID_REGEX = /^usr_[a-f0-9]{16}$/;

function formatBackupTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return [
    date.getUTCFullYear(),
    pad(date.getUTCMonth() + 1),
    pad(date.getUTCDate()),
    "T",
    pad(date.getUTCHours()),
    pad(date.getUTCMinutes()),
    pad(date.getUTCSeconds()),
    "Z",
  ].join("");
}

function vacuumDatabaseInto(sourceDbPath, targetDbPath) {
  fs.mkdirSync(path.dirname(targetDbPath), { recursive: true });
  if (fs.existsSync(targetDbPath)) {
    fs.rmSync(targetDbPath, { force: true });
  }

  const resolvedTarget = path.resolve(targetDbPath);
  const escapedTarget = resolvedTarget.replaceAll("'", "''");

  const srcDb = new DatabaseSync(sourceDbPath);
  try {
    srcDb.exec("PRAGMA busy_timeout = 5000;");
    srcDb.exec(`VACUUM INTO '${escapedTarget}';`);
  } finally {
    srcDb.close();
  }

  // Verify snapshot integrity immediately
  const verifyDb = new DatabaseSync(resolvedTarget, { readOnly: true });
  try {
    const row = verifyDb.prepare("PRAGMA integrity_check;").get();
    const status = row ? Object.values(row)[0] : null;
    if (status !== "ok") {
      throw new Error(
        `SQLite integrity_check failed for ${resolvedTarget}: ${String(status)}`,
      );
    }
  } finally {
    verifyDb.close();
  }

  return fs.statSync(resolvedTarget).size;
}

/**
 * Performs a zero-downtime, WAL-consistent hot backup of control.db and all
 * tenant agentmeal.db files using SQLite VACUUM INTO + PRAGMA integrity_check.
 */
export function runHotBackup(options = {}) {
  const dataDir = path.resolve(
    options.dataDir ??
      process.env.AGENTMEAL_DATA_DIR ??
      path.join(os.homedir(), ".agent-meal"),
  );
  const now = new Date();
  const outDir = path.resolve(
    options.outDir ?? path.join(dataDir, "backups", formatBackupTimestamp(now)),
  );
  const includeSecrets = Boolean(options.includeSecrets);

  if (!fs.existsSync(dataDir)) {
    throw new Error(`数据目录不存在: ${dataDir}`);
  }

  fs.mkdirSync(outDir, { recursive: true });

  const databases = [];
  const unifiedSrc = path.join(dataDir, "agentmeal.db");
  if (fs.existsSync(unifiedSrc)) {
    const unifiedTarget = path.join(outDir, "agentmeal.db");
    const sizeBytes = vacuumDatabaseInto(unifiedSrc, unifiedTarget);
    databases.push({
      kind: "unified",
      relativePath: "agentmeal.db",
      sizeBytes,
      integrityOk: true,
    });
  }

  const controlSrc = path.join(dataDir, "control.db");
  if (fs.existsSync(controlSrc)) {
    const controlTarget = path.join(outDir, "control.db");
    const sizeBytes = vacuumDatabaseInto(controlSrc, controlTarget);
    databases.push({
      kind: "control",
      relativePath: "control.db",
      sizeBytes,
      integrityOk: true,
    });
  }

  const usersDir = path.join(dataDir, "users");
  if (fs.existsSync(usersDir)) {
    for (const entry of fs.readdirSync(usersDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !SAFE_USER_ID_REGEX.test(entry.name)) {
        continue;
      }
      const userId = entry.name;
      const tenantDbSrc = path.join(usersDir, userId, "agentmeal.db");
      if (fs.existsSync(tenantDbSrc)) {
        const rel = path.posix.join("users", userId, "agentmeal.db");
        const tenantDbTarget = path.join(outDir, "users", userId, "agentmeal.db");
        const sizeBytes = vacuumDatabaseInto(tenantDbSrc, tenantDbTarget);
        databases.push({
          kind: "tenant",
          userId,
          relativePath: rel,
          sizeBytes,
          integrityOk: true,
        });
      }

      if (includeSecrets) {
        const userSecretSrc = path.join(usersDir, userId, "secrets.json");
        if (fs.existsSync(userSecretSrc)) {
          const userSecretTarget = path.join(
            outDir,
            "users",
            userId,
            "secrets.json",
          );
          fs.mkdirSync(path.dirname(userSecretTarget), { recursive: true });
          fs.copyFileSync(userSecretSrc, userSecretTarget);
        }
      }
    }
  }

  if (includeSecrets) {
    const rootSecretSrc = path.join(dataDir, "secrets.json");
    if (fs.existsSync(rootSecretSrc)) {
      fs.copyFileSync(rootSecretSrc, path.join(outDir, "secrets.json"));
    }
    const flatSecretsDir = path.join(dataDir, "secrets");
    if (fs.existsSync(flatSecretsDir)) {
      const targetSecretsDir = path.join(outDir, "secrets");
      fs.mkdirSync(targetSecretsDir, { recursive: true });
      for (const entry of fs.readdirSync(flatSecretsDir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith(".json")) {
          fs.copyFileSync(
            path.join(flatSecretsDir, entry.name),
            path.join(targetSecretsDir, entry.name),
          );
        }
      }
    }
  }

  const manifest = {
    version: 1,
    createdAt: now.toISOString(),
    dataDir,
    outDir,
    secretsIncluded: includeSecrets,
    integrityOk: true,
    databases,
  };

  fs.writeFileSync(
    path.join(outDir, "manifest.json"),
    JSON.stringify(manifest, null, 2),
    "utf8",
  );

  return manifest;
}

function parseCliArgs(argv) {
  const args = { includeSecrets: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--data-dir" && argv[i + 1]) {
      args.dataDir = argv[++i];
    } else if (token === "--out" && argv[i + 1]) {
      args.outDir = argv[++i];
    } else if (token === "--include-secrets") {
      args.includeSecrets = true;
    }
  }
  return args;
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const manifest = runHotBackup(parseCliArgs(process.argv.slice(2)));
  console.log(
    `[AgentMeal Backup] 热备完成: ${manifest.outDir} (databases=${manifest.databases.length}, secretsIncluded=${manifest.secretsIncluded}, integrityOk=${manifest.integrityOk})`,
  );
}
