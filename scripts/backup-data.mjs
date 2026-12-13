#!/usr/bin/env node
/**
 * Zero-downtime WAL-consistent hot backup for AgentMeal v0.5+ single SQLite DB
 * and flat receipt attachments (ADR 0024).
 *
 * Usage:
 *   node scripts/backup-data.mjs [--data-dir <dir>] [--out <dir>] [--without-receipts] [--keep-last <N>]
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const BACKUP_DIR_NAME_REGEX = /^\d{8}T\d{6}Z$/;
const DEFAULT_KEEP_LAST = 7;

export function formatBackupTimestamp(date = new Date()) {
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

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  const buf = fs.readFileSync(filePath);
  hash.update(buf);
  return { sha256: hash.digest("hex"), sizeBytes: buf.byteLength };
}

function resolveContainedPath(rootDir, relativePath) {
  const normalized = path.normalize(relativePath);
  const resolved = path.resolve(rootDir, normalized);
  const rootWithSep = rootDir.endsWith(path.sep)
    ? rootDir
    : `${rootDir}${path.sep}`;
  if (resolved !== rootDir && !resolved.startsWith(rootWithSep)) {
    throw new Error(`拒绝访问越界路径: ${relativePath}`);
  }
  return resolved;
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

  return sha256File(resolvedTarget);
}

function pruneOldBackups(parentDir, currentOutDir, keepLast) {
  if (!Number.isInteger(keepLast) || keepLast <= 0) {
    return [];
  }
  if (!BACKUP_DIR_NAME_REGEX.test(path.basename(currentOutDir))) {
    // Only rotate when writing into standard UTC-timestamped backup folders
    return [];
  }
  if (!fs.existsSync(parentDir)) {
    return [];
  }

  const resolvedCurrent = path.resolve(currentOutDir);
  const timestampDirs = fs
    .readdirSync(parentDir, { withFileTypes: true })
    .filter(
      (entry) => entry.isDirectory() && BACKUP_DIR_NAME_REGEX.test(entry.name),
    )
    .map((entry) => ({
      name: entry.name,
      fullPath: path.resolve(parentDir, entry.name),
    }))
    .sort((a, b) => b.name.localeCompare(a.name));

  const pruned = [];
  for (const candidate of timestampDirs.slice(keepLast)) {
    if (candidate.fullPath === resolvedCurrent) continue;
    fs.rmSync(candidate.fullPath, { recursive: true, force: true });
    pruned.push(candidate.name);
  }
  return pruned;
}

/**
 * Performs a WAL-consistent hot backup of `<dataDir>/agentmeal.db` and
 * (by default) all unpurged receipt images referenced by that snapshot.
 */
