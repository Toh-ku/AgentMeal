import {
  AppError,
  type PubSub,
  type StoredWebhookSecrets,
  type WebhookSecretStore,
} from "@agent-meal/core";
import { toIsoString } from "./mappers.js";
import { assertSafeUserId } from "./pools.js";
import type { PgTransactionManager } from "./transaction-manager.js";

export const WEBHOOK_SECRET_INVALIDATION_CHANNEL =
  "secrets:webhook:invalidate";

export const PG_SECRET_ENVELOPE_FORMAT = "v1:aes-256-gcm" as const;

export interface PgEncryptedEnvelopeRecord {
  keyId: string;
  format: typeof PG_SECRET_ENVELOPE_FORMAT;
  iv: string;
  tag: string;
  ciphertext: string;
}

export interface PgSecretCipher {
  encrypt(plaintext: string, aad: string): PgEncryptedEnvelopeRecord;
  decrypt(
    envelope: PgEncryptedEnvelopeRecord,
    aad: string,
  ): { plaintext: string; usedKeyId: string; needsReencrypt: boolean };
}

export function buildPgSecretAad(
  tableName: "system_secrets" | "user_secrets",
  subjectId: string,
): string {
  return `agentmeal:secret:v1:${tableName}:${subjectId}`;
}

interface SecretEnvelopeRow {
  key_id: string;
  format: string;
  iv: string;
  tag: string;
  ciphertext: string;
  updated_at: Date | string;
}

export class PgSystemSecretStore {
  constructor(
    private readonly txManager: PgTransactionManager,
    private readonly cipher: PgSecretCipher,
  ) {}

  async getJson<T = unknown>(): Promise<T | null> {
    const raw = await this.get();
    if (!raw) return null;
    return JSON.parse(raw) as T;
  }

  async get(): Promise<string | null> {
    return this.txManager.withSystemClient(async (client) => {
      const res = await client.query<SecretEnvelopeRow>(
        `SELECT key_id, format, iv, tag, ciphertext, updated_at
         FROM system_secrets
         WHERE id = 'default'`,
      );
      const row = res.rows[0];
      if (!row) return null;
      if (row.format !== PG_SECRET_ENVELOPE_FORMAT) {
        throw new Error(`Unsupported system_secrets format: ${row.format}`);
      }
      const { plaintext } = this.cipher.decrypt(
        {
          keyId: row.key_id,
          format: PG_SECRET_ENVELOPE_FORMAT,
          iv: row.iv,
          tag: row.tag,
          ciphertext: row.ciphertext,
        },
        buildPgSecretAad("system_secrets", "default"),
      );
      return plaintext;
    });
  }

  async set(plaintext: string, updatedAt: string): Promise<void> {
    const envelope = this.cipher.encrypt(
      plaintext,
      buildPgSecretAad("system_secrets", "default"),
    );
    await this.txManager.withSystemTransaction(async (client) => {
      await client.query(
        `INSERT INTO system_secrets (
           id, key_id, format, iv, tag, ciphertext, updated_at
         )
         VALUES ('default', $1, $2, $3, $4, $5, $6)
         ON CONFLICT (id) DO UPDATE SET
           key_id = EXCLUDED.key_id,
           format = EXCLUDED.format,
           iv = EXCLUDED.iv,
           tag = EXCLUDED.tag,
           ciphertext = EXCLUDED.ciphertext,
           updated_at = EXCLUDED.updated_at`,
        [
          envelope.keyId,
          envelope.format,
          envelope.iv,
          envelope.tag,
          envelope.ciphertext,
          updatedAt,
        ],
      );
    });
  }

  async delete(): Promise<void> {
    await this.txManager.withSystemTransaction(async (client) => {
      await client.query(`DELETE FROM system_secrets WHERE id = 'default'`);
    });
  }
}

export class PgUserWebhookSecretStore implements WebhookSecretStore {
  private readonly userId: string;
  private readonly pubSub?: PubSub;
  private readonly invalidationChannel: string;

