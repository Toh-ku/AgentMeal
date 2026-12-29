-- Remove conversation archive state: conversations are either active or permanently deleted.

DROP INDEX IF EXISTS idx_conversations_user_archived_updated;

ALTER TABLE conversations
  DROP COLUMN IF EXISTS archived_at;

CREATE INDEX IF NOT EXISTS idx_conversations_user_updated
  ON conversations (user_id, updated_at DESC, id DESC);