export function runHotBackup(options = {}) {
  const dataDir = path.resolve(
    options.dataDir ??
      process.env.AGENTMEAL_DATA_DIR ??
      path.join(os.homedir(), ".agent-meal"),
  );
  const now = options.now instanceof Date ? options.now : new Date();
  const outDir = path.resolve(
    options.outDir ?? path.join(dataDir, "backups", formatBackupTimestamp(now)),
  );
  const withoutReceipts = Boolean(options.withoutReceipts);
  const keepLast =
    options.keepLast !== undefined ? Number(options.keepLast) : DEFAULT_KEEP_LAST;

  if (!fs.existsSync(dataDir)) {
    throw new Error(`数据目录不存在: ${dataDir}`);
  }

  const unifiedSrc = path.join(dataDir, "agentmeal.db");
  if (!fs.existsSync(unifiedSrc)) {
    throw new Error(`未找到统一数据库文件: ${unifiedSrc}`);
  }

  fs.mkdirSync(outDir, { recursive: true });

  const targetDbPath = path.join(outDir, "agentmeal.db");
  const dbCheck = vacuumDatabaseInto(unifiedSrc, targetDbPath);

  const receipts = [];
  let totalReceiptBytes = 0;

  if (!withoutReceipts) {
    const snapDb = new DatabaseSync(targetDbPath, { readOnly: true });
    let rows = [];
    try {
      rows = snapDb
        .prepare(
          `SELECT id, relative_path, sha256, size_bytes
           FROM receipt_images
           WHERE purged_at IS NULL
           ORDER BY created_at ASC, id ASC`,
        )
        .all();
    } finally {
      snapDb.close();
    }

    const srcReceiptsRoot = path.resolve(dataDir, "receipts");
    const dstReceiptsRoot = path.resolve(outDir, "receipts");

    for (const row of rows) {
      const relPath = String(row.relative_path);
      const srcFile = resolveContainedPath(srcReceiptsRoot, relPath);
      if (!fs.existsSync(srcFile)) {
        throw new Error(`快照引用的原图文件缺失，无法构建一致备份: ${relPath}`);
      }
      const dstFile = resolveContainedPath(dstReceiptsRoot, relPath);
      fs.mkdirSync(path.dirname(dstFile), { recursive: true });
      fs.copyFileSync(srcFile, dstFile);

      const fileCheck = sha256File(dstFile);
      if (row.sha256 && fileCheck.sha256 !== String(row.sha256)) {
        throw new Error(
          `原图文件 SHA-256 与数据库记录不一致 (${relPath}): expected=${row.sha256}, actual=${fileCheck.sha256}`,
        );
      }
      receipts.push({
        id: String(row.id),
        relativePath: relPath.replaceAll("\\", "/"),
        sizeBytes: fileCheck.sizeBytes,
        sha256: fileCheck.sha256,
      });
      totalReceiptBytes += fileCheck.sizeBytes;
    }
  }

  const prunedBackups = pruneOldBackups(path.dirname(outDir), outDir, keepLast);

  const manifest = {
    version: 2,
    createdAt: now.toISOString(),
    dataDir,
    outDir,
    integrityOk: true,
    database: {
      relativePath: "agentmeal.db",
      sizeBytes: dbCheck.sizeBytes,
      sha256: dbCheck.sha256,
      integrityOk: true,
    },
    receiptsIncluded: !withoutReceipts,
    receiptCount: receipts.length,
    totalReceiptBytes,
    receipts,
    prunedBackups,
  };

  fs.writeFileSync(
    path.join(outDir, "manifest.json"),
    JSON.stringify(manifest, null, 2),
    "utf8",
  );

  return manifest;
}

function parseCliArgs(argv) {
  const args = { withoutReceipts: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--data-dir" && argv[i + 1]) {
      args.dataDir = argv[++i];
    } else if (token === "--out" && argv[i + 1]) {
      args.outDir = argv[++i];
    } else if (token === "--without-receipts") {
      args.withoutReceipts = true;
    } else if (token === "--keep-last" && argv[i + 1]) {
      const parsed = Number(argv[++i]);
      if (!Number.isInteger(parsed) || parsed < 0) {
        throw new Error("--keep-last 必须为非负整数");
      }
      args.keepLast = parsed;
    } else if (token === "--help" || token === "-h") {
      console.log(
        "Usage: node scripts/backup-data.mjs [--data-dir <dir>] [--out <dir>] [--without-receipts] [--keep-last <N>]",
      );
      process.exit(0);
    }
  }
  return args;
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  try {
    const manifest = runHotBackup(parseCliArgs(process.argv.slice(2)));
    console.log(
      `[AgentMeal Backup] 热备完成: ${manifest.outDir} (dbBytes=${manifest.database.sizeBytes}, receiptsIncluded=${manifest.receiptsIncluded}, receiptCount=${manifest.receiptCount}, pruned=${manifest.prunedBackups.length}, integrityOk=${manifest.integrityOk})`,
    );
  } catch (err) {
    console.error(
      `[AgentMeal Backup] 失败: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  }
}
