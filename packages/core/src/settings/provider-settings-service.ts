import {
  UpdateProviderSettingsInputSchema,
  type ProviderSettingsView,
  type UpdateProviderSettingsInput,
} from "@agent-meal/protocol";
import type {
  AuditRepository,
  Clock,
  IdGenerator,
  SecretStore,
  StoredProviderSettings,
  TransactionManager,
} from "../ports/index.js";
import { maskSecret, redact } from "../security/redact.js";

const DEFAULT_SETTINGS: StoredProviderSettings = {
  provider: "deepseek",
  baseUrl: "https://api.deepseek.com",
  chatModel: "deepseek-chat",
  visionModel: "deepseek-flash",
  apiKey: null,
  visionProvider: null,
  visionBaseUrl: null,
  visionApiKey: null,
  updatedAt: null,
};

export class ProviderSettingsService {
  constructor(
    private readonly secretStore: SecretStore,
    private readonly audit: AuditRepository,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly tx?: TransactionManager,
  ) {}

  private runInTx<T>(fn: () => T): T {
    return this.tx ? this.tx.runInTransaction(fn) : fn();
  }

  getView(): ProviderSettingsView {
    const stored = this.secretStore.getProviderSettings() ?? DEFAULT_SETTINGS;
    return this.toView(stored);
  }

  update(rawInput: UpdateProviderSettingsInput): ProviderSettingsView {
    const input = UpdateProviderSettingsInputSchema.parse(rawInput);
    const existing = this.secretStore.getProviderSettings() ?? DEFAULT_SETTINGS;
    const nowIso = this.clock.now().toISOString();

    const next: StoredProviderSettings = {
      provider: input.provider,
      baseUrl:
        input.baseUrl !== undefined
          ? input.baseUrl
          : input.provider === "deepseek"
            ? "https://api.deepseek.com"
            : existing.baseUrl,
      chatModel: input.chatModel,
      visionModel: input.visionModel,
      apiKey: input.apiKey !== undefined ? input.apiKey : existing.apiKey,
      visionProvider:
        input.visionProvider !== undefined
          ? input.visionProvider
          : existing.visionProvider,
      visionBaseUrl:
        input.visionBaseUrl !== undefined
          ? input.visionBaseUrl
          : existing.visionBaseUrl,
      visionApiKey:
        input.visionApiKey !== undefined
          ? input.visionApiKey
          : existing.visionApiKey,
      updatedAt: nowIso,
    };

    this.runInTx(() => {
      this.audit.append({
        id: this.ids.nextId("aud"),
        eventType: "settings.provider_updated",
        actor: "user",
        entityType: "ProviderSettings",
        entityId: "default",
        payload: redact({
          provider: next.provider,
          chatModel: next.chatModel,
          visionModel: next.visionModel,
          apiKey: next.apiKey,
          visionApiKey: next.visionApiKey,
        }),
        createdAt: nowIso,
      });

      this.secretStore.saveProviderSettings(next);
    });

    return this.toView(next);
  }

  private toView(settings: StoredProviderSettings): ProviderSettingsView {
    return {
      provider: settings.provider,
      baseUrl: settings.baseUrl,
      chatModel: settings.chatModel,
      visionModel: settings.visionModel,
      apiKeyConfigured: Boolean(settings.apiKey),
      apiKeyMasked: maskSecret(settings.apiKey),
      visionProvider: settings.visionProvider,
      visionBaseUrl: settings.visionBaseUrl,
      visionApiKeyConfigured: Boolean(settings.visionApiKey),
      visionApiKeyMasked: maskSecret(settings.visionApiKey),
      updatedAt: settings.updatedAt,
    };
  }
}
