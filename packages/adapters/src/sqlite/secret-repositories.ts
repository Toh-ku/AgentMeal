import {
  AppError,
  type SecretStore,
  type StoredProviderSettings,
  type StoredWebhookSecrets,
  type WebhookSecretStore,
} from "@agent-meal/core";
import { assertSafeUserId, type SqliteDatabase } from "./database.js";
import {
  buildSecretAad,
  SECRET_ENVELOPE_FORMAT,
  type SecretEnvelopeCipher,
} from "./secret-cipher.js";

const DEFAULT_SECRET_CACHE_TTL_MS = 60_000;

interface SecretRow {
  key_id: string;
  format: string;
  iv: string;
  tag: string;
  ciphertext: string;
  updated_at: string;
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

export class SecretMemoryCache<T> {
  private readonly entries = new Map<string, CacheEntry<T>>();

  constructor(private readonly ttlMs = DEFAULT_SECRET_CACHE_TTL_MS) {}

  get(key: string): { hit: true; value: T } | { hit: false } {
    const entry = this.entries.get(key);
    if (!entry) return { hit: false };
    if (Date.now() > entry.expiresAt) {
      this.entries.delete(key);
      return { hit: false };
    }
    return { hit: true, value: structuredClone(entry.value) };
  }

  set(key: string, value: T): void {
    this.entries.set(key, {
      value: structuredClone(value),
      expiresAt: Date.now() + this.ttlMs,
    });
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }
}

export interface SqliteSystemSecretStoreOptions {
  allowEnvFallback?: boolean;
  cacheTtlMs?: number;
}

const SYSTEM_SECRETS_AAD = buildSecretAad("system_secrets", "default");

/**
 * Stores admin-managed shared model provider settings in `system_secrets`
 * as AES-256-GCM encrypted envelopes (ADR 0022 & ADR 0025).
 */
export class SqliteSystemSecretStore implements SecretStore {
  private readonly allowEnvFallback: boolean;
  private readonly cache: SecretMemoryCache<StoredProviderSettings | null>;

  constructor(
    private readonly sqlite: SqliteDatabase,
    private readonly cipher: SecretEnvelopeCipher,
    options: SqliteSystemSecretStoreOptions = {},
  ) {
    this.allowEnvFallback = options.allowEnvFallback ?? true;
    this.cache = new SecretMemoryCache(
      options.cacheTtlMs ?? DEFAULT_SECRET_CACHE_TTL_MS,
    );
  }

  invalidateCache(): void {
    this.cache.clear();
  }

  getProviderSettings(): StoredProviderSettings | null {
    const cached = this.cache.get("default");
    if (cached.hit) {
      if (cached.value) {
        return cached.value;
      }
      return this.resolveEnvFallback();
    }

    const row = this.sqlite
      .prepareCached("SELECT * FROM system_secrets WHERE id = 'default'")
      .get() as SecretRow | undefined;

    if (!row) {
      this.cache.set("default", null);
      return this.resolveEnvFallback();
    }

    const { plaintext } = this.cipher.decrypt(
      {
        keyId: row.key_id,
        format: row.format as typeof SECRET_ENVELOPE_FORMAT,
        iv: row.iv,
        tag: row.tag,
        ciphertext: row.ciphertext,
      },
      SYSTEM_SECRETS_AAD,
    );

    const parsed = JSON.parse(plaintext) as StoredProviderSettings;
    this.cache.set("default", parsed);
    return structuredClone(parsed);
  }

  saveProviderSettings(settings: StoredProviderSettings): void {
    const nowIso = settings.updatedAt ?? new Date().toISOString();
    const envelope = this.cipher.encrypt(
      JSON.stringify(settings),
      SYSTEM_SECRETS_AAD,
    );

    this.sqlite
      .prepareCached(
        `INSERT INTO system_secrets (
          id, key_id, format, iv, tag, ciphertext, updated_at
        ) VALUES ('default', ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          key_id = excluded.key_id,
          format = excluded.format,
          iv = excluded.iv,
          tag = excluded.tag,
          ciphertext = excluded.ciphertext,
          updated_at = excluded.updated_at`,
      )
      .run(
        envelope.keyId,
        envelope.format,
        envelope.iv,
        envelope.tag,
        envelope.ciphertext,
        nowIso,
      );

    this.cache.set("default", settings);
  }

  private resolveEnvFallback(): StoredProviderSettings | null {
    if (!this.allowEnvFallback) {
      return null;
    }
    const envKey = process.env.AGENTMEAL_MODEL_API_KEY?.trim();
    if (!envKey) {
      return null;
    }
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
}

/**
 * Tenant-scoped encrypted store for optional user Webhook credentials
 * persisted in `user_secrets` (ADR 0022 & ADR 0025).
 */
export class SqliteUserWebhookSecretStore implements WebhookSecretStore {
  private readonly aad: string;

  constructor(
    private readonly sqlite: SqliteDatabase,
    private readonly userId: string,
    private readonly cipher: SecretEnvelopeCipher,
    private readonly sharedCache?: SecretMemoryCache<StoredWebhookSecrets | null>,
  ) {
    assertSafeUserId(userId);
    this.aad = buildSecretAad("user_secrets", userId);
  }

