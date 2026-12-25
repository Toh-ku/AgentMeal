import type { PubSub, TransactionManager } from "@agent-meal/core";
import { PgAuditRepository } from "./audit-repo.js";
import { PgConversationRepository } from "./conversation-repo.js";
import { PgIntakeDraftRepository } from "./intake-draft-repo.js";
import { PgInventoryRepository } from "./inventory-repo.js";
import { PgMealLogRepository } from "./meal-log-repo.js";
import { PgPendingActionRepository } from "./pending-action-repo.js";
import { assertSafeUserId } from "./pools.js";
import { PgProfileRepository } from "./profile-repo.js";
import { PgReceiptJobRepository } from "./receipt-job-repo.js";
import { PgReminderSettingsRepository } from "./reminder-settings-repo.js";
import {
  PgUserWebhookSecretStore,
  type PgSecretCipher,
} from "./secret-stores.js";
import { PgShoppingListRepository } from "./shopping-list-repo.js";
import type { PgTransactionManager } from "./transaction-manager.js";

export interface PgTenantRepositories {
  userId: string;
  tx: TransactionManager;
  inventory: PgInventoryRepository;
  drafts: PgIntakeDraftRepository;
  receiptJobs: PgReceiptJobRepository;
  profile: PgProfileRepository;
  audit: PgAuditRepository;
  shoppingList: PgShoppingListRepository;
  reminderSettings: PgReminderSettingsRepository;
  mealLogs: PgMealLogRepository;
  conversations: PgConversationRepository;
  pendingActions: PgPendingActionRepository;
  webhookSecrets: PgUserWebhookSecretStore;
}

export interface CreatePgTenantRepositoriesOptions {
  pubSub?: PubSub;
  cipher?: PgSecretCipher;
}

export function createPgTenantRepositories(
  txManager: PgTransactionManager,
  userId: string,
  options?: CreatePgTenantRepositoriesOptions | PubSub,
): PgTenantRepositories {
  const safeUserId = assertSafeUserId(userId);
  const resolvedOptions: CreatePgTenantRepositoriesOptions =
    options && "publish" in options && "subscribe" in options
      ? { pubSub: options }
      : (options ?? {});

  return {
    userId: safeUserId,
    tx: txManager.forTenant(safeUserId),
    inventory: new PgInventoryRepository(txManager, safeUserId),
    drafts: new PgIntakeDraftRepository(txManager, safeUserId),
    receiptJobs: new PgReceiptJobRepository(txManager, safeUserId),
    profile: new PgProfileRepository(txManager, safeUserId),
    audit: new PgAuditRepository(txManager, safeUserId),
    shoppingList: new PgShoppingListRepository(txManager, safeUserId),
    reminderSettings: new PgReminderSettingsRepository(txManager, safeUserId),
    mealLogs: new PgMealLogRepository(txManager, safeUserId),
    conversations: new PgConversationRepository(txManager, safeUserId),
    pendingActions: new PgPendingActionRepository(txManager, safeUserId),
    webhookSecrets: new PgUserWebhookSecretStore(
      txManager,
      safeUserId,
      resolvedOptions.cipher,
      {
        pubSub: resolvedOptions.pubSub,
      },
    ),
  };
}
