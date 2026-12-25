import crypto from "node:crypto";
import {
  UpdateReminderSettingsInputSchema,
  type ReminderChannel,
  type ReminderSettings,
  type ReminderSettingsView,
  type TestReminderOutput,
  type UpdateReminderSettingsInput,
} from "@agent-meal/protocol";
import {
  DEFAULT_TIMEZONE,
  getLocalDateAndHour,
  isValidIanaTimezone,
} from "../date-utils.js";
import { AppError } from "../errors.js";
import type { InventoryService } from "../inventory/inventory-service.js";
import {
  runInOptionalTx,
  type AuditRepository,
  type Clock,
  type IdGenerator,
  type ReminderSettingsRepository,
  type ReminderWebhookGateway,
  type TransactionManager,
  type WebhookCredentialsSummary,
  type WebhookExpiringItemSummary,
} from "../ports/index.js";
import { redact, redactString } from "../security/redact.js";

export const MAX_DAILY_REMINDER_RETRIES = 3;
const REMINDER_RETRY_BACKOFF_MS = [15 * 60 * 1000, 60 * 60 * 1000] as const;

export function assertValidIanaTimezone(timezone: string): void {
  if (!isValidIanaTimezone(timezone)) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: `无效的时区标识: ${timezone}（示例：Asia/Shanghai）`,
      statusCode: 400,
      retryable: false,
    });
  }
}

export function formatReminderMessage(params: {
  withinDays: number;
  items: WebhookExpiringItemSummary[];
  isTest: boolean;
}): { title: string; body: string } {
  if (params.isTest && params.items.length === 0) {
    return {
      title: "AgentMeal 临期提醒通道测试成功",
      body: `当前冰箱暂无 ${params.withinDays} 天内临期食材。当有临期食材时，系统将在您设定的提醒时间每日推送一次极简摘要。`,
    };
  }

  const prefix = params.isTest ? "[测试] " : "";
  const title = `${prefix}AgentMeal 临期提醒：${params.items.length} 项食材待优先消耗`;
  const lines = params.items.map((item) => {
    const statusText = item.isExpired
      ? `已过期 ${Math.abs(item.daysRemaining)} 天`
      : item.daysRemaining === 0
        ? "今天到期"
        : `剩 ${item.daysRemaining} 天`;
    return `• ${item.name}（${item.quantity}${item.unit}，${statusText}）`;
  });
  lines.push("打开 AgentMeal 聊两句，优先把这些食材做成今天的晚餐吧。");
  return {
    title,
    body: lines.join("\n"),
  };
}

/**
 * Computes Feishu custom bot webhook signature per Feishu Open Platform docs:
 * `Base64(HMAC-SHA256(key = "${timestamp}\n${secret}", data = ""))`.
 */
export function computeFeishuWebhookSignature(
  timestampSec: string,
  signingSecret: string,
): string {
  const stringToSign = `${timestampSec}\n${signingSecret}`;
  return crypto
    .createHmac("sha256", Buffer.from(stringToSign, "utf8"))
    .update("")
    .digest("base64");
}

export function buildChannelWebhookPayload(params: {
  channel: ReminderChannel;
  title: string;
  body: string;
  items: WebhookExpiringItemSummary[];
  isTest: boolean;
  signingSecret?: string | null;
  timestampSec?: number | string;
}): {
  contentType: string;
  bodyText: string;
  extraHeaders?: Record<string, string>;
} {
  switch (params.channel) {
    case "feishu": {
      const trimmedSigningSecret = params.signingSecret?.trim() ?? "";
      const signatureFields =
        trimmedSigningSecret.length > 0
          ? (() => {
              const timestamp =
                params.timestampSec !== undefined
                  ? String(params.timestampSec)
                  : String(Math.floor(Date.now() / 1000));
              return {
                timestamp,
                sign: computeFeishuWebhookSignature(
                  timestamp,
                  trimmedSigningSecret,
                ),
              };
            })()
          : {};
      return {
        contentType: "application/json",
        bodyText: JSON.stringify({
          ...signatureFields,
          msg_type: "text",
          content: {
            text: `${params.title}\n${params.body}`,
          },
        }),
      };
    }
    case "wecom":
      return {
        contentType: "application/json",
        bodyText: JSON.stringify({
          msgtype: "text",
          text: {
            content: `${params.title}\n${params.body}`,
          },
        }),
      };
    case "bark":
      return {
        contentType: "application/json",
        bodyText: JSON.stringify({
          title: params.title,
          body: params.body,
          group: "AgentMeal",
        }),
      };
    case "ntfy":
      return {
        contentType: "text/plain; charset=utf-8",
        bodyText: params.body,
        extraHeaders: {
          "X-Title": params.title,
          "X-Tags": "fork_and_knife",
        },
      };
    case "generic_json":
    default:
      return {
        contentType: "application/json",
        bodyText: JSON.stringify({
          event: "agentmeal.expiring_reminder",
          isTest: params.isTest,
          title: params.title,
          message: params.body,
          items: params.items,
        }),
      };
  }
}

