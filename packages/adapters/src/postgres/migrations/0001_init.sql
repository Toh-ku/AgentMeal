-- AgentMeal v1.0.0 PostgreSQL Schema (0001_init)
-- Executed as `agentmeal_system` role (table owner with BYPASSRLS).

CREATE EXTENSION IF NOT EXISTS vector;

-- ============================================================================
-- 1. Control-Plane Tables (systemPool only)
-- ============================================================================

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
  status TEXT NOT NULL CHECK (status IN ('active', 'disabled')),
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE UNIQUE INDEX idx_users_username_lower ON users (LOWER(username));

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ
);

CREATE INDEX idx_sessions_user_id ON sessions (user_id);
CREATE INDEX idx_sessions_expires_revoked ON sessions (expires_at, revoked_at);

CREATE TABLE invite_codes (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  created_by_user_id TEXT NOT NULL REFERENCES users(id),
  max_uses INTEGER NOT NULL CHECK (max_uses >= 1),
  used_count INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0),
  expires_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE admin_audit_events (
  id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  actor TEXT NOT NULL CHECK (actor IN ('user', 'agent', 'system')),
  entity_type TEXT,
  entity_id TEXT,
  payload_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX idx_admin_audit_created_at ON admin_audit_events (created_at DESC);

-- ============================================================================
-- 2. Tenant Business Tables (FORCE RLS + agentmeal_tenant)
-- ============================================================================

CREATE TABLE receipt_images (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sha256 TEXT NOT NULL,
  source_type TEXT NOT NULL CHECK (source_type IN ('receipt_photo', 'app_order_screenshot')),
  mime_type TEXT NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp')),
  size_bytes BIGINT NOT NULL CHECK (size_bytes >= 0),
  object_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  purged_at TIMESTAMPTZ,
  UNIQUE (user_id, id)
);

CREATE INDEX idx_receipt_images_user_sha256 ON receipt_images (user_id, sha256);
CREATE INDEX idx_receipt_images_user_purged_created ON receipt_images (user_id, purged_at, created_at);
CREATE INDEX idx_receipt_images_purged_created ON receipt_images (purged_at, created_at);
CREATE INDEX idx_receipt_images_user_object_key ON receipt_images (user_id, object_key);

CREATE TABLE intake_drafts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  receipt_image_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending_review', 'confirmed', 'cancelled', 'failed')),
  duplicate_of_draft_id TEXT REFERENCES intake_drafts(id) ON DELETE SET NULL,
  cache_hit BOOLEAN NOT NULL DEFAULT FALSE,
  pipeline_summary_json JSONB,
  purchased_at TIMESTAMPTZ,
  error_summary TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  confirmed_at TIMESTAMPTZ,
  UNIQUE (user_id, id),
  FOREIGN KEY (user_id, receipt_image_id) REFERENCES receipt_images(user_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_intake_drafts_user_receipt ON intake_drafts (user_id, receipt_image_id, created_at DESC);
CREATE INDEX idx_intake_drafts_user_status ON intake_drafts (user_id, status);

CREATE TABLE receipt_jobs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_type TEXT NOT NULL CHECK (source_type IN ('receipt_photo', 'app_order_screenshot')),
  object_keys_json JSONB NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'processing', 'succeeded', 'failed')),
  draft_id TEXT REFERENCES intake_drafts(id) ON DELETE SET NULL,
  current_stage TEXT CHECK (current_stage IS NULL OR current_stage IN ('pre_process', 'extract', 'post_process')),
  current_operator TEXT,
  error_code TEXT,
  error_message TEXT,
  credit_reservation_id TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  completed_at TIMESTAMPTZ,
  UNIQUE (user_id, id)
);

CREATE INDEX idx_receipt_jobs_user_created ON receipt_jobs (user_id, created_at DESC);
CREATE INDEX idx_receipt_jobs_status_updated ON receipt_jobs (status, updated_at ASC);

