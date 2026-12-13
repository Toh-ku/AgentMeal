import { assertSafeUserId, type SqliteDatabase } from "./database.js";
import {
  SqliteAuditRepository,
  SqliteIntakeDraftRepository,
  SqliteInventoryRepository,
  SqliteProfileRepository,
} from "./repositories.js";
import {
  SqliteConversationRepository,
  SqliteMealLogRepository,
  SqlitePendingActionRepository,
} from "./agent-repositories.js";
import {
  SqliteReminderSettingsRepository,
  SqliteShoppingListRepository,
} from "./shopping-reminder-repositories.js";

export interface TenantRepositories {
  readonly userId: string;
  readonly inventory: SqliteInventoryRepository;
  readonly drafts: SqliteIntakeDraftRepository;
  readonly profile: SqliteProfileRepository;
  readonly mealLogs: SqliteMealLogRepository;
  readonly conversations: SqliteConversationRepository;
  readonly pendingActions: SqlitePendingActionRepository;
  readonly shoppingList: SqliteShoppingListRepository;
  readonly reminderSettings: SqliteReminderSettingsRepository;
  readonly audit: SqliteAuditRepository;
}

/**
 * Creates a tenant-scoped repository suite bound to a single validated `userId`
 * on the unified SQLite database (ADR 0021).
 */
export function createTenantRepositories(
  sqlite: SqliteDatabase,
  userId: string,
): TenantRepositories {
  assertSafeUserId(userId);
  return {
    userId,
    inventory: new SqliteInventoryRepository(sqlite, userId),
    drafts: new SqliteIntakeDraftRepository(sqlite, userId),
    profile: new SqliteProfileRepository(sqlite, userId),
    mealLogs: new SqliteMealLogRepository(sqlite, userId),
    conversations: new SqliteConversationRepository(sqlite, userId),
    pendingActions: new SqlitePendingActionRepository(sqlite, userId),
    shoppingList: new SqliteShoppingListRepository(sqlite, userId),
    reminderSettings: new SqliteReminderSettingsRepository(sqlite, userId),
    audit: new SqliteAuditRepository(sqlite, userId),
  };
}