export interface ScheduledReminderResult {
  action:
    | "disabled"
    | "no_webhook"
    | "before_hour"
    | "already_sent_today"
    | "backoff"
    | "skipped_empty"
    | "sent"
    | "failed";
  expiringCount: number;
  errorMessage?: string;
}

export class ReminderService {
  constructor(
    private readonly repo: ReminderSettingsRepository,
    private readonly webhookGateway: ReminderWebhookGateway,
    private readonly inventoryService: InventoryService,
    private readonly audit: AuditRepository,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly tx?: TransactionManager,
  ) {}

  private defaultSettings(): ReminderSettings {
    return {
      enabled: false,
      channel: "generic_json",
      withinDays: 3,
      remindHour: 18,
      timezone: DEFAULT_TIMEZONE,
      lastSentLocalDate: null,
      lastAttemptAt: null,
      lastStatus: "never",
      lastError: null,
      nextRetryAt: null,
      dailyFailCount: 0,
      updatedAt: this.clock.now().toISOString(),
    };
  }

  private async getWithPersistedFlag(): Promise<{
    settings: ReminderSettings;
    persisted: boolean;
  }> {
    const existing = await this.repo.get();
    if (existing) {
      return {
        persisted: true,
        settings: {
          ...existing,
          nextRetryAt: existing.nextRetryAt ?? null,
          dailyFailCount: existing.dailyFailCount ?? 0,
        },
      };
    }
    return {
      persisted: false,
      settings: this.defaultSettings(),
    };
  }

  private async toView(
    settings: ReminderSettings,
    persisted: boolean,
    summary?: WebhookCredentialsSummary,
  ): Promise<ReminderSettingsView> {
    const resolvedSummary = summary ?? (await this.webhookGateway.getSummary());
    return {
      enabled: settings.enabled,
      channel: settings.channel,
      withinDays: settings.withinDays,
      remindHour: settings.remindHour,
      timezone: settings.timezone,
      webhookUrlConfigured: resolvedSummary.webhookUrlConfigured,
      webhookUrlMasked: resolvedSummary.webhookUrlMasked,
      authSecretConfigured: resolvedSummary.authSecretConfigured,
      signingSecretConfigured: resolvedSummary.signingSecretConfigured,
      lastSentLocalDate: settings.lastSentLocalDate,
      lastAttemptAt: settings.lastAttemptAt,
      lastStatus: settings.lastStatus,
      lastError: settings.lastError,
      updatedAt: persisted ? settings.updatedAt : null,
    };
  }

  async getSettingsView(): Promise<ReminderSettingsView> {
    const { settings, persisted } = await this.getWithPersistedFlag();
    return this.toView(settings, persisted);
  }