  getWebhookSecrets(): StoredWebhookSecrets | null {
    const cached = this.sharedCache?.get(this.userId);
    if (cached?.hit) {
      return cached.value;
    }

    const row = this.sqlite
      .prepareCached("SELECT * FROM user_secrets WHERE user_id = ?")
      .get(this.userId) as SecretRow | undefined;

    if (!row) {
      this.sharedCache?.set(this.userId, null);
      return null;
    }

    const { plaintext } = this.cipher.decrypt(
      {
        keyId: row.key_id,
        format: row.format as typeof SECRET_ENVELOPE_FORMAT,
        iv: row.iv,
        tag: row.tag,
        ciphertext: row.ciphertext,
      },
      this.aad,
    );

    const parsed = JSON.parse(plaintext) as StoredWebhookSecrets;
    const normalized: StoredWebhookSecrets = {
      webhookUrl: parsed.webhookUrl ?? null,
      authSecret: parsed.authSecret ?? null,
      signingSecret: parsed.signingSecret ?? null,
      updatedAt: parsed.updatedAt ?? null,
    };
    this.sharedCache?.set(this.userId, normalized);
    return structuredClone(normalized);
  }

  saveWebhookSecrets(secrets: StoredWebhookSecrets): void {
    const webhookUrl = secrets.webhookUrl?.trim() || null;
    const authSecret = secrets.authSecret?.trim() || null;
    const signingSecret = secrets.signingSecret?.trim() || null;

    if (!webhookUrl && !authSecret && !signingSecret) {
      this.sqlite
        .prepareCached("DELETE FROM user_secrets WHERE user_id = ?")
        .run(this.userId);
      this.sharedCache?.set(this.userId, null);
      return;
    }

    const nowIso = secrets.updatedAt ?? new Date().toISOString();
    const payload: StoredWebhookSecrets = {
      webhookUrl,
      authSecret,
      signingSecret,
      updatedAt: nowIso,
    };
    const envelope = this.cipher.encrypt(JSON.stringify(payload), this.aad);

    this.sqlite
      .prepareCached(
        `INSERT INTO user_secrets (
          user_id, key_id, format, iv, tag, ciphertext, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET
          key_id = excluded.key_id,
          format = excluded.format,
          iv = excluded.iv,
          tag = excluded.tag,
          ciphertext = excluded.ciphertext,
          updated_at = excluded.updated_at`,
      )
      .run(
        this.userId,
        envelope.keyId,
        envelope.format,
        envelope.iv,
        envelope.tag,
        envelope.ciphertext,
        nowIso,
      );

    this.sharedCache?.set(this.userId, payload);
  }
}

export interface SecretRotationResult {
  currentKeyId: string;
  systemRotated: number;
  userRotated: number;
  totalRotated: number;
}

/**
 * Re-encrypts all `system_secrets` and `user_secrets` rows whose `key_id`
 * differs from the current master key inside a single SQLite transaction.
 */
export function reencryptAllSecretsWithCurrentMasterKey(
  sqlite: SqliteDatabase,
  cipher: SecretEnvelopeCipher,
): SecretRotationResult {
  const currentKeyId = cipher.getCurrentKeyId();
  if (!currentKeyId) {
    throw new AppError({
      code: "INTERNAL_ERROR",
      message:
        "未配置有效的 AGENTMEAL_SECRETS_MASTER_KEY，无法执行主密钥轮换重加密。",
      statusCode: 500,
      retryable: false,
    });
  }

  let systemRotated = 0;
  let userRotated = 0;
  const nowIso = new Date().toISOString();

  sqlite.runInTransaction(() => {
    const sysRows = sqlite.db
      .prepare("SELECT * FROM system_secrets WHERE key_id != ?")
      .all(currentKeyId) as unknown as Array<SecretRow & { id: string }>;

    for (const row of sysRows) {
      const { plaintext } = cipher.decrypt(
        {
          keyId: row.key_id,
          format: row.format as typeof SECRET_ENVELOPE_FORMAT,
          iv: row.iv,
          tag: row.tag,
          ciphertext: row.ciphertext,
        },
        SYSTEM_SECRETS_AAD,
      );
      const next = cipher.encrypt(plaintext, SYSTEM_SECRETS_AAD);
      sqlite.db
        .prepare(
          `UPDATE system_secrets
           SET key_id = ?, format = ?, iv = ?, tag = ?, ciphertext = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          next.keyId,
          next.format,
          next.iv,
          next.tag,
          next.ciphertext,
          nowIso,
          row.id,
        );
      systemRotated += 1;
    }

    const userRows = sqlite.db
      .prepare("SELECT * FROM user_secrets WHERE key_id != ?")
      .all(currentKeyId) as unknown as Array<SecretRow & { user_id: string }>;

    for (const row of userRows) {
      const aad = buildSecretAad("user_secrets", row.user_id);
      const { plaintext } = cipher.decrypt(
        {
          keyId: row.key_id,
          format: row.format as typeof SECRET_ENVELOPE_FORMAT,
          iv: row.iv,
          tag: row.tag,
          ciphertext: row.ciphertext,
        },
        aad,
      );
      const next = cipher.encrypt(plaintext, aad);
      sqlite.db
        .prepare(
          `UPDATE user_secrets
           SET key_id = ?, format = ?, iv = ?, tag = ?, ciphertext = ?, updated_at = ?
           WHERE user_id = ?`,
        )
        .run(
          next.keyId,
          next.format,
          next.iv,
          next.tag,
          next.ciphertext,
          nowIso,
          row.user_id,
        );
      userRotated += 1;
    }
  });

  return {
    currentKeyId,
    systemRotated,
    userRotated,
    totalRotated: systemRotated + userRotated,
  };
}
