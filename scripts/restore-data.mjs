#!/usr/bin/env node
/**
 * Verified offline restore for AgentMeal v0.5+ backup packages (manifest v2).
 * Always validates manifest, SQLite integrity_check, and every receipt SHA-256
 * BEFORE modifying the target data directory.
 *
 * Usage:
 *   node scripts/restore-data.mjs --from <backupDir> [--data-dir <targetDir>] [--force]
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

function formatTimestamp(date = new Date()) {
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
  const buf = fs.readFileSync(filePath);
  return crypto.createHash("sha256").update(buf).digest("hex");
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

function verifySqliteIntegrity(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare("PRAGMA integrity_check;").get();
    const status = row ? Object.values(row)[0] : null;
    if (status !== "ok") {
      throw new Error(`SQLite integrity_check 失败 (${dbPath}): ${String(status)}`);
    }
  } finally {
    db.close();
  }
}

export function runRestore(options = {}) {
  if (!options.fromDir) {
    throw new Error("必须指定 --from <backupDir>");
  }
  const fromDir = path.resolve(options.fromDir);
  const targetDir = path.resolve(
    options.dataDir ??
      process.env.AGENTMEAL_DATA_DIR ??
      path.join(os.homedir(), ".agent-meal"),
  );
  const force = Boolean(options.force);

  if (!fs.existsSync(fromDir)) {
    throw new Error(`备份目录不存在: ${fromDir}`);
  }

  const manifestPath = path.join(fromDir, "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`备份包缺少 manifest.json: ${manifestPath}`);
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (manifest.version !== 2 || manifest.integrityOk !== true || !manifest.database) {
    throw new Error(
      `不支持或未通过校验的备份清单版本 (version=${String(manifest.version)})`,
    );
  }

  // 1. Pre-verify backup database SHA-256 + integrity_check BEFORE touching targetDir
  const backupDbPath = resolveContainedPath(
    fromDir,
    String(manifest.database.relativePath || "agentmeal.db"),
  );
  if (!fs.existsSync(backupDbPath)) {
    throw new Error(`备份数据库文件缺失: ${backupDbPath}`);
  }
  const actualDbHash = sha256File(backupDbPath);
  if (actualDbHash !== manifest.database.sha256) {
    throw new Error(
      `备份数据库 SHA-256 校验失败，已中止恢复 (expected=${manifest.database.sha256}, actual=${actualDbHash})`,
    );
  }
  verifySqliteIntegrity(backupDbPath);

  // 2. Pre-verify ALL listed receipt images BEFORE touching targetDir
  const receiptsList = Array.isArray(manifest.receipts) ? manifest.receipts : [];
  const backupReceiptsRoot = path.resolve(fromDir, "receipts");
  if (manifest.receiptsIncluded) {
    for (const item of receiptsList) {
      const rel = String(item.relativePath);
      const receiptFile = resolveContainedPath(backupReceiptsRoot, rel);
      if (!fs.existsSync(receiptFile)) {
        throw new Error(`备份原图文件缺失，已中止恢复: ${rel}`);
      }
      const actualHash = sha256File(receiptFile);
      if (item.sha256 && actualHash !== item.sha256) {
        throw new Error(
          `备份原图 SHA-256 校验失败，已中止恢复 (${rel}): expected=${item.sha256}, actual=${actualHash}`,
        );
      }
    }
  }

  // 3. Guard non-empty target directory unless --force is explicitly provided
  const targetDbPath = path.join(targetDir, "agentmeal.db");
  const targetWalPath = path.join(targetDir, "agentmeal.db-wal");
  const targetShmPath = path.join(targetDir, "agentmeal.db-shm");
  const targetReceiptsRoot = path.join(targetDir, "receipts");

  const hasExistingDb = fs.existsSync(targetDbPath);
  const hasExistingReceipts =
    fs.existsSync(targetReceiptsRoot) &&
    fs.readdirSync(targetReceiptsRoot).length > 0;

  if ((hasExistingDb || hasExistingReceipts) && !force) {
    throw new Error(
      `目标目录 ${targetDir} 已存在数据文件。请确认 AgentMeal 服务已停止，并传入 --force 以先创建安全回退副本再执行覆盖恢复。`,
    );
  }

  fs.mkdirSync(targetDir, { recursive: true });

  // 4. Move existing data into timestamped sibling rollback directory
  let rollbackDir = null;
  if (hasExistingDb || hasExistingReceipts) {
    rollbackDir = `${targetDir}.pre-restore-${formatTimestamp()}`;
    fs.mkdirSync(rollbackDir, { recursive: true });
    for (const [src, name] of [
      [targetDbPath, "agentmeal.db"],
      [targetWalPath, "agentmeal.db-wal"],
      [targetShmPath, "agentmeal.db-shm"],
    ]) {
      if (fs.existsSync(src)) {
        fs.renameSync(src, path.join(rollbackDir, name));
      }
    }
    if (fs.existsSync(targetReceiptsRoot)) {
      fs.renameSync(targetReceiptsRoot, path.join(rollbackDir, "receipts"));
    }
  }

  // 5. Atomically restore verified database and receipt attachments
  const stagingDbPath = `${targetDbPath}.restoring`;
  fs.copyFileSync(backupDbPath, stagingDbPath);
  fs.renameSync(stagingDbPath, targetDbPath);
  verifySqliteIntegrity(targetDbPath);

  let restoredReceipts = 0;
  if (manifest.receiptsIncluded) {
    for (const item of receiptsList) {
      const rel = String(item.relativePath);
      const srcFile = resolveContainedPath(backupReceiptsRoot, rel);
      const dstFile = resolveContainedPath(targetReceiptsRoot, rel);
      fs.mkdirSync(path.dirname(dstFile), { recursive: true });
      fs.copyFileSync(srcFile, dstFile);
      restoredReceipts += 1;
    }
  }

  return {
    ok: true,
    fromDir,
    targetDir,
    rollbackDir,
    restoredDbBytes: fs.statSync(targetDbPath).size,
    receiptsIncluded: Boolean(manifest.receiptsIncluded),
    restoredReceipts,
  };
}

function parseCliArgs(argv) {
  const args = { force: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--from" && argv[i + 1]) {
      args.fromDir = argv[++i];
    } else if (token === "--data-dir" && argv[i + 1]) {
      args.dataDir = argv[++i];
    } else if (token === "--force") {
      args.force = true;
    } else if (token === "--help" || token === "-h") {
      console.log(
        "Usage: node scripts/restore-data.mjs --from <backupDir> [--data-dir <targetDir>] [--force]",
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
    const result = runRestore(parseCliArgs(process.argv.slice(2)));
    console.log(JSON.stringify(result));
  } catch (err) {
    console.error(
      `[AgentMeal Restore] 失败: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  }
}
