import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  AppError,
  type SecretStore,
  type StoredProviderSettings,
  type StoredWebhookSecrets,
  type WebhookSecretStore,
} from "@agent-meal/core";

export interface FileSecretStoreOptions {
  allowEnvFallback?: boolean;
  /**
   * Optional JSON filename inside `dataDir` (defaults to `"secrets.json"`).
   * Must be a single filename without directory separators.
   */
  fileName?: string;
  /**
   * Optional 32-byte AES-256-GCM master key (64-char hex or 32-byte base64).
   * Defaults to `process.env.AGENTMEAL_SECRETS_MASTER_KEY`. Pass `null` to
   * explicitly disable encryption even if the env var is present.
   */
  masterKey?: string | null;
}

interface EncryptedSecretEnvelope {
  format: "v1:aes-256-gcm";
  iv: string;
  tag: string;
  ciphertext: string;
}

const ENVELOPE_FORMAT = "v1:aes-256-gcm";

export function parseMasterKey(raw?: string | null): Buffer | null {
  if (!raw || !raw.trim()) {
    return null;
  }
  const trimmed = raw.trim();
  if (/^[a-fA-F0-9]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, "hex");
  }
  const b64 = Buffer.from(trimmed, "base64");
  if (b64.byteLength === 32 && b64.toString("base64").replace(/=+$/, "") === trimmed.replace(/=+$/, "")) {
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

function isEncryptedEnvelope(value: unknown): value is EncryptedSecretEnvelope {
  if (!value || typeof value !== "object") return false;
  const obj = value as Record<string, unknown>;
  return (
    obj.format === ENVELOPE_FORMAT &&
    typeof obj.iv === "string" &&
    typeof obj.tag === "string" &&
    typeof obj.ciphertext === "string"
  );
}

function encryptPayload(plaintext: string, key: Buffer): EncryptedSecretEnvelope {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return {
    format: ENVELOPE_FORMAT,
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: encrypted.toString("base64"),
  };
}

function decryptPayload(envelope: EncryptedSecretEnvelope, key: Buffer): string {
  try {
    const iv = Buffer.from(envelope.iv, "base64");
    const tag = Buffer.from(envelope.tag, "base64");
    const ciphertext = Buffer.from(envelope.ciphertext, "base64");
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]);
    return decrypted.toString("utf8");
  } catch {
    throw new AppError({
      code: "INTERNAL_ERROR",
      message:
        "无法解密 secrets.json，请检查 AGENTMEAL_SECRETS_MASTER_KEY 是否正确或文件是否受损。",
      statusCode: 500,
      retryable: false,
    });
  }
}

interface SecretsDocument extends Partial<StoredProviderSettings> {
  webhook?: StoredWebhookSecrets | null;
}

export class FileSecretStore implements SecretStore, WebhookSecretStore {
  private readonly filePath: string;
  private readonly allowEnvFallback: boolean;
  private readonly explicitMasterKey: string | null | undefined;

  constructor(dataDir: string, options: FileSecretStoreOptions = {}) {
    const fileName = options.fileName ?? "secrets.json";
    if (
      !fileName ||
      fileName.includes("/") ||
      fileName.includes("\\") ||
      fileName.includes("..")
    ) {
      throw new AppError({
        code: "PATH_TRAVERSAL_BLOCKED",
        message: "非法的密钥文件名格式。",
        statusCode: 400,
      });
    }
    this.filePath = path.resolve(dataDir, fileName);
    this.allowEnvFallback = options.allowEnvFallback ?? true;
    this.explicitMasterKey = options.masterKey;
    // Validate explicitly provided master key eagerly (fail-fast)
    if (options.masterKey !== undefined && options.masterKey !== null) {
      parseMasterKey(options.masterKey);
    }
  }

  private resolveMasterKey(): Buffer | null {
    if (this.explicitMasterKey === null) {
      return null;
    }
    const raw =
      this.explicitMasterKey !== undefined
        ? this.explicitMasterKey
        : process.env.AGENTMEAL_SECRETS_MASTER_KEY;
    return parseMasterKey(raw);
  }

  private readDocument(): SecretsDocument | null {
    if (!fs.existsSync(this.filePath)) {
      return null;
    }
    const raw = fs.readFileSync(this.filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (isEncryptedEnvelope(parsed)) {
      const key = this.resolveMasterKey();
      if (!key) {
        throw new AppError({
          code: "INTERNAL_ERROR",
          message:
            "secrets.json 已启用静态加密，请设置正确的 AGENTMEAL_SECRETS_MASTER_KEY 环境变量。",
          statusCode: 500,
          retryable: false,
        });
      }
      const decrypted = decryptPayload(parsed, key);
      return JSON.parse(decrypted) as SecretsDocument;
    }
    return parsed as SecretsDocument;
  }

  private writeDocument(doc: SecretsDocument): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });

    const key = this.resolveMasterKey();
    const plaintext = JSON.stringify(doc, null, 2);
    const serialized = key
      ? JSON.stringify(encryptPayload(plaintext, key), null, 2)
      : plaintext;

    const tmpPath = path.join(
      dir,
      `${path.basename(this.filePath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
    );

    const fd = fs.openSync(tmpPath, "w", 0o600);
    try {
      fs.writeFileSync(fd, serialized, "utf8");
      fs.fsyncSync(fd);
    } catch (err) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // ignore
      }
      throw err;
    }
    fs.closeSync(fd);

    try {
      fs.renameSync(tmpPath, this.filePath);
    } catch (err) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // ignore
      }
      throw err;
    }
  }

  getProviderSettings(): StoredProviderSettings | null {
    const doc = this.readDocument();
    if (doc && typeof doc.provider === "string" && typeof doc.chatModel === "string") {
      const { webhook: _ignored, ...providerPart } = doc;
      return providerPart as StoredProviderSettings;
    }

    if (!this.allowEnvFallback) {
      return null;
    }

    const envKey = process.env.AGENTMEAL_MODEL_API_KEY?.trim();
    if (envKey) {
      return {
        provider: "deepseek",
        baseUrl: "https://api.deepseek.com",
        chatModel: "deepseek-chat",
        visionModel: "deepseek-flash",
        apiKey: envKey,
        visionProvider: null,
        visionBaseUrl: null,
        visionApiKey: null,
        updatedAt: null,
      };
    }

    return null;
  }

  saveProviderSettings(settings: StoredProviderSettings): void {
    const existing = this.readDocument();
    const nextDoc: SecretsDocument = {
      ...settings,
      ...(existing?.webhook !== undefined ? { webhook: existing.webhook } : {}),
    };
    this.writeDocument(nextDoc);
  }

  getWebhookSecrets(): StoredWebhookSecrets | null {
    const doc = this.readDocument();
    if (!doc?.webhook) {
      return null;
    }
    return {
      webhookUrl: doc.webhook.webhookUrl ?? null,
      authSecret: doc.webhook.authSecret ?? null,
      updatedAt: doc.webhook.updatedAt ?? null,
    };
  }

  saveWebhookSecrets(secrets: StoredWebhookSecrets): void {
    const existing = this.readDocument() ?? {};
    const nextDoc: SecretsDocument = {
      ...existing,
      webhook: {
        webhookUrl: secrets.webhookUrl,
        authSecret: secrets.authSecret,
        updatedAt: secrets.updatedAt,
      },
    };
    this.writeDocument(nextDoc);
  }
}
