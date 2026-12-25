#!/usr/bin/env node
/**
 * Re-encrypts all AES-256-GCM rows in `system_secrets` and `user_secrets`
 * inside PostgreSQL using the current `AGENTMEAL_SECRETS_MASTER_KEY`.
 *
 * Usage:
 *   DATABASE_SYSTEM_URL=postgresql://agentmeal_system:agentmeal_system_dev@localhost:5432/agentmeal \
 *   AGENTMEAL_SECRETS_MASTER_KEY=<NEW_KEY> \
 *   AGENTMEAL_SECRETS_PREVIOUS_MASTER_KEYS=<OLD_KEY> \
 *   node scripts/rotate-master-key.mjs [--database-url <url>]
 */
import crypto from "node:crypto";
import { createRequire } from "node:module";

const requireFromAdapters = createRequire(
  new URL("../packages/adapters/package.json", import.meta.url),
);
const { Pool } = requireFromAdapters("pg");

const SECRET_ENVELOPE_FORMAT = "v1:aes-256-gcm";

function parseArgs(argv) {
  let databaseUrl =
    process.env.DATABASE_SYSTEM_URL ||
    process.env.DATABASE_URL ||
    "postgresql://agentmeal_system:agentmeal_system_dev@localhost:5432/agentmeal";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--database-url" && argv[i + 1]) {
      databaseUrl = argv[i + 1];
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node scripts/rotate-master-key.mjs [--database-url <postgres-url>]",
      );
      process.exit(0);
    }
  }
  return { databaseUrl };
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

async function main() {
  const { databaseUrl } = parseArgs(process.argv.slice(2));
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

  const pool = new Pool({ connectionString: databaseUrl });
  const client = await pool.connect();

  try {
    const nowIso = new Date().toISOString();
    let rotatedSystem = 0;
    let rotatedUsers = 0;
    let skippedSystem = 0;
    let skippedUsers = 0;

    await client.query("BEGIN");
    try {
      const systemRes = await client.query(
        "SELECT id, key_id, format, iv, tag, ciphertext FROM system_secrets FOR UPDATE",
      );
      for (const row of systemRes.rows) {
        const aad = buildAad("system_secrets", row.id);
        const { plaintext, usedKeyId } = decryptEnvelope(ring, row, aad);
        if (usedKeyId === current.keyId && row.key_id === current.keyId) {
          skippedSystem += 1;
          continue;
        }
        const next = encryptEnvelope(current, plaintext, aad);
        await client.query(
          `UPDATE system_secrets
           SET key_id = $1, format = $2, iv = $3, tag = $4, ciphertext = $5, updated_at = $6
           WHERE id = $7`,
          [
            next.keyId,
            next.format,
            next.iv,
            next.tag,
            next.ciphertext,
            nowIso,
            row.id,
          ],
        );
        rotatedSystem += 1;
      }

      const userRes = await client.query(
        "SELECT user_id, key_id, format, iv, tag, ciphertext FROM user_secrets FOR UPDATE",
      );
      for (const row of userRes.rows) {
        const aad = buildAad("user_secrets", row.user_id);
        const { plaintext, usedKeyId } = decryptEnvelope(ring, row, aad);
        if (usedKeyId === current.keyId && row.key_id === current.keyId) {
          skippedUsers += 1;
          continue;
        }
        const next = encryptEnvelope(current, plaintext, aad);
        await client.query(
          `UPDATE user_secrets
           SET key_id = $1, format = $2, iv = $3, tag = $4, ciphertext = $5, updated_at = $6
           WHERE user_id = $7`,
          [
            next.keyId,
            next.format,
            next.iv,
            next.tag,
            next.ciphertext,
            nowIso,
            row.user_id,
          ],
        );
        rotatedUsers += 1;
      }

      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    }

    console.log(
      JSON.stringify({
        ok: true,
        targetKeyId: current.keyId,
        rotatedSystem,
        rotatedUsers,
        skippedSystem,
        skippedUsers,
      }),
    );
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error(
    `[secrets:rotate] Failed: ${err instanceof Error ? err.message : String(err)}`,
  );
  process.exit(1);
});
