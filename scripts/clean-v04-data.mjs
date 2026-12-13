#!/usr/bin/env node
/**
 * Safely removes legacy v0.4 split-directory databases, per-user folders,
 * and file-based secret caches (`control.db*`, `users/`, `secrets.json`, `secrets/`)
 * while strictly preserving v0.5+ unified data (`agentmeal.db*`, `receipts/`, `logs/`).
 *
 * Runs in safe dry-run preview mode by default; pass `--yes` to actually delete.
 *
 * Usage:
 *   node scripts/clean-v04-data.mjs [--data-dir <dir>] [--yes] [--include-legacy-backups]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const LEGACY_TOP_LEVEL_ENTRIES = [
  "control.db",
  "control.db-wal",
  "control.db-shm",
  "users",
  "secrets.json",
  "secrets",
];

function computeEntryStats(targetPath) {
  const stat = fs.lstatSync(targetPath);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    return { files: 1, bytes: stat.size };
  }
  let files = 0;
  let bytes = 0;
  for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
    const child = path.join(targetPath, entry.name);
    const sub = computeEntryStats(child);
    files += sub.files;
    bytes += sub.bytes;
  }
  return { files, bytes };
}

function findLegacyV1BackupDirs(dataDir) {
  const backupsDir = path.join(dataDir, "backups");
  if (!fs.existsSync(backupsDir)) return [];
  const legacyDirs = [];
  for (const entry of fs.readdirSync(backupsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(backupsDir, entry.name);
    const manifestPath = path.join(candidate, "manifest.json");
    if (!fs.existsSync(manifestPath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      if (parsed && parsed.version === 1) {
        legacyDirs.push({
          relativePath: path.posix.join("backups", entry.name),
          fullPath: candidate,
        });
      }
    } catch {
      // Ignore unreadable or non-JSON manifests
    }
  }
  return legacyDirs;
}

export function runCleanV04Data(options = {}) {
  const dataDir = path.resolve(
    options.dataDir ??
      process.env.AGENTMEAL_DATA_DIR ??
      path.join(os.homedir(), ".agent-meal"),
  );
  const execute = Boolean(options.yes);
  const includeLegacyBackups = Boolean(options.includeLegacyBackups);

  if (!fs.existsSync(dataDir)) {
    return {
      ok: true,
      dryRun: !execute,
      dataDir,
      targets: [],
      totalFiles: 0,
      totalBytes: 0,
      deletedCount: 0,
    };
  }

  const candidates = [];
  for (const relName of LEGACY_TOP_LEVEL_ENTRIES) {
    const fullPath = path.resolve(dataDir, relName);
    if (fs.existsSync(fullPath)) {
      candidates.push({ relativePath: relName, fullPath });
    }
  }

  if (includeLegacyBackups) {
    candidates.push(...findLegacyV1BackupDirs(dataDir));
  }

  const targets = [];
  let totalFiles = 0;
  let totalBytes = 0;
  let deletedCount = 0;

  for (const item of candidates) {
    const { files, bytes } = computeEntryStats(item.fullPath);
    totalFiles += files;
    totalBytes += bytes;

    let deleted = false;
    if (execute) {
      fs.rmSync(item.fullPath, { recursive: true, force: true });
      deleted = true;
      deletedCount += 1;
    }

    targets.push({
      relativePath: item.relativePath,
      files,
      bytes,
      deleted,
    });
  }

  return {
    ok: true,
    dryRun: !execute,
    dataDir,
    targets,
    totalFiles,
    totalBytes,
    deletedCount,
  };
}

function parseCliArgs(argv) {
  const args = { yes: false, includeLegacyBackups: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--data-dir" && argv[i + 1]) {
      args.dataDir = argv[++i];
    } else if (token === "--yes" || token === "--force") {
      args.yes = true;
    } else if (token === "--include-legacy-backups") {
      args.includeLegacyBackups = true;
    } else if (token === "--help" || token === "-h") {
      console.log(
        "Usage: node scripts/clean-v04-data.mjs [--data-dir <dir>] [--yes] [--include-legacy-backups]",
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
    const result = runCleanV04Data(parseCliArgs(process.argv.slice(2)));
    console.log(JSON.stringify(result, null, 2));
  } catch (err) {
    console.error(
      `[AgentMeal Clean v0.4] 失败: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  }
}
