import type { StoredWebhookSecrets, WebhookSecretStore } from "@agent-meal/core";

export interface SecretMemoryCacheOptions {
  ttlMs?: number;
  maxEntries?: number;
}

interface CacheEntry<T> {
  value: T;
  expiresAtMs: number;
}

export class SecretMemoryCache<T> {
  private readonly entries = new Map<string, CacheEntry<T>>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(options: SecretMemoryCacheOptions = {}) {
    this.ttlMs = Math.max(1_000, options.ttlMs ?? 60_000);
    this.maxEntries = Math.max(10, options.maxEntries ?? 2_000);
  }

  get(key: string): { hit: true; value: T } | { hit: false } {
    const entry = this.entries.get(key);
    if (!entry) {
      return { hit: false };
    }
    if (Date.now() >= entry.expiresAtMs) {
      this.entries.delete(key);
      return { hit: false };
    }
    return { hit: true, value: entry.value };
  }

  set(key: string, value: T): void {
    if (!this.entries.has(key) && this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(key, {
      value,
      expiresAtMs: Date.now() + this.ttlMs,
    });
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }
}

export class CachedWebhookSecretStore implements WebhookSecretStore {
  constructor(
    private readonly userId: string,
    private readonly inner: WebhookSecretStore,
    private readonly cache: SecretMemoryCache<StoredWebhookSecrets | null>,
  ) {}

  async getWebhookSecrets(): Promise<StoredWebhookSecrets | null> {
    const cached = this.cache.get(this.userId);
    if (cached.hit) {
      return cached.value;
    }
    const loaded = await this.inner.getWebhookSecrets();
    this.cache.set(this.userId, loaded);
    return loaded;
  }

  async saveWebhookSecrets(secrets: StoredWebhookSecrets): Promise<void> {
    await this.inner.saveWebhookSecrets(secrets);
    this.cache.set(this.userId, secrets);
  }
}