CREATE TABLE intake_draft_images (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  draft_id TEXT NOT NULL,
  receipt_image_id TEXT NOT NULL,
  sort_order INTEGER NOT NULL,
  PRIMARY KEY (user_id, draft_id, receipt_image_id),
  FOREIGN KEY (user_id, draft_id) REFERENCES intake_drafts(user_id, id) ON DELETE CASCADE,
  FOREIGN KEY (user_id, receipt_image_id) REFERENCES receipt_images(user_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_intake_draft_images_user_receipt ON intake_draft_images (user_id, receipt_image_id);

CREATE TABLE intake_draft_items (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  draft_id TEXT NOT NULL,
  sort_order INTEGER NOT NULL,
  raw_text TEXT NOT NULL,
  name TEXT NOT NULL,
  canonical_name TEXT,
  category TEXT NOT NULL,
  quantity DOUBLE PRECISION NOT NULL CHECK (quantity >= 0),
  unit TEXT NOT NULL,
  location TEXT NOT NULL CHECK (location IN ('fridge', 'freezer', 'pantry')),
  expires_at TIMESTAMPTZ,
  confidence DOUBLE PRECISION NOT NULL,
  selected BOOLEAN NOT NULL DEFAULT TRUE,
  is_food BOOLEAN NOT NULL DEFAULT TRUE,
  allergen_warnings_json JSONB,
  operator_notes_json JSONB,
  FOREIGN KEY (user_id, draft_id) REFERENCES intake_drafts(user_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_intake_draft_items_user_draft ON intake_draft_items (user_id, draft_id, sort_order);

CREATE TABLE inventory_items (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  quantity DOUBLE PRECISION NOT NULL CHECK (quantity >= 0),
  unit TEXT NOT NULL,
  location TEXT NOT NULL CHECK (location IN ('fridge', 'freezer', 'pantry')),
  purchased_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ,
  source_draft_id TEXT REFERENCES intake_drafts(id) ON DELETE SET NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'low', 'consumed', 'discarded')),
  notes TEXT,
  search_tsv tsvector GENERATED ALWAYS AS (
    to_tsvector('simple', coalesce(name, '') || ' ' || coalesce(category, '') || ' ' || coalesce(notes, ''))
  ) STORED,
  embedding vector(1536),
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX idx_inventory_user_status_expires ON inventory_items (user_id, status, expires_at);
CREATE INDEX idx_inventory_user_source_draft ON inventory_items (user_id, source_draft_id);
CREATE INDEX idx_inventory_search_tsv ON inventory_items USING GIN (search_tsv);

CREATE TABLE shopping_list_items (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  category TEXT NOT NULL,
  quantity DOUBLE PRECISION CHECK (quantity IS NULL OR quantity > 0),
  unit TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'purchased', 'cancelled')),
  source TEXT NOT NULL CHECK (source IN ('manual', 'agent_proposal', 'low_stock')),
  notes TEXT,
  linked_draft_id TEXT REFERENCES intake_drafts(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  purchased_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX idx_shopping_pending_unique
  ON shopping_list_items (user_id, normalized_name)
  WHERE status = 'pending';
CREATE INDEX idx_shopping_list_user_status_updated ON shopping_list_items (user_id, status, updated_at DESC);
CREATE INDEX idx_shopping_list_user_linked_draft ON shopping_list_items (user_id, linked_draft_id);

CREATE TABLE user_profiles (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  allergens_json JSONB NOT NULL,
  dislikes_json JSONB NOT NULL,
  tastes_json JSONB NOT NULL,
  default_servings INTEGER NOT NULL CHECK (default_servings >= 1),
  appliances_json JSONB NOT NULL,
  pantry_staples_json JSONB NOT NULL,
  default_max_prep_minutes INTEGER,
  onboarding_completed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE meal_logs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  meal_date TEXT NOT NULL CHECK (char_length(meal_date) = 10),
  meal_slot TEXT NOT NULL CHECK (meal_slot IN ('breakfast', 'lunch', 'dinner', 'snack', 'unspecified')),
  title TEXT NOT NULL,
  used_items_json JSONB NOT NULL,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX idx_meal_logs_user_date ON meal_logs (user_id, meal_date DESC, created_at DESC);

CREATE TABLE conversations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  archived_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  UNIQUE (user_id, id)
);

CREATE INDEX idx_conversations_user_archived_updated ON conversations (user_id, archived_at, updated_at DESC);

CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'tool', 'system_note')),
  content TEXT NOT NULL,
  tool_name TEXT,
  tool_call_id TEXT,
  metadata_json JSONB,
  seq_no BIGSERIAL NOT NULL,
  search_tsv tsvector GENERATED ALWAYS AS (
    to_tsvector('simple', coalesce(content, '') || ' ' || coalesce(tool_name, ''))
  ) STORED,
  created_at TIMESTAMPTZ NOT NULL,
  FOREIGN KEY (user_id, conversation_id) REFERENCES conversations(user_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_messages_user_conv_created ON messages (user_id, conversation_id, created_at ASC);
CREATE INDEX idx_messages_search_tsv ON messages USING GIN (search_tsv);

CREATE TABLE working_contexts (
  conversation_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  meal_slot TEXT NOT NULL CHECK (meal_slot IN ('breakfast', 'lunch', 'dinner', 'snack', 'unspecified')),
  servings INTEGER,
  max_prep_minutes INTEGER,
  cravings_json JSONB NOT NULL,
  exclusions_json JSONB NOT NULL,
  prioritize_ingredients_json JSONB NOT NULL,
  candidates_json JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  FOREIGN KEY (user_id, conversation_id) REFERENCES conversations(user_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_working_contexts_user_conv ON working_contexts (user_id, conversation_id);

CREATE TABLE context_summaries (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  confirmed_decisions_json JSONB NOT NULL,
  rejected_options_json JSONB NOT NULL,
  mentioned_facts_json JSONB NOT NULL,
  open_questions_json JSONB NOT NULL,
  covered_until_message_id TEXT NOT NULL,
  seq_no BIGSERIAL NOT NULL,
  embedding vector(1536),
  created_at TIMESTAMPTZ NOT NULL,
  UNIQUE (conversation_id, covered_until_message_id),
  FOREIGN KEY (user_id, conversation_id) REFERENCES conversations(user_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_context_summaries_user_conv ON context_summaries (user_id, conversation_id, created_at DESC);

CREATE TABLE pending_actions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  action_type TEXT NOT NULL CHECK (action_type IN ('inventory_add', 'inventory_adjust', 'inventory_consume', 'meal_log_record', 'meal_adopt', 'profile_update', 'shopping_list_add')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
  title TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  result_json JSONB,
  created_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  decided_at TIMESTAMPTZ,
  FOREIGN KEY (user_id, conversation_id) REFERENCES conversations(user_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_pending_actions_user_conv_status ON pending_actions (user_id, conversation_id, status);
CREATE INDEX idx_pending_actions_user_status_expires ON pending_actions (user_id, status, expires_at);

CREATE TABLE reminder_settings (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  channel TEXT NOT NULL CHECK (channel IN ('generic_json', 'feishu', 'wecom', 'bark', 'ntfy')),
  within_days INTEGER NOT NULL CHECK (within_days BETWEEN 1 AND 14),
  remind_hour INTEGER NOT NULL CHECK (remind_hour BETWEEN 0 AND 23),
  timezone TEXT NOT NULL,
  last_sent_local_date TEXT CHECK (last_sent_local_date IS NULL OR char_length(last_sent_local_date) = 10),
  last_attempt_at TIMESTAMPTZ,
  last_status TEXT NOT NULL CHECK (last_status IN ('never', 'sent', 'failed', 'skipped_empty')),
  last_error TEXT,
  next_retry_at TIMESTAMPTZ,
  daily_fail_count INTEGER NOT NULL DEFAULT 0 CHECK (daily_fail_count >= 0),
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX idx_reminder_settings_due ON reminder_settings (enabled, next_retry_at);

CREATE TABLE audit_events (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  actor TEXT NOT NULL CHECK (actor IN ('user', 'agent', 'system')),
  entity_type TEXT,
  entity_id TEXT,
  payload_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX idx_audit_events_user_created_at ON audit_events (user_id, created_at DESC);

-- ============================================================================
-- 3. Encrypted Secret Tables
-- ============================================================================

CREATE TABLE system_secrets (
  id TEXT PRIMARY KEY CHECK (id = 'default'),
  key_id TEXT NOT NULL,
  format TEXT NOT NULL CHECK (format = 'v1:aes-256-gcm'),
  iv TEXT NOT NULL,
  tag TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE user_secrets (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  key_id TEXT NOT NULL,
  format TEXT NOT NULL CHECK (format = 'v1:aes-256-gcm'),
  iv TEXT NOT NULL,
  tag TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

-- ============================================================================
-- 4. Credits, LLM Usage Ledger & Transactional Outbox
-- ============================================================================

CREATE TABLE credit_accounts (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  balance_credits BIGINT NOT NULL CHECK (balance_credits >= 0),
  frozen_credits BIGINT NOT NULL CHECK (frozen_credits >= 0),
  total_granted_credits BIGINT NOT NULL CHECK (total_granted_credits >= 0),
  total_consumed_credits BIGINT NOT NULL CHECK (total_consumed_credits >= 0),
  updated_at TIMESTAMPTZ NOT NULL,
  CHECK (frozen_credits <= balance_credits)
);

CREATE TABLE credit_ledger (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('initial_grant', 'freeze', 'settle', 'refund', 'admin_adjust')),
  amount_credits BIGINT NOT NULL,
  balance_after BIGINT NOT NULL,
  frozen_after BIGINT NOT NULL,
  reference_type TEXT,
  reference_id TEXT,
  reason TEXT,
  created_by_user_id TEXT,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE UNIQUE INDEX idx_credit_ledger_idempotent
  ON credit_ledger (user_id, reference_type, reference_id, type)
  WHERE reference_type IS NOT NULL AND reference_id IS NOT NULL AND type IN ('freeze', 'settle', 'refund');
CREATE INDEX idx_credit_ledger_user_created ON credit_ledger (user_id, created_at DESC);

CREATE TABLE llm_usage_ledger (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  correlation_id TEXT,
  trace_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  operation TEXT NOT NULL CHECK (operation IN ('chat', 'vision', 'summarize', 'embedding')),
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  fallback_used BOOLEAN NOT NULL DEFAULT FALSE,
  input_tokens INTEGER NOT NULL CHECK (input_tokens >= 0),
  output_tokens INTEGER NOT NULL CHECK (output_tokens >= 0),
  cache_read_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_read_tokens >= 0),
  ttft_ms INTEGER CHECK (ttft_ms IS NULL OR ttft_ms >= 0),
  duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
  cost_usd DOUBLE PRECISION NOT NULL CHECK (cost_usd >= 0),
  credits_charged BIGINT NOT NULL CHECK (credits_charged >= 0),
  status TEXT NOT NULL CHECK (status IN ('ok', 'error')),
  error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX idx_llm_usage_ledger_correlation ON llm_usage_ledger (correlation_id);
CREATE INDEX idx_llm_usage_ledger_user_created ON llm_usage_ledger (user_id, created_at DESC);

CREATE TABLE outbox_events (
  id TEXT PRIMARY KEY,
  aggregate_type TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  user_id TEXT,
  payload_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  published_at TIMESTAMPTZ,
  retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  next_retry_at TIMESTAMPTZ,
  last_error TEXT
);

CREATE INDEX idx_outbox_unpublished
  ON outbox_events (created_at ASC)
  WHERE published_at IS NULL;

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL
);

-- ============================================================================
-- 5. Cross-Tenant Nullable Foreign-Key Triggers
-- ============================================================================

CREATE OR REPLACE FUNCTION enforce_intake_draft_dup_tenant()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.duplicate_of_draft_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM intake_drafts
      WHERE id = NEW.duplicate_of_draft_id AND user_id = NEW.user_id
    ) THEN
      RAISE EXCEPTION 'Cross-tenant duplicate_of_draft_id reference blocked'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_intake_drafts_dup_tenant
  BEFORE INSERT OR UPDATE ON intake_drafts
  FOR EACH ROW
  EXECUTE FUNCTION enforce_intake_draft_dup_tenant();

CREATE OR REPLACE FUNCTION enforce_inventory_source_draft_tenant()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.source_draft_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM intake_drafts
      WHERE id = NEW.source_draft_id AND user_id = NEW.user_id
    ) THEN
      RAISE EXCEPTION 'Cross-tenant source_draft_id reference blocked'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_inventory_source_draft_tenant
  BEFORE INSERT OR UPDATE ON inventory_items
  FOR EACH ROW
  EXECUTE FUNCTION enforce_inventory_source_draft_tenant();

CREATE OR REPLACE FUNCTION enforce_shopping_linked_draft_tenant()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.linked_draft_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM intake_drafts
      WHERE id = NEW.linked_draft_id AND user_id = NEW.user_id
    ) THEN
      RAISE EXCEPTION 'Cross-tenant linked_draft_id reference blocked'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_shopping_linked_draft_tenant
  BEFORE INSERT OR UPDATE ON shopping_list_items
  FOR EACH ROW
  EXECUTE FUNCTION enforce_shopping_linked_draft_tenant();

CREATE OR REPLACE FUNCTION enforce_receipt_job_draft_tenant()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.draft_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM intake_drafts
      WHERE id = NEW.draft_id AND user_id = NEW.user_id
    ) THEN
      RAISE EXCEPTION 'Cross-tenant receipt_jobs.draft_id reference blocked'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_receipt_job_draft_tenant
  BEFORE INSERT OR UPDATE ON receipt_jobs
  FOR EACH ROW
  EXECUTE FUNCTION enforce_receipt_job_draft_tenant();

-- ============================================================================
-- 6. Least-Privilege Grants for `agentmeal_tenant`
-- ============================================================================

GRANT USAGE ON SCHEMA public TO agentmeal_tenant;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  receipt_images,
  receipt_jobs,
  intake_drafts,
  intake_draft_images,
  intake_draft_items,
  inventory_items,
  shopping_list_items,
  user_profiles,
  meal_logs,
  conversations,
  messages,
  working_contexts,
  context_summaries,
  pending_actions,
  reminder_settings,
  audit_events,
  user_secrets
TO agentmeal_tenant;

GRANT INSERT ON TABLE outbox_events TO agentmeal_tenant;
GRANT SELECT ON TABLE credit_accounts, credit_ledger TO agentmeal_tenant;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO agentmeal_tenant;
