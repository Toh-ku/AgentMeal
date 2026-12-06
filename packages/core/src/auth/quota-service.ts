import type { QuotaStatusView, UserAccount } from "@agent-meal/protocol";
import { AppError } from "../errors.js";
import type {
  Clock,
  ControlRepository,
  TransactionManager,
} from "../ports/index.js";

export function toUtcDateKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export class QuotaService {
  constructor(
    private readonly control: ControlRepository,
    private readonly tx: TransactionManager,
    private readonly clock: Clock,
  ) {}

  getQuotaStatus(params: {
    user: UserAccount;
    hasPersonalKey: boolean;
    hasSharedKey: boolean;
  }): QuotaStatusView {
    const usageDate = toUtcDateKey(this.clock.now());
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
    };
  }

  consumeSharedQuota(user: UserAccount, kind: "chat" | "vision"): void {
    const usageDate = toUtcDateKey(this.clock.now());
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
          details: { kind, used, limit, resetDate: usageDate },
        });
      }

      this.control.incrementDailyQuotaUsage(user.id, usageDate, kind);
    });
  }
}
