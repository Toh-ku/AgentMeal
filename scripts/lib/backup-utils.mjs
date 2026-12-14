import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export function formatUtcTimestamp(date = new Date()) {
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

export function sha256File(filePath) {
  const buf = fs.readFileSync(filePath);
  const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
  return { sha256, sizeBytes: buf.byteLength };
}

export function resolveContainedPath(rootDir, relativePath) {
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

export function verifySqliteIntegrity(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare("PRAGMA integrity_check;").get();
    const status = row ? Object.values(row)[0] : null;
    if (status !== "ok") {
      throw new Error(
        `SQLite integrity_check failed for ${dbPath}: ${String(status)}`,
      );
    }
  } finally {
    db.close();
  }
}
