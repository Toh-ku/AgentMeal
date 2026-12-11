export interface SqlMigration {
  version: string;
  sql: string;
}

export const SQLITE_MIGRATIONS: SqlMigration[] = [
  {
    version: "0001_initial_schema",
    sql: `
CREATE TABLE IF NOT EXISTS receipt_images (
  id TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL,
  source_type TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  relative_path TEXT NOT NULL,
  created_at TEXT NOT NULL,
  purged_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_receipt_images_sha256 ON receipt_images(sha256);

CREATE TABLE IF NOT EXISTS intake_drafts (
  id TEXT PRIMARY KEY,
  receipt_image_id TEXT NOT NULL REFERENCES receipt_images(id),
  status TEXT NOT NULL,
  duplicate_of_draft_id TEXT REFERENCES intake_drafts(id),
  purchased_at TEXT,
  error_summary TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  confirmed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_intake_drafts_receipt ON intake_drafts(receipt_image_id, created_at);

CREATE TABLE IF NOT EXISTS intake_draft_items (
  id TEXT PRIMARY KEY,
  draft_id TEXT NOT NULL REFERENCES intake_drafts(id) ON DELETE CASCADE,
  sort_order INTEGER NOT NULL,
  raw_text TEXT NOT NULL,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  quantity REAL NOT NULL,
  unit TEXT NOT NULL,
  location TEXT NOT NULL,
  expires_at TEXT,
  confidence REAL NOT NULL,
  selected INTEGER NOT NULL,
  is_food INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_intake_draft_items_draft ON intake_draft_items(draft_id, sort_order);

CREATE TABLE IF NOT EXISTS inventory_items (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  quantity REAL NOT NULL CHECK (quantity >= 0),
  unit TEXT NOT NULL,
  location TEXT NOT NULL,
  purchased_at TEXT NOT NULL,
  expires_at TEXT,
  source_draft_id TEXT REFERENCES intake_drafts(id),
  status TEXT NOT NULL,
  notes TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_inventory_status_expires ON inventory_items(status, expires_at);
CREATE INDEX IF NOT EXISTS idx_inventory_source_draft ON inventory_items(source_draft_id);

CREATE TABLE IF NOT EXISTS user_profiles (
  id TEXT PRIMARY KEY,
  allergens_json TEXT NOT NULL,
  dislikes_json TEXT NOT NULL,
  tastes_json TEXT NOT NULL,
  default_servings INTEGER NOT NULL,
  appliances_json TEXT NOT NULL,
  pantry_staples_json TEXT NOT NULL,
  default_max_prep_minutes INTEGER,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS meal_logs (
  id TEXT PRIMARY KEY,
  meal_date TEXT NOT NULL,
  meal_slot TEXT NOT NULL,
  title TEXT NOT NULL,
  used_items_json TEXT NOT NULL,
  notes TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_meal_logs_date ON meal_logs(meal_date DESC);

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  tool_name TEXT,
  tool_call_id TEXT,
  metadata_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id, created_at);

CREATE TABLE IF NOT EXISTS working_contexts (
  conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  meal_slot TEXT NOT NULL,
  servings INTEGER,
  max_prep_minutes INTEGER,
  cravings_json TEXT NOT NULL,
  exclusions_json TEXT NOT NULL,
  prioritize_ingredients_json TEXT NOT NULL,
  candidates_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS context_summaries (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  confirmed_decisions_json TEXT NOT NULL,
  rejected_options_json TEXT NOT NULL,
  mentioned_facts_json TEXT NOT NULL,
  open_questions_json TEXT NOT NULL,
  covered_until_message_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_context_summaries_conv ON context_summaries(conversation_id, created_at DESC);

CREATE TABLE IF NOT EXISTS pending_actions (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  action_type TEXT NOT NULL,
  status TEXT NOT NULL,
  title TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  result_json TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_pending_actions_conv_status ON pending_actions(conversation_id, status);

CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  actor TEXT NOT NULL,
  entity_type TEXT,
  entity_id TEXT,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_events_created_at ON audit_events(created_at DESC);
`,
  },
  {
    version: "0002_conversation_archive",
    sql: `
ALTER TABLE conversations ADD COLUMN archived_at TEXT;
CREATE INDEX IF NOT EXISTS idx_conversations_archived_updated ON conversations(archived_at, updated_at DESC);
`,
  },
  {
    version: "0003_user_onboarding",
    sql: `
ALTER TABLE user_profiles ADD COLUMN onboarding_completed_at TEXT;
`,
  },
  {
    version: "0004_intake_draft_images",
    sql: `
CREATE TABLE IF NOT EXISTS intake_draft_images (
  draft_id TEXT NOT NULL REFERENCES intake_drafts(id) ON DELETE CASCADE,
  receipt_image_id TEXT NOT NULL REFERENCES receipt_images(id) ON DELETE CASCADE,
  sort_order INTEGER NOT NULL,
  PRIMARY KEY (draft_id, receipt_image_id)
);
CREATE INDEX IF NOT EXISTS idx_intake_draft_images_receipt ON intake_draft_images(receipt_image_id);
`,
  },
  {
    version: "0005_shopping_list_and_reminders",
    sql: `
CREATE TABLE IF NOT EXISTS shopping_list_items (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  category TEXT NOT NULL,
  quantity REAL,
  unit TEXT,
  status TEXT NOT NULL,
  source TEXT NOT NULL,
  notes TEXT,
  linked_draft_id TEXT REFERENCES intake_drafts(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  purchased_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_shopping_list_status_updated ON shopping_list_items(status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_shopping_list_normalized ON shopping_list_items(normalized_name, status);
CREATE INDEX IF NOT EXISTS idx_shopping_list_linked_draft ON shopping_list_items(linked_draft_id);

CREATE TABLE IF NOT EXISTS reminder_settings (
  id TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 0,
  channel TEXT NOT NULL,
  within_days INTEGER NOT NULL,
  remind_hour INTEGER NOT NULL,
  timezone TEXT NOT NULL,
  last_sent_local_date TEXT,
  last_attempt_at TEXT,
  last_status TEXT NOT NULL,
  last_error TEXT,
  updated_at TEXT NOT NULL
);
`,
  },
];
