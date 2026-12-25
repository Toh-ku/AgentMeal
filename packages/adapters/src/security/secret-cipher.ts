import crypto from "node:crypto";
import { AppError } from "@agent-meal/core";

export const SECRET_ENVELOPE_FORMAT = "v1:aes-256-gcm" as const;

export interface EncryptedEnvelopeRecord {
  keyId: string;
  format: typeof SECRET_ENVELOPE_FORMAT;
  iv: string;
  tag: string;
  ciphertext: string;
}

export interface SecretEnvelopeCipherOptions {
  /**
   * 32-byte AES-256-GCM master key (64-char hex or 32-byte base64).
   * - `undefined`: reads `process.env.AGENTMEAL_SECRETS_MASTER_KEY`
   * - `null` or `""`: disables master key (write operations fail closed)
   */
  masterKey?: string | null;
  /**
   * Optional historical master keys (comma-separated string or string array)
   * used to decrypt envelopes encrypted under previous keys during rotation.
   * Defaults to `process.env.AGENTMEAL_SECRETS_PREVIOUS_MASTER_KEYS`.
   */
  previousMasterKeys?: string | string[] | null;
}

interface KeyRingEntry {
  keyId: string;
  key: Buffer;
}

export function parseSecretMasterKey(raw?: string | null): Buffer | null {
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
  throw new AppError({
    code: "VALIDATION_ERROR",
    message:
      "AGENTMEAL_SECRETS_MASTER_KEY 格式无效，必须为 64 位十六进制或 32 字节 Base64 密钥。",
    statusCode: 500,
    retryable: false,
  });
}

export function deriveMasterKeyId(key: Buffer): string {
  return crypto
    .createHash("sha256")
    .update("agentmeal:key-id:v1:")
    .update(key)
    .digest("hex")
    .slice(0, 12);
}

export function parsePreviousSecretMasterKeys(
  raw?: string | string[] | null,
): Buffer[] {
  if (!raw) return [];
  const items = Array.isArray(raw) ? raw : raw.split(",");
  const keys: Buffer[] = [];
  for (const entry of items) {
    const parsed = parseSecretMasterKey(entry);
    if (parsed) {
      keys.push(parsed);
    }
  }
  return keys;
}

export function buildSecretAad(
  tableName: "system_secrets" | "user_secrets",
  subjectId: string,
): string {
  return `agentmeal:secret:v1:${tableName}:${subjectId}`;
}

export class SecretEnvelopeCipher {
  private readonly explicitMasterKey: string | null | undefined;
  private readonly explicitPreviousKeys: string | string[] | null | undefined;

  constructor(options: SecretEnvelopeCipherOptions = {}) {
    this.explicitMasterKey = options.masterKey;
    this.explicitPreviousKeys = options.previousMasterKeys;
    // Fail-fast on malformed key syntax at initialization
    this.resolveKeyRing();
  }

  private resolveKeyRing(): {
    current: KeyRingEntry | null;
    all: KeyRingEntry[];
  } {
    const rawCurrent =
      this.explicitMasterKey !== undefined
        ? this.explicitMasterKey
        : process.env.AGENTMEAL_SECRETS_MASTER_KEY;
    const currentBuf = parseSecretMasterKey(rawCurrent);
    const current: KeyRingEntry | null = currentBuf
      ? { keyId: deriveMasterKeyId(currentBuf), key: currentBuf }
      : null;

    const rawPrev =
      this.explicitPreviousKeys !== undefined
        ? this.explicitPreviousKeys
        : process.env.AGENTMEAL_SECRETS_PREVIOUS_MASTER_KEYS;
    const prevBufs = parsePreviousSecretMasterKeys(rawPrev);

    const byId = new Map<string, KeyRingEntry>();
    if (current) {
      byId.set(current.keyId, current);
    }
    for (const buf of prevBufs) {
      const keyId = deriveMasterKeyId(buf);
      if (!byId.has(keyId)) {
        byId.set(keyId, { keyId, key: buf });
      }
    }

    return { current, all: [...byId.values()] };
  }

  hasCurrentMasterKey(): boolean {
    return this.resolveKeyRing().current !== null;
  }

  getCurrentKeyId(): string | null {
    return this.resolveKeyRing().current?.keyId ?? null;
  }

  encrypt(plaintext: string, aad: string): EncryptedEnvelopeRecord {
    const { current } = this.resolveKeyRing();
    if (!current) {
      throw new AppError({
        code: "INTERNAL_ERROR",
        message:
          "未配置有效的 AGENTMEAL_SECRETS_MASTER_KEY（需 32 字节 Hex 或 Base64），已安全拒绝写入密钥。请先生成主密钥并配置环境变量后重试。",
        statusCode: 500,
        retryable: false,
      });
    }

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

  decrypt(
    envelope: EncryptedEnvelopeRecord,
    aad: string,
  ): { plaintext: string; usedKeyId: string; needsReencrypt: boolean } {
    if (envelope.format !== SECRET_ENVELOPE_FORMAT) {
      throw new AppError({
        code: "INTERNAL_ERROR",
        message: "不支持的密钥密文格式，请检查数据库版本或主密钥配置。",
        statusCode: 500,
        retryable: false,
      });
    }

    const { current, all } = this.resolveKeyRing();
    if (all.length === 0) {
      throw new AppError({
        code: "INTERNAL_ERROR",
        message:
          "密钥库已启用强制加密，请配置正确的 AGENTMEAL_SECRETS_MASTER_KEY 环境变量。",
        statusCode: 500,
        retryable: false,
      });
    }

    const matching = all.filter((entry) => entry.keyId === envelope.keyId);
    const candidates = matching.length > 0 ? matching : all;

    const iv = Buffer.from(envelope.iv, "base64");
    const tag = Buffer.from(envelope.tag, "base64");
    const ciphertext = Buffer.from(envelope.ciphertext, "base64");
    const aadBuf = Buffer.from(aad, "utf8");

    for (const candidate of candidates) {
      try {
        const decipher = crypto.createDecipheriv(
          "aes-256-gcm",
          candidate.key,
          iv,
        );
        decipher.setAAD(aadBuf);
        decipher.setAuthTag(tag);
        const decrypted = Buffer.concat([
          decipher.update(ciphertext),
          decipher.final(),
        ]);
        return {
          plaintext: decrypted.toString("utf8"),
          usedKeyId: candidate.keyId,
          needsReencrypt: Boolean(
            current && candidate.keyId !== current.keyId,
          ),
        };
      } catch {
        // Try next candidate key if any
      }
    }

    throw new AppError({
      code: "INTERNAL_ERROR",
      message:
        "无法解密密钥记录，请检查 AGENTMEAL_SECRETS_MASTER_KEY / AGENTMEAL_SECRETS_PREVIOUS_MASTER_KEYS 是否正确或密文是否受损。",
      statusCode: 500,
      retryable: false,
    });
  }
}
