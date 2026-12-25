export interface SqlMigration {
  version: string;
  sql: string;
}

export const SQLITE_MIGRATIONS: SqlMigration[] = [
  {
    version: "0001_unified_schema",
    sql: `
-- ============================================================================
-- Control Plane Tables (5)
-- ============================================================================

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
  status TEXT NOT NULL CHECK (status IN ('active', 'disabled')),
  daily_chat_quota INTEGER NOT NULL CHECK (daily_chat_quota >= 0),
  daily_vision_quota INTEGER NOT NULL CHECK (daily_vision_quota >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_revoked ON sessions(expires_at, revoked_at);

CREATE TABLE IF NOT EXISTS invite_codes (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  created_by_user_id TEXT NOT NULL REFERENCES users(id),
  max_uses INTEGER NOT NULL CHECK (max_uses >= 1),
  used_count INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0),
  expires_at TEXT,
  revoked_at TEXT,
  note TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS quota_usage_daily (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  usage_date TEXT NOT NULL CHECK (length(usage_date) = 10),
  chat_count INTEGER NOT NULL DEFAULT 0 CHECK (chat_count >= 0),
  vision_count INTEGER NOT NULL DEFAULT 0 CHECK (vision_count >= 0),
  PRIMARY KEY (user_id, usage_date)
);
CREATE INDEX IF NOT EXISTS idx_quota_usage_date ON quota_usage_daily(usage_date);

CREATE TABLE IF NOT EXISTS admin_audit_events (
  id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  actor TEXT NOT NULL CHECK (actor IN ('user', 'agent', 'system')),
  entity_type TEXT,
  entity_id TEXT,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_admin_audit_created_at ON admin_audit_events(created_at DESC);

-- ============================================================================
-- Tenant Business Tables (15) — all scoped by user_id with composite FKs
-- ============================================================================

CREATE TABLE IF NOT EXISTS receipt_images (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sha256 TEXT NOT NULL,
  source_type TEXT NOT NULL CHECK (source_type IN ('receipt_photo', 'app_order_screenshot')),
  mime_type TEXT NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp')),
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  relative_path TEXT NOT NULL,
  created_at TEXT NOT NULL,
  purged_at TEXT,
  UNIQUE (user_id, id)
);
CREATE INDEX IF NOT EXISTS idx_receipt_images_user_sha256 ON receipt_images(user_id, sha256);
CREATE INDEX IF NOT EXISTS idx_receipt_images_user_purged_created ON receipt_images(user_id, purged_at, created_at);
CREATE INDEX IF NOT EXISTS idx_receipt_images_purged_created ON receipt_images(purged_at, created_at);

CREATE TABLE IF NOT EXISTS intake_drafts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  receipt_image_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending_review', 'confirmed', 'cancelled', 'failed')),
  duplicate_of_draft_id TEXT REFERENCES intake_drafts(id) ON DELETE SET NULL,
  purchased_at TEXT,
  error_summary TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  confirmed_at TEXT,
  UNIQUE (user_id, id),
  FOREIGN KEY (user_id, receipt_image_id) REFERENCES receipt_images(user_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_intake_drafts_user_receipt ON intake_drafts(user_id, receipt_image_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_intake_drafts_user_status ON intake_drafts(user_id, status);

CREATE TRIGGER IF NOT EXISTS trg_intake_drafts_dup_tenant_insert
BEFORE INSERT ON intake_drafts
WHEN NEW.duplicate_of_draft_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM intake_drafts d
    WHERE d.id = NEW.duplicate_of_draft_id AND d.user_id = NEW.user_id
  )
BEGIN
  SELECT RAISE(ABORT, 'FOREIGN KEY constraint failed: cross-tenant duplicate_of_draft_id');
END;

CREATE TRIGGER IF NOT EXISTS trg_intake_drafts_dup_tenant_update
BEFORE UPDATE OF duplicate_of_draft_id, user_id ON intake_drafts
WHEN NEW.duplicate_of_draft_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM intake_drafts d
    WHERE d.id = NEW.duplicate_of_draft_id AND d.user_id = NEW.user_id
  )
BEGIN
  SELECT RAISE(ABORT, 'FOREIGN KEY constraint failed: cross-tenant duplicate_of_draft_id');
END;

CREATE TABLE IF NOT EXISTS intake_draft_images (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  draft_id TEXT NOT NULL,
  receipt_image_id TEXT NOT NULL,
  sort_order INTEGER NOT NULL,
  PRIMARY KEY (user_id, draft_id, receipt_image_id),
  FOREIGN KEY (user_id, draft_id) REFERENCES intake_drafts(user_id, id) ON DELETE CASCADE,
  FOREIGN KEY (user_id, receipt_image_id) REFERENCES receipt_images(user_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_intake_draft_images_user_receipt ON intake_draft_images(user_id, receipt_image_id);

CREATE TABLE IF NOT EXISTS intake_draft_items (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  draft_id TEXT NOT NULL,
  sort_order INTEGER NOT NULL,
  raw_text TEXT NOT NULL,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  quantity REAL NOT NULL CHECK (quantity >= 0),
  unit TEXT NOT NULL,
  location TEXT NOT NULL CHECK (location IN ('fridge', 'freezer', 'pantry')),
  expires_at TEXT,
  confidence REAL NOT NULL,
  selected INTEGER NOT NULL CHECK (selected IN (0, 1)),
  is_food INTEGER NOT NULL CHECK (is_food IN (0, 1)),
  FOREIGN KEY (user_id, draft_id) REFERENCES intake_drafts(user_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_intake_draft_items_user_draft ON intake_draft_items(user_id, draft_id, sort_order);

CREATE TABLE IF NOT EXISTS inventory_items (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  quantity REAL NOT NULL CHECK (quantity >= 0),
  unit TEXT NOT NULL,
  location TEXT NOT NULL CHECK (location IN ('fridge', 'freezer', 'pantry')),
  purchased_at TEXT NOT NULL,
  expires_at TEXT,
  source_draft_id TEXT REFERENCES intake_drafts(id) ON DELETE SET NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'low', 'consumed', 'discarded')),
  notes TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_inventory_user_status_expires ON inventory_items(user_id, status, expires_at);
CREATE INDEX IF NOT EXISTS idx_inventory_user_source_draft ON inventory_items(user_id, source_draft_id);

CREATE TRIGGER IF NOT EXISTS trg_inventory_source_draft_tenant_insert
BEFORE INSERT ON inventory_items
WHEN NEW.source_draft_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM intake_drafts d
    WHERE d.id = NEW.source_draft_id AND d.user_id = NEW.user_id
  )
BEGIN
  SELECT RAISE(ABORT, 'FOREIGN KEY constraint failed: cross-tenant source_draft_id');
END;

CREATE TRIGGER IF NOT EXISTS trg_inventory_source_draft_tenant_update
BEFORE UPDATE OF source_draft_id, user_id ON inventory_items
WHEN NEW.source_draft_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM intake_drafts d
    WHERE d.id = NEW.source_draft_id AND d.user_id = NEW.user_id
  )
BEGIN
  SELECT RAISE(ABORT, 'FOREIGN KEY constraint failed: cross-tenant source_draft_id');
END;

CREATE TABLE IF NOT EXISTS user_profiles (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  allergens_json TEXT NOT NULL,
  dislikes_json TEXT NOT NULL,
  tastes_json TEXT NOT NULL,
  default_servings INTEGER NOT NULL CHECK (default_servings >= 1),
  appliances_json TEXT NOT NULL,
  pantry_staples_json TEXT NOT NULL,
  default_max_prep_minutes INTEGER,
  onboarding_completed_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS meal_logs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  meal_date TEXT NOT NULL CHECK (length(meal_date) = 10),
  meal_slot TEXT NOT NULL CHECK (meal_slot IN ('breakfast', 'lunch', 'dinner', 'snack', 'unspecified')),
  title TEXT NOT NULL,
  used_items_json TEXT NOT NULL,
  notes TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_meal_logs_user_date ON meal_logs(user_id, meal_date DESC, created_at DESC);

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (user_id, id)
);
CREATE INDEX IF NOT EXISTS idx_conversations_user_archived_updated ON conversations(user_id, archived_at, updated_at DESC);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'tool', 'system_note')),
  content TEXT NOT NULL,
  tool_name TEXT,
  tool_call_id TEXT,
  metadata_json TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (user_id, conversation_id) REFERENCES conversations(user_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_messages_user_conv_created ON messages(user_id, conversation_id, created_at ASC);

CREATE TABLE IF NOT EXISTS working_contexts (
  conversation_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  meal_slot TEXT NOT NULL CHECK (meal_slot IN ('breakfast', 'lunch', 'dinner', 'snack', 'unspecified')),
  servings INTEGER,
  max_prep_minutes INTEGER,
  cravings_json TEXT NOT NULL,
  exclusions_json TEXT NOT NULL,
  prioritize_ingredients_json TEXT NOT NULL,
  candidates_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (user_id, conversation_id) REFERENCES conversations(user_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_working_contexts_user_conv ON working_contexts(user_id, conversation_id);

CREATE TABLE IF NOT EXISTS context_summaries (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL,
  confirmed_decisions_json TEXT NOT NULL,
  rejected_options_json TEXT NOT NULL,
  mentioned_facts_json TEXT NOT NULL,
  open_questions_json TEXT NOT NULL,
  covered_until_message_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (user_id, conversation_id) REFERENCES conversations(user_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_context_summaries_user_conv ON context_summaries(user_id, conversation_id, created_at DESC);

CREATE TABLE IF NOT EXISTS pending_actions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL,
  action_type TEXT NOT NULL CHECK (action_type IN (
    'inventory_add',
    'inventory_adjust',
    'inventory_consume',
    'meal_log_record',
    'meal_adopt',
    'profile_update',
    'shopping_list_add'
  )),
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
  title TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  result_json TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  decided_at TEXT,
  FOREIGN KEY (user_id, conversation_id) REFERENCES conversations(user_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_pending_actions_user_conv_status ON pending_actions(user_id, conversation_id, status);
CREATE INDEX IF NOT EXISTS idx_pending_actions_user_status_expires ON pending_actions(user_id, status, expires_at);

CREATE TABLE IF NOT EXISTS shopping_list_items (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  category TEXT NOT NULL,
  quantity REAL CHECK (quantity IS NULL OR quantity > 0),
  unit TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'purchased', 'cancelled')),
  source TEXT NOT NULL CHECK (source IN ('manual', 'agent_proposal', 'low_stock')),
  notes TEXT,
  linked_draft_id TEXT REFERENCES intake_drafts(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  purchased_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_shopping_pending_unique
  ON shopping_list_items(user_id, normalized_name)
  WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_shopping_list_user_status_updated ON shopping_list_items(user_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_shopping_list_user_linked_draft ON shopping_list_items(user_id, linked_draft_id);

CREATE TRIGGER IF NOT EXISTS trg_shopping_linked_draft_tenant_insert
BEFORE INSERT ON shopping_list_items
WHEN NEW.linked_draft_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM intake_drafts d
    WHERE d.id = NEW.linked_draft_id AND d.user_id = NEW.user_id
  )
BEGIN
  SELECT RAISE(ABORT, 'FOREIGN KEY constraint failed: cross-tenant linked_draft_id');
END;

CREATE TRIGGER IF NOT EXISTS trg_shopping_linked_draft_tenant_update
BEFORE UPDATE OF linked_draft_id, user_id ON shopping_list_items
WHEN NEW.linked_draft_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM intake_drafts d
    WHERE d.id = NEW.linked_draft_id AND d.user_id = NEW.user_id
  )
BEGIN
  SELECT RAISE(ABORT, 'FOREIGN KEY constraint failed: cross-tenant linked_draft_id');
END;

CREATE TABLE IF NOT EXISTS reminder_settings (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  channel TEXT NOT NULL CHECK (channel IN ('generic_json', 'feishu', 'wecom', 'bark', 'ntfy')),
  within_days INTEGER NOT NULL CHECK (within_days BETWEEN 1 AND 14),
  remind_hour INTEGER NOT NULL CHECK (remind_hour BETWEEN 0 AND 23),
  timezone TEXT NOT NULL,
  last_sent_local_date TEXT CHECK (last_sent_local_date IS NULL OR length(last_sent_local_date) = 10),
  last_attempt_at TEXT,
  last_status TEXT NOT NULL CHECK (last_status IN ('never', 'sent', 'failed', 'skipped_empty')),
  last_error TEXT,
  next_retry_at TEXT,
  daily_fail_count INTEGER NOT NULL DEFAULT 0 CHECK (daily_fail_count >= 0),
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reminder_settings_due ON reminder_settings(enabled, remind_hour, next_retry_at);

CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  actor TEXT NOT NULL CHECK (actor IN ('user', 'agent', 'system')),
  entity_type TEXT,
  entity_id TEXT,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_events_user_created_at ON audit_events(user_id, created_at DESC);
`,
  },
  {
    version: "0002_encrypted_secret_tables",
    sql: `
-- ============================================================================
-- Encrypted Secret Envelope Tables (2) — ADR 0022 & ADR 0025
-- Plaintext API keys, webhook URLs, and webhook secrets MUST NEVER be stored.
-- ============================================================================

CREATE TABLE IF NOT EXISTS system_secrets (
  id TEXT PRIMARY KEY CHECK (id = 'default'),
  key_id TEXT NOT NULL,
  format TEXT NOT NULL CHECK (format = 'v1:aes-256-gcm'),
  iv TEXT NOT NULL,
  tag TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS user_secrets (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  key_id TEXT NOT NULL,
  format TEXT NOT NULL CHECK (format = 'v1:aes-256-gcm'),
  iv TEXT NOT NULL,
  tag TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`,
  },
  {
    version: "0003_reminder_sweep_index",
    sql: `
-- Align reminder sweep index with (enabled, next_retry_at) query predicate
DROP INDEX IF EXISTS idx_reminder_settings_due;
CREATE INDEX IF NOT EXISTS idx_reminder_settings_due
  ON reminder_settings(enabled, next_retry_at);
`,
  },
  {
    version: "0004_receipt_pipeline_metadata",
    sql: `
-- Receipt pipeline observability and item enrichment metadata (ADR 0032 & ADR 0033)
ALTER TABLE intake_drafts ADD COLUMN cache_hit INTEGER NOT NULL DEFAULT 0 CHECK (cache_hit IN (0, 1));
ALTER TABLE intake_drafts ADD COLUMN pipeline_summary_json TEXT;
ALTER TABLE intake_draft_items ADD COLUMN canonical_name TEXT;
ALTER TABLE intake_draft_items ADD COLUMN allergen_warnings_json TEXT;
ALTER TABLE intake_draft_items ADD COLUMN operator_notes_json TEXT;
`,
  },
];