  constructor(
    private readonly txManager: PgTransactionManager,
    userId: string,
    private readonly cipher?: PgSecretCipher,
    options?: { pubSub?: PubSub; invalidationChannel?: string },
  ) {
    this.userId = assertSafeUserId(userId);
    this.pubSub = options?.pubSub;
    this.invalidationChannel =
      options?.invalidationChannel ?? WEBHOOK_SECRET_INVALIDATION_CHANNEL;
  }

  private requireCipher(): PgSecretCipher {
    if (!this.cipher) {
      throw new AppError({
        code: "INTERNAL_ERROR",
        message: "PgUserWebhookSecretStore 未注入密钥加密器（PgSecretCipher）。",
        statusCode: 500,
        retryable: false,
      });
    }
    return this.cipher;
  }

  async getWebhookSecrets(): Promise<StoredWebhookSecrets | null> {
    return this.txManager.withTenantRead(this.userId, async (client) => {
      const res = await client.query<SecretEnvelopeRow>(
        `SELECT key_id, format, iv, tag, ciphertext, updated_at
         FROM user_secrets
         WHERE user_id = $1`,
        [this.userId],
      );
      const row = res.rows[0];
      if (!row) return null;
      if (row.format !== PG_SECRET_ENVELOPE_FORMAT) {
        throw new Error(`Unsupported user_secrets format: ${row.format}`);
      }
      const { plaintext } = this.requireCipher().decrypt(
        {
          keyId: row.key_id,
          format: PG_SECRET_ENVELOPE_FORMAT,
          iv: row.iv,
          tag: row.tag,
          ciphertext: row.ciphertext,
        },
        buildPgSecretAad("user_secrets", this.userId),
      );
      const parsed = JSON.parse(plaintext) as StoredWebhookSecrets;
      return {
        webhookUrl: parsed.webhookUrl ?? null,
        authSecret: parsed.authSecret ?? null,
        signingSecret: parsed.signingSecret ?? null,
        updatedAt: parsed.updatedAt ?? toIsoString(row.updated_at),
      };
    });
  }

  async saveWebhookSecrets(secrets: StoredWebhookSecrets): Promise<void> {
    const hasAny =
      Boolean(secrets.webhookUrl && secrets.webhookUrl.trim()) ||
      Boolean(secrets.authSecret && secrets.authSecret.trim()) ||
      Boolean(secrets.signingSecret && secrets.signingSecret.trim());

    await this.txManager.withTenantWrite(this.userId, async (client) => {
      if (!hasAny) {
        await client.query(`DELETE FROM user_secrets WHERE user_id = $1`, [
          this.userId,
        ]);
        return;
      }

      const payload: StoredWebhookSecrets = {
        webhookUrl: secrets.webhookUrl?.trim() || null,
        authSecret: secrets.authSecret?.trim() || null,
        signingSecret: secrets.signingSecret?.trim() || null,
        updatedAt: secrets.updatedAt,
      };
      const envelope = this.requireCipher().encrypt(
        JSON.stringify(payload),
        buildPgSecretAad("user_secrets", this.userId),
      );
      const updatedAt = secrets.updatedAt ?? new Date().toISOString();

      await client.query(
        `INSERT INTO user_secrets (
           user_id, key_id, format, iv, tag, ciphertext, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (user_id) DO UPDATE SET
           key_id = EXCLUDED.key_id,
           format = EXCLUDED.format,
           iv = EXCLUDED.iv,
           tag = EXCLUDED.tag,
           ciphertext = EXCLUDED.ciphertext,
           updated_at = EXCLUDED.updated_at`,
        [
          this.userId,
          envelope.keyId,
          envelope.format,
          envelope.iv,
          envelope.tag,
          envelope.ciphertext,
          updatedAt,
        ],
      );
    });

    if (this.pubSub) {
      await this.pubSub.publish(
        this.invalidationChannel,
        JSON.stringify({ userId: this.userId }),
      );
    }
  }
}
