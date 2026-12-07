import type { QuotaStatusView, UserAccount } from "@agent-meal/protocol";
import { AppError } from "../errors.js";
import type {
  Clock,
  ControlRepository,
  DailyQuotaUsage,
  TransactionManager,
} from "../ports/index.js";

export const DEFAULT_QUOTA_TIMEZONE = "Asia/Shanghai";

export interface QuotaReservation {
  userId: string;
  usageDate: string;
  kind: "chat" | "vision";
}

export interface QuotaServiceOptions {
  timeZone?: string;
  onTimezoneFallback?: (invalidRaw: string) => void;
}

export function resolveSafeTimezone(raw?: string): {
  timeZone: string;
  fallbackToUtc: boolean;
} {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return { timeZone: DEFAULT_QUOTA_TIMEZONE, fallbackToUtc: false };
  }
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: trimmed }).format(new Date(0));
    return { timeZone: trimmed, fallbackToUtc: false };
  } catch {
    return { timeZone: "UTC", fallbackToUtc: true };
  }
}

export function toDateKeyInTimezone(
  date: Date,
  timeZone: string = DEFAULT_QUOTA_TIMEZONE,
): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);

  const year = parts.find((p) => p.type === "year")?.value;
  const month = parts.find((p) => p.type === "month")?.value;
  const day = parts.find((p) => p.type === "day")?.value;
  if (year && month && day) {
    return `${year}-${month}-${day}`;
  }
  return date.toISOString().slice(0, 10);
}

export function toUtcDateKey(date: Date): string {
  return date.toISOString().slice(0, 10);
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
    hasPersonalKey: boolean;
    hasSharedKey: boolean;
  }): QuotaStatusView {
    const usageDate = this.getUsageDate();
    const usage = this.control.getDailyQuotaUsage(params.user.id, usageDate);
    const source = params.hasPersonalKey
      ? "personal_key"
      : params.hasSharedKey
        ? "shared_quota"
        : "unconfigured";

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
          message: `今日共享${label}配额已用完（${used}/${limit}），可等待明日重置或在设置页填入个人 API Key 继续使用；本地库存、画像与餐史功能不受影响。`,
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

  consumeSharedQuota(
    user: UserAccount,
    kind: "chat" | "vision",
  ): QuotaReservation {
    return this.reserveSharedQuota(user, kind);
  }
}
