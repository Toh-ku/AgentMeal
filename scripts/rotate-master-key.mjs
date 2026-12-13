#!/usr/bin/env node
/**
 * Re-encrypts all AES-256-GCM rows in `system_secrets` and `user_secrets`
 * inside `<DATA_DIR>/agentmeal.db` using the current `AGENTMEAL_SECRETS_MASTER_KEY`.
 *
 * Usage:
 *   AGENTMEAL_SECRETS_MASTER_KEY=<NEW_KEY> \
 *   AGENTMEAL_SECRETS_PREVIOUS_MASTER_KEYS=<OLD_KEY> \
 *   node scripts/rotate-master-key.mjs [--data-dir <dir>]
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const SECRET_ENVELOPE_FORMAT = "v1:aes-256-gcm";

function parseArgs(argv) {
  let dataDir =
    process.env.AGENTMEAL_DATA_DIR || path.join(os.homedir(), ".agent-meal");
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--data-dir" && argv[i + 1]) {
      dataDir = argv[i + 1];
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node scripts/rotate-master-key.mjs [--data-dir <dir>]",
      );
      process.exit(0);
    }
  }
  return { dataDir: path.resolve(dataDir) };
}

function parseMasterKey(raw, label) {
  if (!raw || !raw.trim()) {
    return null;
  }
  const trimmed = raw.trim();
  if (/^[a-fA-F0-9]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, "hex");
  }
  const b64 = Buffer.from(trimmed, "base64");
  if (
    b64.byteLength === 32 &&
    b64.toString("base64").replace(/=+$/, "") === trimmed.replace(/=+$/, "")
  ) {
    return b64;
  }
  throw new Error(
    `${label} 格式无效，必须为 64 位十六进制或 32 字节 Base64 密钥。`,
  );
}

function deriveKeyId(keyBuf) {
  return crypto
    .createHash("sha256")
    .update("agentmeal:key-id:v1:")
    .update(keyBuf)
    .digest("hex")
    .slice(0, 12);
}

function buildAad(tableName, subjectId) {
  return `agentmeal:secret:v1:${tableName}:${subjectId}`;
}

function encryptEnvelope(current, plaintext, aad) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", current.key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const encrypted = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return {
    keyId: current.keyId,
    format: SECRET_ENVELOPE_FORMAT,
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: encrypted.toString("base64"),
  };
}

function decryptEnvelope(ring, row, aad) {
  if (row.format !== SECRET_ENVELOPE_FORMAT) {
    throw new Error(`Unsupported secret format: ${row.format}`);
  }
  const matching = ring.filter((entry) => entry.keyId === row.key_id);
  const candidates = matching.length > 0 ? matching : ring;
  const iv = Buffer.from(row.iv, "base64");
  const tag = Buffer.from(row.tag, "base64");
  const ciphertext = Buffer.from(row.ciphertext, "base64");
  const aadBuf = Buffer.from(aad, "utf8");

  for (const candidate of candidates) {
    try {
      const decipher = crypto.createDecipheriv("aes-256-gcm", candidate.key, iv);
      decipher.setAAD(aadBuf);
      decipher.setAuthTag(tag);
      const plaintext = Buffer.concat([
        decipher.update(ciphertext),
        decipher.final(),
      ]).toString("utf8");
      return { plaintext, usedKeyId: candidate.keyId };
    } catch {
      // Try next key in ring
    }
  }
  throw new Error(
    `Failed to decrypt row (key_id=${row.key_id}, aad=${aad}). Verify AGENTMEAL_SECRETS_MASTER_KEY and AGENTMEAL_SECRETS_PREVIOUS_MASTER_KEYS.`,
  );
}

function main() {
  const { dataDir } = parseArgs(process.argv.slice(2));
  const currentBuf = parseMasterKey(
    process.env.AGENTMEAL_SECRETS_MASTER_KEY,
    "AGENTMEAL_SECRETS_MASTER_KEY",
  );
  if (!currentBuf) {
    throw new Error(
      "缺少 AGENTMEAL_SECRETS_MASTER_KEY 环境变量，无法执行主密钥轮换。",
    );
  }
  const current = { keyId: deriveKeyId(currentBuf), key: currentBuf };

  const byId = new Map([[current.keyId, current]]);
  const rawPrev = process.env.AGENTMEAL_SECRETS_PREVIOUS_MASTER_KEYS ?? "";
  for (const part of rawPrev.split(",")) {
    const parsed = parseMasterKey(part, "AGENTMEAL_SECRETS_PREVIOUS_MASTER_KEYS");
    if (parsed) {
      const id = deriveKeyId(parsed);
      if (!byId.has(id)) {
        byId.set(id, { keyId: id, key: parsed });
      }
    }
  }
  const ring = [...byId.values()];

  const dbPath = path.join(dataDir, "agentmeal.db");
  if (!fs.existsSync(dbPath)) {
    throw new Error(`未找到数据库文件：${dbPath}`);
  }

  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("PRAGMA foreign_keys = ON;");

    const nowIso = new Date().toISOString();
    let rotatedSystem = 0;
    let rotatedUsers = 0;
    let skippedSystem = 0;
    let skippedUsers = 0;

    db.exec("BEGIN IMMEDIATE");
    try {
      const systemRows = db
        .prepare("SELECT id, key_id, format, iv, tag, ciphertext FROM system_secrets")
        .all();
      const updateSystem = db.prepare(
        `UPDATE system_secrets
         SET key_id = ?, format = ?, iv = ?, tag = ?, ciphertext = ?, updated_at = ?
         WHERE id = ?`,
      );
      for (const row of systemRows) {
        const aad = buildAad("system_secrets", row.id);
        const { plaintext, usedKeyId } = decryptEnvelope(ring, row, aad);
        if (usedKeyId === current.keyId && row.key_id === current.keyId) {
          skippedSystem += 1;
          continue;
        }
        const next = encryptEnvelope(current, plaintext, aad);
        updateSystem.run(
          next.keyId,
          next.format,
          next.iv,
          next.tag,
          next.ciphertext,
          nowIso,
          row.id,
        );
        rotatedSystem += 1;
      }

      const userRows = db
        .prepare(
          "SELECT user_id, key_id, format, iv, tag, ciphertext FROM user_secrets",
        )
        .all();
      const updateUser = db.prepare(
        `UPDATE user_secrets
         SET key_id = ?, format = ?, iv = ?, tag = ?, ciphertext = ?, updated_at = ?
         WHERE user_id = ?`,
      );
      for (const row of userRows) {
        const aad = buildAad("user_secrets", row.user_id);
        const { plaintext, usedKeyId } = decryptEnvelope(ring, row, aad);
        if (usedKeyId === current.keyId && row.key_id === current.keyId) {
          skippedUsers += 1;
          continue;
        }
        const next = encryptEnvelope(current, plaintext, aad);
        updateUser.run(
          next.keyId,
          next.format,
          next.iv,
          next.tag,
          next.ciphertext,
          nowIso,
          row.user_id,
        );
        rotatedUsers += 1;
      }

      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }

    console.log(
      JSON.stringify({
        ok: true,
        dbPath,
        targetKeyId: current.keyId,
        rotatedSystem,
        rotatedUsers,
        skippedSystem,
        skippedUsers,
      }),
    );
  } finally {
    db.close();
  }
}

try {
  main();
} catch (err) {
  console.error(
    `[secrets:rotate] Failed: ${err instanceof Error ? err.message : String(err)}`,
  );
  process.exit(1);
}