  async updateSettings(
    rawInput: UpdateReminderSettingsInput,
  ): Promise<ReminderSettingsView> {
    const input = UpdateReminderSettingsInputSchema.parse(rawInput);
    const { settings: existing } = await this.getWithPersistedFlag();
    const existingSummary = await this.webhookGateway.getSummary();
    const nowIso = this.clock.now().toISOString();

    const nextTimezone = input.timezone ?? existing.timezone;
    assertValidIanaTimezone(nextTimezone);

    let nextWebhookUrlPatch: string | null | undefined;
    let willHaveWebhookUrl = existingSummary.webhookUrlConfigured;
    if (input.clearWebhookUrl) {
      nextWebhookUrlPatch = null;
      willHaveWebhookUrl = false;
    } else if (input.webhookUrl !== undefined) {
      await this.webhookGateway.validateUrl(input.webhookUrl);
      nextWebhookUrlPatch = input.webhookUrl.trim();
      willHaveWebhookUrl = nextWebhookUrlPatch.length > 0;
    }

    let nextAuthSecretPatch: string | null | undefined;
    if (input.clearAuthSecret) {
      nextAuthSecretPatch = null;
    } else if (input.authSecret !== undefined) {
      nextAuthSecretPatch = input.authSecret.trim();
    }

    let nextSigningSecretPatch: string | null | undefined;
    if (input.clearSigningSecret) {
      nextSigningSecretPatch = null;
    } else if (input.signingSecret !== undefined) {
      nextSigningSecretPatch = input.signingSecret.trim();
    }

    const nextEnabled = input.enabled ?? existing.enabled;
    if (nextEnabled && !willHaveWebhookUrl) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: "启用临期推送前，请先配置有效的 HTTPS Webhook 地址。",
        statusCode: 400,
        retryable: false,
      });
    }

    const shouldWriteSecrets =
      nextWebhookUrlPatch !== undefined ||
      nextAuthSecretPatch !== undefined ||
      nextSigningSecretPatch !== undefined;

    const { saved, summary } = await runInOptionalTx(this.tx, async () => {
      const { settings: latest } = await this.getWithPersistedFlag();
      const row = await this.repo.save({
        ...latest,
        enabled: nextEnabled,
        channel: input.channel ?? latest.channel,
        withinDays: input.withinDays ?? latest.withinDays,
        remindHour: input.remindHour ?? latest.remindHour,
        timezone: nextTimezone,
        // Clear retry backoff whenever user explicitly updates reminder settings
        nextRetryAt: null,
        dailyFailCount: 0,
        updatedAt: nowIso,
      });

      const nextSummary = shouldWriteSecrets
        ? await this.webhookGateway.updateCredentials({
            ...(nextWebhookUrlPatch !== undefined
              ? { webhookUrl: nextWebhookUrlPatch }
              : {}),
            ...(nextAuthSecretPatch !== undefined
              ? { authSecret: nextAuthSecretPatch }
              : {}),
            ...(nextSigningSecretPatch !== undefined
              ? { signingSecret: nextSigningSecretPatch }
              : {}),
            updatedAt: nowIso,
          })
        : existingSummary;

      await this.audit.append({
        id: this.ids.nextId("aud"),
        eventType: "reminder.settings_updated",
        actor: "user",
        entityType: "ReminderSettings",
        entityId: null,
        payload: redact({
          enabled: row.enabled,
          channel: row.channel,
          withinDays: row.withinDays,
          remindHour: row.remindHour,
          timezone: row.timezone,
          webhookUrlConfigured: nextSummary.webhookUrlConfigured,
          webhookUrlMasked: nextSummary.webhookUrlMasked,
          authSecretConfigured: nextSummary.authSecretConfigured,
          signingSecretConfigured: nextSummary.signingSecretConfigured,
        }),
        createdAt: nowIso,
      });

      return { saved: row, summary: nextSummary };
    });

    return this.toView(saved, true, summary);
  }

  async sendTestReminder(): Promise<TestReminderOutput> {
    const { settings } = await this.getWithPersistedFlag();
    const summary = await this.webhookGateway.getSummary();

    if (!summary.webhookUrlConfigured) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: "尚未配置 Webhook 地址，请先保存后再发送测试提醒。",
        statusCode: 400,
        retryable: false,
      });
    }

    const expiringRaw = await this.inventoryService.listExpiring({
      withinDays: settings.withinDays,
      includeExpired: true,
      limit: 10,
    });
    const expiring = expiringRaw.map((item) => ({
      name: item.name,
      quantity: item.quantity,
      unit: item.unit,
      daysRemaining: item.daysRemaining,
      isExpired: item.isExpired,
    }));

    const { title, body } = formatReminderMessage({
      withinDays: settings.withinDays,
      items: expiring,
      isTest: true,
    });

    const nowIso = this.clock.now().toISOString();
    const dispatch = await this.webhookGateway.dispatch({
      channel: settings.channel,
      title,
      body,
      items: expiring,
      isTest: true,
    });

    const safeError = dispatch.ok
      ? null
      : redactString(
          dispatch.errorMessage ??
            `Webhook 返回异常状态码${dispatch.statusCode ? ` (${dispatch.statusCode})` : ""}`,
        ).slice(0, 450);

    const updated = await runInOptionalTx(this.tx, async () => {
      const row = await this.repo.recordDeliveryOutcome({
        lastAttemptAt: nowIso,
        lastStatus: dispatch.ok ? "sent" : "failed",
        lastError: safeError,
        nextRetryAt: null,
        dailyFailCount: 0,
        updatedAt: nowIso,
      });

      await this.audit.append({
        id: this.ids.nextId("aud"),
        eventType: dispatch.ok ? "reminder.test_sent" : "reminder.test_failed",
        actor: "user",
        entityType: "ReminderSettings",
        entityId: null,
        payload: redact({
          channel: row.channel,
          expiringCount: expiring.length,
          statusCode: dispatch.statusCode ?? null,
          error: safeError,
        }),
        createdAt: nowIso,
      });
      return row;
    });

    if (!dispatch.ok) {
      throw new AppError({
        code: "WEBHOOK_DELIVERY_FAILED",
        message: `测试提醒发送失败：${safeError ?? "目标接口不可达"}`,
        statusCode: 502,
        retryable: true,
      });
    }

    return {
      delivered: true,
      channel: updated.channel,
      expiringCount: expiring.length,
      message:
        expiring.length > 0
          ? `测试提醒已发送，包含 ${expiring.length} 项临期食材摘要。`
          : "测试提醒已发送（当前暂无临期食材，已发送通道连通测试消息）。",
      settings: await this.toView(updated, true, summary),
    };
  }

  async runScheduledCheck(signal?: AbortSignal): Promise<ScheduledReminderResult> {
    const existing = await this.repo.get();
    if (!existing || !existing.enabled) {
      return { action: "disabled", expiringCount: 0 };
    }

    const summary = await this.webhookGateway.getSummary();
    if (!summary.webhookUrlConfigured) {
      return { action: "no_webhook", expiringCount: 0 };
    }

    const now = this.clock.now();
    const nowIso = now.toISOString();
    const { localDate, hour } = getLocalDateAndHour(now, existing.timezone);

    if (hour < existing.remindHour) {
      return { action: "before_hour", expiringCount: 0 };
    }

    if (existing.lastSentLocalDate === localDate) {
      return { action: "already_sent_today", expiringCount: 0 };
    }

    const lastAttemptLocalDate = existing.lastAttemptAt
      ? getLocalDateAndHour(new Date(existing.lastAttemptAt), existing.timezone)
          .localDate
      : null;
    const sameDayAsLastAttempt = lastAttemptLocalDate === localDate;
    const currentDailyFails = sameDayAsLastAttempt
      ? (existing.dailyFailCount ?? 0)
      : 0;

    if (currentDailyFails >= MAX_DAILY_REMINDER_RETRIES) {
      return { action: "backoff", expiringCount: 0 };
    }
    if (
      sameDayAsLastAttempt &&
      existing.nextRetryAt &&
      now.getTime() < Date.parse(existing.nextRetryAt)
    ) {
      return { action: "backoff", expiringCount: 0 };
    }

    const computeFailureBackoff = (
      nextFailCount: number,
    ): { nextRetryAt: string | null; dailyFailCount: number } => {
      const delayMs = REMINDER_RETRY_BACKOFF_MS[nextFailCount - 1];
      if (nextFailCount >= MAX_DAILY_REMINDER_RETRIES || delayMs === undefined) {
        return { nextRetryAt: null, dailyFailCount: nextFailCount };
      }
      return {
        nextRetryAt: new Date(now.getTime() + delayMs).toISOString(),
        dailyFailCount: nextFailCount,
      };
    };

    const expiringRaw = await this.inventoryService.listExpiring({
      withinDays: existing.withinDays,
      includeExpired: true,
      limit: 10,
    });
    const expiring = expiringRaw.map((item) => ({
      name: item.name,
      quantity: item.quantity,
      unit: item.unit,
      daysRemaining: item.daysRemaining,
      isExpired: item.isExpired,
    }));

    if (expiring.length === 0) {
      if (existing.lastStatus !== "skipped_empty") {
        await this.repo.recordDeliveryOutcome({
          lastAttemptAt: nowIso,
          lastStatus: "skipped_empty",
          lastError: null,
          nextRetryAt: null,
          dailyFailCount: 0,
          updatedAt: nowIso,
        });
      }
      return { action: "skipped_empty", expiringCount: 0 };
    }

    const { title, body } = formatReminderMessage({
      withinDays: existing.withinDays,
      items: expiring,
      isTest: false,
    });

    let dispatch;
    try {
      dispatch = await this.webhookGateway.dispatch({
        channel: existing.channel,
        title,
        body,
        items: expiring,
        isTest: false,
        signal,
      });
    } catch (err) {
      const safeError = redactString(
        err instanceof Error ? err.message : String(err),
      ).slice(0, 450);
      const isSsrfBlocked = err instanceof AppError && err.code === "SSRF_BLOCKED";
      const backoff = computeFailureBackoff(currentDailyFails + 1);
      await runInOptionalTx(this.tx, async () => {
        await this.repo.recordDeliveryOutcome({
          lastAttemptAt: nowIso,
          lastStatus: "failed",
          lastError: safeError,
          nextRetryAt: backoff.nextRetryAt,
          dailyFailCount: backoff.dailyFailCount,
          updatedAt: nowIso,
        });
        await this.audit.append({
          id: this.ids.nextId("aud"),
          eventType: isSsrfBlocked ? "webhook.ssrf_blocked" : "reminder.failed",
          actor: "system",
          entityType: "ReminderSettings",
          entityId: null,
          payload: redact({
            localDate,
            channel: existing.channel,
            expiringCount: expiring.length,
            error: safeError,
            dailyFailCount: backoff.dailyFailCount,
            nextRetryAt: backoff.nextRetryAt,
          }),
          createdAt: nowIso,
        });
      });
      return {
        action: "failed",
        expiringCount: expiring.length,
        errorMessage: safeError,
      };
    }

    if (dispatch.ok) {
      await runInOptionalTx(this.tx, async () => {
        await this.repo.recordDeliveryOutcome({
          lastSentLocalDate: localDate,
          lastAttemptAt: nowIso,
          lastStatus: "sent",
          lastError: null,
          nextRetryAt: null,
          dailyFailCount: 0,
          updatedAt: nowIso,
        });
        await this.audit.append({
          id: this.ids.nextId("aud"),
          eventType: "reminder.sent",
          actor: "system",
          entityType: "ReminderSettings",
          entityId: null,
          payload: redact({
            localDate,
            channel: existing.channel,
            expiringCount: expiring.length,
          }),
          createdAt: nowIso,
        });
      });
      return { action: "sent", expiringCount: expiring.length };
    }

    const safeError = redactString(
      dispatch.errorMessage ??
        `Webhook 返回异常状态码${dispatch.statusCode ? ` (${dispatch.statusCode})` : ""}`,
    ).slice(0, 450);
    const backoff = computeFailureBackoff(currentDailyFails + 1);
    await runInOptionalTx(this.tx, async () => {
      await this.repo.recordDeliveryOutcome({
        lastAttemptAt: nowIso,
        lastStatus: "failed",
        lastError: safeError,
        nextRetryAt: backoff.nextRetryAt,
        dailyFailCount: backoff.dailyFailCount,
        updatedAt: nowIso,
      });
      await this.audit.append({
        id: this.ids.nextId("aud"),
        eventType: "reminder.failed",
        actor: "system",
        entityType: "ReminderSettings",
        entityId: null,
        payload: redact({
          localDate,
          channel: existing.channel,
          expiringCount: expiring.length,
          statusCode: dispatch.statusCode ?? null,
          error: safeError,
          dailyFailCount: backoff.dailyFailCount,
          nextRetryAt: backoff.nextRetryAt,
        }),
        createdAt: nowIso,
      });
    });
    return {
      action: "failed",
      expiringCount: expiring.length,
      errorMessage: safeError,
    };
  }
}
