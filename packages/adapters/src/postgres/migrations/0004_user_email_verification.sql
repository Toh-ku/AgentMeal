-- AgentMeal v1.0.11 PostgreSQL Schema Migration (0004_user_email_verification)
-- ADR 0053: Add nullable case-insensitive unique email and verification timestamp to users.

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS email TEXT,
  ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_lower
  ON users (LOWER(email))
  WHERE email IS NOT NULL;
