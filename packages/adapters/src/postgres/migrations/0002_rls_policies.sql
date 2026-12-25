-- AgentMeal v1.0.0 Row-Level Security Policies (0002_rls_policies)
-- Executed as `agentmeal_system` role.

-- 17 Tenant Tables: full tenant isolation on app.current_user_id

ALTER TABLE receipt_images ENABLE ROW LEVEL SECURITY;
ALTER TABLE receipt_images FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON receipt_images
  FOR ALL TO agentmeal_tenant
  USING (user_id = current_setting('app.current_user_id', true))
  WITH CHECK (user_id = current_setting('app.current_user_id', true));

ALTER TABLE receipt_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE receipt_jobs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON receipt_jobs
  FOR ALL TO agentmeal_tenant
  USING (user_id = current_setting('app.current_user_id', true))
  WITH CHECK (user_id = current_setting('app.current_user_id', true));

ALTER TABLE intake_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE intake_drafts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON intake_drafts
  FOR ALL TO agentmeal_tenant
  USING (user_id = current_setting('app.current_user_id', true))
  WITH CHECK (user_id = current_setting('app.current_user_id', true));

ALTER TABLE intake_draft_images ENABLE ROW LEVEL SECURITY;
ALTER TABLE intake_draft_images FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON intake_draft_images
  FOR ALL TO agentmeal_tenant
  USING (user_id = current_setting('app.current_user_id', true))
  WITH CHECK (user_id = current_setting('app.current_user_id', true));

ALTER TABLE intake_draft_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE intake_draft_items FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON intake_draft_items
  FOR ALL TO agentmeal_tenant
  USING (user_id = current_setting('app.current_user_id', true))
  WITH CHECK (user_id = current_setting('app.current_user_id', true));

ALTER TABLE inventory_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE inventory_items FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON inventory_items
  FOR ALL TO agentmeal_tenant
  USING (user_id = current_setting('app.current_user_id', true))
  WITH CHECK (user_id = current_setting('app.current_user_id', true));

ALTER TABLE shopping_list_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE shopping_list_items FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON shopping_list_items
  FOR ALL TO agentmeal_tenant
  USING (user_id = current_setting('app.current_user_id', true))
  WITH CHECK (user_id = current_setting('app.current_user_id', true));

ALTER TABLE user_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_profiles FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON user_profiles
  FOR ALL TO agentmeal_tenant
  USING (user_id = current_setting('app.current_user_id', true))
  WITH CHECK (user_id = current_setting('app.current_user_id', true));

ALTER TABLE meal_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE meal_logs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON meal_logs
  FOR ALL TO agentmeal_tenant
  USING (user_id = current_setting('app.current_user_id', true))
  WITH CHECK (user_id = current_setting('app.current_user_id', true));

ALTER TABLE conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE conversations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON conversations
  FOR ALL TO agentmeal_tenant
  USING (user_id = current_setting('app.current_user_id', true))
  WITH CHECK (user_id = current_setting('app.current_user_id', true));

ALTER TABLE messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE messages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON messages
  FOR ALL TO agentmeal_tenant
  USING (user_id = current_setting('app.current_user_id', true))
  WITH CHECK (user_id = current_setting('app.current_user_id', true));

ALTER TABLE working_contexts ENABLE ROW LEVEL SECURITY;
ALTER TABLE working_contexts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON working_contexts
  FOR ALL TO agentmeal_tenant
  USING (user_id = current_setting('app.current_user_id', true))
  WITH CHECK (user_id = current_setting('app.current_user_id', true));

ALTER TABLE context_summaries ENABLE ROW LEVEL SECURITY;
ALTER TABLE context_summaries FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON context_summaries
  FOR ALL TO agentmeal_tenant
  USING (user_id = current_setting('app.current_user_id', true))
  WITH CHECK (user_id = current_setting('app.current_user_id', true));

ALTER TABLE pending_actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE pending_actions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON pending_actions
  FOR ALL TO agentmeal_tenant
  USING (user_id = current_setting('app.current_user_id', true))
  WITH CHECK (user_id = current_setting('app.current_user_id', true));

ALTER TABLE reminder_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE reminder_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON reminder_settings
  FOR ALL TO agentmeal_tenant
  USING (user_id = current_setting('app.current_user_id', true))
  WITH CHECK (user_id = current_setting('app.current_user_id', true));

ALTER TABLE audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON audit_events
  FOR ALL TO agentmeal_tenant
  USING (user_id = current_setting('app.current_user_id', true))
  WITH CHECK (user_id = current_setting('app.current_user_id', true));

ALTER TABLE user_secrets ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_secrets FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON user_secrets
  FOR ALL TO agentmeal_tenant
  USING (user_id = current_setting('app.current_user_id', true))
  WITH CHECK (user_id = current_setting('app.current_user_id', true));

-- Outbox Events: tenant may INSERT rows bound to its own user_id inside tenant tx;
-- relay workers read/update across tenants using systemPool (BYPASSRLS).
ALTER TABLE outbox_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE outbox_events FORCE ROW LEVEL SECURITY;
CREATE POLICY outbox_tenant_insert_policy ON outbox_events
  FOR INSERT TO agentmeal_tenant
  WITH CHECK (user_id = current_setting('app.current_user_id', true));

-- Credit Accounts & Ledger: tenant may SELECT own rows; all writes via systemPool.
ALTER TABLE credit_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE credit_accounts FORCE ROW LEVEL SECURITY;
CREATE POLICY credit_accounts_tenant_select_policy ON credit_accounts
  FOR SELECT TO agentmeal_tenant
  USING (user_id = current_setting('app.current_user_id', true));

ALTER TABLE credit_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE credit_ledger FORCE ROW LEVEL SECURITY;
CREATE POLICY credit_ledger_tenant_select_policy ON credit_ledger
  FOR SELECT TO agentmeal_tenant
  USING (user_id = current_setting('app.current_user_id', true));
