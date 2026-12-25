import type { ReminderChannel } from "@agent-meal/protocol";
import {
  AppError,
  maskWebhookUrl,
  type PubSub,
  type ReminderWebhookGateway,
  type StoredWebhookSecrets,
  type WebhookCredentialsPatch,
  type WebhookCredentialsSummary,
  type WebhookDispatchResult,
  type WebhookExpiringItemSummary,
  type WebhookSecretStore,
  type WebhookSender,
} from "@agent-meal/core";

export interface StoredWebhookGatewayOptions {
  cacheTtlMs?: number;
  pubSub?: PubSub;
  userId?: string;
  invalidationChannel?: string;
}

/**
 * Adapter-side gateway binding a tenant's encrypted `WebhookSecretStore` to an
 * outbound `WebhookSender`, ensuring decrypted URLs and Bearer tokens never
 * cross into `packages/core` (ADR 0020 & ADR 0022).
 */
export class StoredWebhookGateway implements ReminderWebhookGateway {
  private readonly cacheTtlMs: number;
  private cachedSecrets: {
    value: StoredWebhookSecrets | null;
    expiresAtMs: number;
  } | null = null;
  private unsubscribeInvalidation: (() => Promise<void>) | null = null;

  constructor(
    private readonly secretStore: WebhookSecretStore,
    private readonly sender: WebhookSender,
    private readonly options: StoredWebhookGatewayOptions = {},
  ) {
    this.cacheTtlMs = Math.max(0, options.cacheTtlMs ?? 0);
  }

  async startInvalidationListener(): Promise<void> {
    if (this.unsubscribeInvalidation || !this.options.pubSub) {
      return;
    }
    const channel =
      this.options.invalidationChannel ?? "secrets:webhook:invalidate";
    const targetUserId = this.options.userId;
    this.unsubscribeInvalidation = await this.options.pubSub.subscribe(
      channel,
      (message) => {
        if (!targetUserId) {
          this.invalidate();
          return;
        }
        try {
          const parsed = JSON.parse(message) as { userId?: string };
          if (!parsed.userId || parsed.userId === targetUserId) {
            this.invalidate();
          }
        } catch {
          this.invalidate();
        }
      },
    );
  }

  async stopInvalidationListener(): Promise<void> {
    if (this.unsubscribeInvalidation) {
      const unsub = this.unsubscribeInvalidation;
      this.unsubscribeInvalidation = null;
      await unsub();
    }
  }

  invalidate(): void {
    this.cachedSecrets = null;
  }

  private async loadSecrets(): Promise<StoredWebhookSecrets | null> {
    const nowMs = Date.now();
    if (
      this.cacheTtlMs > 0 &&
      this.cachedSecrets &&
      nowMs < this.cachedSecrets.expiresAtMs
    ) {
      return this.cachedSecrets.value;
    }

    const loaded = await this.secretStore.getWebhookSecrets();
    if (this.cacheTtlMs > 0) {
      this.cachedSecrets = {
        value: loaded,
        expiresAtMs: nowMs + this.cacheTtlMs,
      };
    }
    return loaded;
  }

  private summarize(
    webhookUrl: string | null | undefined,
    authSecret: string | null | undefined,
    signingSecret: string | null | undefined,
  ): WebhookCredentialsSummary {
    const hasUrl = Boolean(webhookUrl && webhookUrl.trim().length > 0);
    const hasAuthSecret = Boolean(authSecret && authSecret.trim().length > 0);
    const hasSigningSecret = Boolean(
      signingSecret && signingSecret.trim().length > 0,
    );
    return {
      webhookUrlConfigured: hasUrl,
      webhookUrlMasked: hasUrl ? maskWebhookUrl(webhookUrl) : null,
      authSecretConfigured: hasAuthSecret,
      signingSecretConfigured: hasSigningSecret,
    };
  }

  async getSummary(): Promise<WebhookCredentialsSummary> {
    const secrets = await this.loadSecrets();
    return this.summarize(
      secrets?.webhookUrl,
      secrets?.authSecret,
      secrets?.signingSecret,
    );
  }

  async validateUrl(url: string): Promise<void> {
    await this.sender.validateUrl(url);
  }

  async updateCredentials(
    patch: WebhookCredentialsPatch,
  ): Promise<WebhookCredentialsSummary> {
    const existing = await this.loadSecrets();
    const nextWebhookUrl =
      patch.webhookUrl !== undefined
        ? patch.webhookUrl?.trim() || null
        : (existing?.webhookUrl ?? null);
    const nextAuthSecret =
      patch.authSecret !== undefined
        ? patch.authSecret?.trim() || null
        : (existing?.authSecret ?? null);
    const nextSigningSecret =
      patch.signingSecret !== undefined
        ? patch.signingSecret?.trim() || null
        : (existing?.signingSecret ?? null);

    const nextSecrets: StoredWebhookSecrets = {
      webhookUrl: nextWebhookUrl,
      authSecret: nextAuthSecret,
      signingSecret: nextSigningSecret,
      updatedAt: patch.updatedAt,
    };

    await this.secretStore.saveWebhookSecrets(nextSecrets);

    if (this.cacheTtlMs > 0) {
      this.cachedSecrets = {
        value: nextSecrets,
        expiresAtMs: Date.now() + this.cacheTtlMs,
      };
    } else {
      this.cachedSecrets = null;
    }

    return this.summarize(nextWebhookUrl, nextAuthSecret, nextSigningSecret);
  }

  async dispatch(input: {
    channel: ReminderChannel;
    title: string;
    body: string;
    items: WebhookExpiringItemSummary[];
    isTest: boolean;
    signal?: AbortSignal;
  }): Promise<WebhookDispatchResult> {
    const secrets = await this.loadSecrets();
    const webhookUrl = secrets?.webhookUrl?.trim() ?? "";
    if (!webhookUrl) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: "尚未配置 Webhook 地址，请先保存后再发送提醒。",
        statusCode: 400,
        retryable: false,
      });
    }

    await this.sender.validateUrl(webhookUrl);

    return this.sender.send({
      url: webhookUrl,
      channel: input.channel,
      title: input.title,
      body: input.body,
      items: input.items,
      authSecret: secrets?.authSecret ?? null,
      signingSecret: secrets?.signingSecret ?? null,
      isTest: input.isTest,
      signal: input.signal,
    });
  }
}
