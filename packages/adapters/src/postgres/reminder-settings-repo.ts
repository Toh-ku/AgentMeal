import type { ReminderSettings } from "@agent-meal/protocol";
import type {
  ReminderDeliveryOutcomePatch,
  ReminderSettingsRepository,
} from "@agent-meal/core";
import { toInt, toIsoString, toNullableIsoString } from "./mappers.js";
import { assertSafeUserId } from "./pools.js";
import type { PgTransactionManager } from "./transaction-manager.js";

interface ReminderSettingsRow {
  user_id: string;
  enabled: boolean;
  channel: ReminderSettings["channel"];
  within_days: number;
  remind_hour: number;
  timezone: string;
  last_sent_local_date: string | null;
  last_attempt_at: Date | string | null;
  last_status: ReminderSettings["lastStatus"];
  last_error: string | null;
  next_retry_at: Date | string | null;
  daily_fail_count: number;
  updated_at: Date | string;
}

function mapReminderSettingsRow(row: ReminderSettingsRow): ReminderSettings {
  return {
    enabled: row.enabled,
    channel: row.channel,
    withinDays: row.within_days,
    remindHour: row.remind_hour,
    timezone: row.timezone,
    lastSentLocalDate: row.last_sent_local_date,
    lastAttemptAt: toNullableIsoString(row.last_attempt_at),
    lastStatus: row.last_status,
    lastError: row.last_error,
    nextRetryAt: toNullableIsoString(row.next_retry_at),
    dailyFailCount: toInt(row.daily_fail_count),
    updatedAt: toIsoString(row.updated_at),
  };
}

export class PgReminderSettingsRepository
  implements ReminderSettingsRepository
{
  private readonly userId: string;

  constructor(
    private readonly txManager: PgTransactionManager,
    userId: string,
  ) {
    this.userId = assertSafeUserId(userId);
  }

  async get(): Promise<ReminderSettings | null> {
    return this.txManager.withTenantRead(this.userId, async (client) => {
      const res = await client.query<ReminderSettingsRow>(
        `SELECT user_id, enabled, channel, within_days, remind_hour, timezone,
                last_sent_local_date, last_attempt_at, last_status, last_error,
                next_retry_at, daily_fail_count, updated_at
         FROM reminder_settings
         WHERE user_id = $1`,
        [this.userId],
      );
      return res.rows[0] ? mapReminderSettingsRow(res.rows[0]) : null;
    });
  }

  async save(settings: ReminderSettings): Promise<ReminderSettings> {
    return this.txManager.withTenantWrite(this.userId, async (client) => {
      const res = await client.query<ReminderSettingsRow>(
        `INSERT INTO reminder_settings (
           user_id, enabled, channel, within_days, remind_hour, timezone,
           last_sent_local_date, last_attempt_at, last_status, last_error,
           next_retry_at, daily_fail_count, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         ON CONFLICT (user_id) DO UPDATE SET
           enabled = EXCLUDED.enabled,
           channel = EXCLUDED.channel,
           within_days = EXCLUDED.within_days,
           remind_hour = EXCLUDED.remind_hour,
           timezone = EXCLUDED.timezone,
           last_sent_local_date = EXCLUDED.last_sent_local_date,
           last_attempt_at = EXCLUDED.last_attempt_at,
           last_status = EXCLUDED.last_status,
           last_error = EXCLUDED.last_error,
           next_retry_at = EXCLUDED.next_retry_at,
           daily_fail_count = EXCLUDED.daily_fail_count,
           updated_at = EXCLUDED.updated_at
         RETURNING user_id, enabled, channel, within_days, remind_hour, timezone,
                   last_sent_local_date, last_attempt_at, last_status, last_error,
                   next_retry_at, daily_fail_count, updated_at`,
        [
          this.userId,
          settings.enabled,
          settings.channel,
          settings.withinDays,
          settings.remindHour,
          settings.timezone,
          settings.lastSentLocalDate,
          settings.lastAttemptAt,
          settings.lastStatus,
          settings.lastError,
          settings.nextRetryAt ?? null,
          settings.dailyFailCount ?? 0,
          settings.updatedAt,
        ],
      );
      return mapReminderSettingsRow(res.rows[0]!);
    });
  }

  async recordDeliveryOutcome(
    patch: ReminderDeliveryOutcomePatch,
  ): Promise<ReminderSettings> {
    return this.txManager.withTenantWrite(this.userId, async (client) => {
      const res = await client.query<ReminderSettingsRow>(
        `UPDATE reminder_settings
         SET last_sent_local_date = COALESCE($2, last_sent_local_date),
             last_attempt_at = $3,
             last_status = $4,
             last_error = $5,
             next_retry_at = $6,
             daily_fail_count = $7,
             updated_at = $8
         WHERE user_id = $1
         RETURNING user_id, enabled, channel, within_days, remind_hour, timezone,
                   last_sent_local_date, last_attempt_at, last_status, last_error,
                   next_retry_at, daily_fail_count, updated_at`,
        [
          this.userId,
          patch.lastSentLocalDate ?? null,
          patch.lastAttemptAt,
          patch.lastStatus,
          patch.lastError,
          patch.nextRetryAt,
          patch.dailyFailCount,
          patch.updatedAt,
        ],
      );
      if (res.rows[0]) {
        return mapReminderSettingsRow(res.rows[0]);
      }

      const inserted = await client.query<ReminderSettingsRow>(
        `INSERT INTO reminder_settings (
           user_id, enabled, channel, within_days, remind_hour, timezone,
           last_sent_local_date, last_attempt_at, last_status, last_error,
           next_retry_at, daily_fail_count, updated_at
         )
         VALUES ($1, FALSE, 'generic_json', 3, 18, 'Asia/Shanghai', $2, $3, $4, $5, $6, $7, $8)
         RETURNING user_id, enabled, channel, within_days, remind_hour, timezone,
                   last_sent_local_date, last_attempt_at, last_status, last_error,
                   next_retry_at, daily_fail_count, updated_at`,
        [
          this.userId,
          patch.lastSentLocalDate ?? null,
          patch.lastAttemptAt,
          patch.lastStatus,
          patch.lastError,
          patch.nextRetryAt,
          patch.dailyFailCount,
          patch.updatedAt,
        ],
      );
      return mapReminderSettingsRow(inserted.rows[0]!);
    });
  }
}
