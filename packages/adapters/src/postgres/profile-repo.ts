import type { PantryStaple, UserProfile } from "@agent-meal/protocol";
import type { ProfileRepository } from "@agent-meal/core";
import {
  parseJsonColumn,
  toIsoString,
  toNullableInt,
  toNullableIsoString,
} from "./mappers.js";
import { assertSafeUserId } from "./pools.js";
import type { PgTransactionManager } from "./transaction-manager.js";

interface UserProfileRow {
  user_id: string;
  allergens_json: unknown;
  dislikes_json: unknown;
  tastes_json: unknown;
  default_servings: number;
  appliances_json: unknown;
  pantry_staples_json: unknown;
  default_max_prep_minutes: number | null;
  onboarding_completed_at: Date | string | null;
  updated_at: Date | string;
}

function mapUserProfileRow(row: UserProfileRow): UserProfile {
  return {
    id: "default",
    allergens: parseJsonColumn<string[]>(row.allergens_json, []),
    dislikes: parseJsonColumn<string[]>(row.dislikes_json, []),
    tastes: parseJsonColumn<string[]>(row.tastes_json, []),
    defaultServings: row.default_servings,
    appliances: parseJsonColumn<string[]>(row.appliances_json, []),
    pantryStaples: parseJsonColumn<PantryStaple[]>(row.pantry_staples_json, []),
    defaultMaxPrepMinutes: toNullableInt(row.default_max_prep_minutes),
    onboardingCompletedAt: toNullableIsoString(row.onboarding_completed_at),
    updatedAt: toIsoString(row.updated_at),
  };
}

export class PgProfileRepository implements ProfileRepository {
  private readonly userId: string;

  constructor(
    private readonly txManager: PgTransactionManager,
    userId: string,
  ) {
    this.userId = assertSafeUserId(userId);
  }

  async get(): Promise<UserProfile | null> {
    return this.txManager.withTenantRead(this.userId, async (client) => {
      const res = await client.query<UserProfileRow>(
        `SELECT user_id, allergens_json, dislikes_json, tastes_json,
                default_servings, appliances_json, pantry_staples_json,
                default_max_prep_minutes, onboarding_completed_at, updated_at
         FROM user_profiles
         WHERE user_id = $1`,
        [this.userId],
      );
      return res.rows[0] ? mapUserProfileRow(res.rows[0]) : null;
    });
  }

  async save(profile: UserProfile): Promise<UserProfile> {
    return this.txManager.withTenantWrite(this.userId, async (client) => {
      const res = await client.query<UserProfileRow>(
        `INSERT INTO user_profiles (
           user_id, allergens_json, dislikes_json, tastes_json,
           default_servings, appliances_json, pantry_staples_json,
           default_max_prep_minutes, onboarding_completed_at, updated_at
         )
         VALUES ($1, $2::jsonb, $3::jsonb, $4::jsonb, $5, $6::jsonb, $7::jsonb, $8, $9, $10)
         ON CONFLICT (user_id) DO UPDATE SET
           allergens_json = EXCLUDED.allergens_json,
           dislikes_json = EXCLUDED.dislikes_json,
           tastes_json = EXCLUDED.tastes_json,
           default_servings = EXCLUDED.default_servings,
           appliances_json = EXCLUDED.appliances_json,
           pantry_staples_json = EXCLUDED.pantry_staples_json,
           default_max_prep_minutes = EXCLUDED.default_max_prep_minutes,
           onboarding_completed_at = EXCLUDED.onboarding_completed_at,
           updated_at = EXCLUDED.updated_at
         RETURNING user_id, allergens_json, dislikes_json, tastes_json,
                   default_servings, appliances_json, pantry_staples_json,
                   default_max_prep_minutes, onboarding_completed_at, updated_at`,
        [
          this.userId,
          JSON.stringify(profile.allergens),
          JSON.stringify(profile.dislikes),
          JSON.stringify(profile.tastes),
          profile.defaultServings,
          JSON.stringify(profile.appliances),
          JSON.stringify(profile.pantryStaples),
          profile.defaultMaxPrepMinutes,
          profile.onboardingCompletedAt,
          profile.updatedAt,
        ],
      );
      return mapUserProfileRow(res.rows[0]!);
    });
  }
}
