import type { QuotaStatusView, UserAccount } from "@agent-meal/protocol";
import {
  DEFAULT_TIMEZONE,
  resolveSafeTimezone,
  toDateKeyInTimezone,
} from "../date-utils.js";
import { AppError } from "../errors.js";
import type {
  Clock,
  ControlRepository,
  DailyQuotaUsage,
  TransactionManager,
} from "../ports/index.js";

export const DEFAULT_QUOTA_TIMEZONE = DEFAULT_TIMEZONE;

export interface QuotaReservation {
  userId: string;
  usageDate: string;
  kind: "chat" | "vision";
}

export interface QuotaServiceOptions {
  timeZone?: string;
  onTimezoneFallback?: (invalidRaw: string) => void;
}

export class QuotaService {
  readonly timeZone: string;

  constructor(
    private readonly control: ControlRepository,
    private readonly tx: TransactionManager,
    private readonly clock: Clock,
    options?: QuotaServiceOptions,
  ) {
    const resolved = resolveSafeTimezone(options?.timeZone);
    this.timeZone = resolved.timeZone;
    if (resolved.fallbackToUtc && options?.timeZone) {
      options.onTimezoneFallback?.(options.timeZone);
    }
  }

  getUsageDate(date: Date = this.clock.now()): string {
    return toDateKeyInTimezone(date, this.timeZone);
  }

  getQuotaStatus(params: {
    user: UserAccount;
    hasSharedKey: boolean;
  }): QuotaStatusView {
    const usageDate = this.getUsageDate();
    const usage = this.control.getDailyQuotaUsage(params.user.id, usageDate);
    const source = params.hasSharedKey ? "shared_quota" : "unconfigured";

    return {
      source,
      dailyChatLimit: params.user.dailyChatQuota,
      dailyChatUsed: usage.chatCount,
      dailyVisionLimit: params.user.dailyVisionQuota,
      dailyVisionUsed: usage.visionCount,
      resetDate: usageDate,
      timezone: this.timeZone,
    };
  }

  reserveSharedQuota(
    user: UserAccount,
    kind: "chat" | "vision",
  ): QuotaReservation {
    const usageDate = this.getUsageDate();
    this.tx.runInTransaction(() => {
      const current = this.control.getDailyQuotaUsage(user.id, usageDate);
      const limit =
        kind === "chat" ? user.dailyChatQuota : user.dailyVisionQuota;
      const used = kind === "chat" ? current.chatCount : current.visionCount;

      if (used >= limit) {
        const label = kind === "chat" ? "对话" : "小票识别";
        throw new AppError({
          code: "QUOTA_EXCEEDED",
          message: `今日共享${label}配额已用完（${used}/${limit}），可等待明日重置或联系管理员调高每日额度；本地库存、画像与餐史功能不受影响。`,
          statusCode: 429,
          retryable: false,
          details: {
            kind,
            used,
            limit,
            resetDate: usageDate,
            timezone: this.timeZone,
          },
        });
      }

      this.control.incrementDailyQuotaUsage(user.id, usageDate, kind);
    });

    return { userId: user.id, usageDate, kind };
  }

  refundSharedQuota(reservation: QuotaReservation): DailyQuotaUsage {
    return this.tx.runInTransaction(() =>
      this.control.decrementDailyQuotaUsage(
        reservation.userId,
        reservation.usageDate,
        reservation.kind,
      ),
    );
  }
}
