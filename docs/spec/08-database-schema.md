# 08. PostgreSQL 数据库结构与 RLS 隔离规范

适用 ADR：[0001](../adr/0001-record-architecture-decisions.md)、[0022](../adr/0022-encrypted-secret-tables-with-key-rotation.md)、[0034](../adr/0034-adopt-postgresql-with-rls-and-async-ports.md)、[0038](../adr/0038-extract-stateless-llm-gateway-with-usage-ledger.md)、[0039](../adr/0039-replace-daily-count-quota-with-account-token-credits.md)。

本规范汇总 AgentMeal v1.0.0 PostgreSQL 16（`pgvector/pgvector:pg16`）数据库的全部 **27 张表**（控制面 4 表 + 租户业务 16 表 + 密文密钥 2 表 + 额度/用量账本与 Outbox 4 表 + 迁移元表 1 表）、双角色 `FORCE RLS` 策略、复合外键、跨租户触发器、FTS/向量预留列与索引契约；权威 DDL 以 `packages/adapters/src/postgres/migrations/`（`0001_init.sql`、`0002_rls_policies.sql`）与 `infra/postgres/init-roles.sql` 为准。

## 1. 运行时引擎、双角色连接池与 RLS 隔离机制

- **扩展与驱动：** 启用 `CREATE EXTENSION IF NOT EXISTS vector;`；服务端与 Worker 通过 `node-postgres`（`pg`）维护双角色连接池 `PgPools`：

| 连接池 / 角色 | PostgreSQL 属性 | 职责范围与权限边界 |
| --- | --- | --- |
| `systemPool`（`agentmeal_system`） | `LOGIN BYPASSRLS`（表所有者） | 执行 DDL 迁移、`PgControlRepository`（账号/会话/邀请码/管理员审计）、`PgCreditRepository`（额度初始化/冻结/结算/退还/管理员调额）、`PgLlmUsageLedgerRepository`、`PgOutboxRepository` 跨租户中继（`FOR UPDATE SKIP LOCKED`）、`PgSystemSecretStore` 与 `apps/cron` 跨租户巡检 |
| `tenantPool`（`agentmeal_tenant`） | `NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS` | 仅获授 17 张租户表（16 张业务表 + `user_secrets`）的 `SELECT/INSERT/UPDATE/DELETE`、`outbox_events` 的 `INSERT` 与 `credit_accounts`/`credit_ledger` 的 `SELECT`；**绝不直接写入额度与用量账本** |

- **`AsyncLocalStorage` 事务与 `SET LOCAL` 上下文传播（`PgTransactionManager`）：**
  - `runAsTenant(userId, fn)` 从 `tenantPool` 获取连接、开启 `BEGIN`、执行参数化 `SELECT set_config('app.current_user_id', $1, true)`（事务局部生效 `is_local = true`），嵌套 `runInTransaction` 自动降级为 `SAVEPOINT sp_<depth>`；
  - **独立租户只读查询：** 即使不在外层显式事务中，每次独立租户查询也必须包裹在 `BEGIN READ ONLY` + `SELECT set_config('app.current_user_id', $1, true)` + `COMMIT` 中执行，连接归还连接池后变量自动失效，彻底消除连接复用串户风险。
- **数据类型规范：**
  - **租户标识 `user_id`：** 严格匹配 `^usr_[a-f0-9]{16}$`，所有仓储经 `assertSafeUserId()` 校验。
  - **时间与布尔类型：** 时间戳列统一使用 `TIMESTAMPTZ`；布尔列使用 `BOOLEAN`；结构化 JSON 列使用 `JSONB`；日历日期列（`meal_logs.meal_date`、`reminder_settings.last_sent_local_date`）强制 `char_length(...) = 10`（`YYYY-MM-DD`）。
  - **FTS 与向量预留：** `inventory_items` 与 `messages` 内置 `search_tsv tsvector GENERATED ALWAYS AS (...) STORED` 与 GIN 索引；`inventory_items` 与 `context_summaries` 预留可空 `embedding vector(1536)` 列。

## 2. 全库实体关系图（ER Diagram）

```mermaid
erDiagram
  users ||--o{ sessions : owns
  users ||--o{ invite_codes : creates
  users ||--o| credit_accounts : holds
  users ||--o{ credit_ledger : logs
  users ||--o{ llm_usage_ledger : incurs
  users ||--o| user_profiles : has
  users ||--o| reminder_settings : configures
  users ||--o| user_secrets : encrypts
  users ||--o{ receipt_images : uploads
  users ||--o{ receipt_jobs : submits
  users ||--o{ intake_drafts : reviews
  users ||--o{ inventory_items : stores
  users ||--o{ shopping_list_items : plans
  users ||--o{ meal_logs : records
  users ||--o{ conversations : chats
  users ||--o{ audit_events : audits

  receipt_images ||--o{ intake_drafts : primary_image
  receipt_jobs o|--|| intake_drafts : produces
  intake_drafts ||--o{ intake_draft_images : links
  receipt_images ||--o{ intake_draft_images : appears_in
  intake_drafts ||--o{ intake_draft_items : contains
  intake_drafts o|--o{ intake_drafts : duplicate_of
  intake_drafts o|--o{ inventory_items : creates_batch
  intake_drafts o|--o{ shopping_list_items : reconciles

  conversations ||--o{ messages : has
  conversations ||--o| working_contexts : tracks
  conversations ||--o{ context_summaries : compacts
  conversations ||--o{ pending_actions : proposes
```

> 除上述实体外，全局单行密文表 `system_secrets`、管理员审计表 `admin_audit_events`、事务发件箱表 `outbox_events` 与迁移元表 `schema_migrations` 供系统控制与异步中继使用。

## 3. 控制面表（4 张，`systemPool`）

### `users`（账号与角色状态）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `id` | `TEXT PRIMARY KEY` | 用户 ID（`usr_<16位hex>`） |
| `username` | `TEXT NOT NULL` | 用户名；配合唯一函数索引 `idx_users_username_lower ON users (LOWER(username))` 实现大小写不敏感唯一 |
| `password_hash` | `TEXT NOT NULL` | 异步 `scrypt` + 16 字节随机盐哈希 |
| `role` | `TEXT NOT NULL CHECK (IN ('admin','user'))` | 账号角色 |
| `status` | `TEXT NOT NULL CHECK (IN ('active','disabled'))` | 启用/禁用状态 |
| `created_at` / `updated_at` | `TIMESTAMPTZ NOT NULL` | 创建与更新时间 |

### `sessions`（会话凭证哈希）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `id` | `TEXT PRIMARY KEY` | 会话 ID |
| `user_id` | `TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE` | 归属用户 |
| `token_hash` | `TEXT NOT NULL UNIQUE` | 会话 Cookie 的 SHA-256 哈希（不存明文 Token） |
| `created_at` / `expires_at` | `TIMESTAMPTZ NOT NULL` | 创建与过期时间 |
| `revoked_at` | `TIMESTAMPTZ` | 显式吊销时间（登出或禁用账号时写入） |

- 索引：`idx_sessions_user_id(user_id)`、`idx_sessions_expires_revoked(expires_at, revoked_at)`。

### `invite_codes`（注册邀请码）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `id` | `TEXT PRIMARY KEY` | 邀请码记录 ID |
| `code` | `TEXT NOT NULL UNIQUE` | 邀请码字符串 |
| `created_by_user_id` | `TEXT NOT NULL REFERENCES users(id)` | 签发管理员 |
| `max_uses` / `used_count` | `INTEGER NOT NULL` | 最大可用次数（`>= 1`）与已使用次数（`>= 0`） |
| `expires_at` / `revoked_at` / `note` | `TIMESTAMPTZ` / `TIMESTAMPTZ` / `TEXT` | 过期时间、吊销时间与备注 |
| `created_at` | `TIMESTAMPTZ NOT NULL` | 创建时间 |

### `admin_audit_events`（管理面审计日志）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `id` | `TEXT PRIMARY KEY` | 审计事件 ID |
| `event_type` | `TEXT NOT NULL` | 事件类型（邀请码签发、停用账号、管理员调额等） |
| `actor` | `TEXT NOT NULL CHECK (IN ('user','agent','system'))` | 触发主体 |
| `entity_type` / `entity_id` | `TEXT` | 目标实体类型与 ID |
| `payload_json` | `JSONB NOT NULL` | 经 `redact()` 脱敏的 JSON 载荷 |
| `created_at` | `TIMESTAMPTZ NOT NULL` | 创建时间 |

- 索引：`idx_admin_audit_created_at(created_at DESC)`。

## 4. 租户业务表（16 张，全部启用 `FORCE RLS`）

全部 16 张租户业务表（连同下节 `user_secrets` 共 17 张）均在 `0002_rls_policies.sql` 中开启 `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY`，对 `agentmeal_tenant` 强制策略 `USING (user_id = current_setting('app.current_user_id', true)) WITH CHECK (user_id = current_setting('app.current_user_id', true))`。

### 4.1 小票、异步识别任务与入库草稿域（5 张）

#### `receipt_images`（小票原图 MinIO 元数据）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `id` | `TEXT PRIMARY KEY` | 原图 ID（同时声明 `UNIQUE (user_id, id)` 供子表复合外键引用） |
| `user_id` | `TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE` | 归属用户 |
| `sha256` | `TEXT NOT NULL` | 图片字节 SHA-256（用于同租户缓存复用与重复上传提示） |
| `source_type` | `TEXT NOT NULL CHECK (IN ('receipt_photo','app_order_screenshot'))` | 图片来源类型 |
| `mime_type` | `TEXT NOT NULL CHECK (IN ('image/jpeg','image/png','image/webp'))` | 魔数校验后的真实 MIME |
| `size_bytes` | `BIGINT NOT NULL CHECK (>= 0)` | 原图字节数（参与 `200 MB` 配额统计） |
| `object_key` | `TEXT NOT NULL` | MinIO 对象键 `receipts/<userId>/<yyyy-mm>/<id>.<ext>` |
| `created_at` / `purged_at` | `TIMESTAMPTZ NOT NULL` / `TIMESTAMPTZ` | 上传时间与物理清理标记时间 |

- 索引：`idx_receipt_images_user_sha256(user_id, sha256)`、`idx_receipt_images_user_purged_created(user_id, purged_at, created_at)`、`idx_receipt_images_purged_created(purged_at, created_at)`、`idx_receipt_images_user_object_key(user_id, object_key)`。

#### `intake_drafts`（入库草稿主表）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `id` | `TEXT PRIMARY KEY` | 草稿 ID（同时声明 `UNIQUE (user_id, id)`） |
| `user_id` | `TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE` | 归属用户 |
| `receipt_image_id` | `TEXT NOT NULL` | 首图 ID；复合外键 `(user_id, receipt_image_id) -> receipt_images(user_id, id) ON DELETE CASCADE` |
| `status` | `TEXT NOT NULL CHECK (IN ('pending_review','confirmed','cancelled','failed'))` | 草稿生命周期状态 |
| `duplicate_of_draft_id` | `TEXT REFERENCES intake_drafts(id) ON DELETE SET NULL` | 疑似重复草稿 ID（由触发器强制同 `user_id`） |
| `cache_hit` | `BOOLEAN NOT NULL DEFAULT FALSE` | 是否命中同租户历史可复用草稿缓存 |
| `pipeline_summary_json` | `JSONB` | 脱敏 `ReceiptPipelineSummary` JSON 摘要 |
| `purchased_at` / `error_summary` | `TIMESTAMPTZ` / `TEXT` | 识别出的购买时间 / 脱敏失败摘要 |
| `created_at` / `updated_at` / `confirmed_at` | `TIMESTAMPTZ` | 创建、更新与确认入库时间 |

- 索引：`idx_intake_drafts_user_receipt(user_id, receipt_image_id, created_at DESC)`、`idx_intake_drafts_user_status(user_id, status)`。

#### `receipt_jobs`（异步小票识别任务）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `id` | `TEXT PRIMARY KEY` | 任务 ID（同时声明 `UNIQUE (user_id, id)`） |
| `user_id` | `TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE` | 归属用户 |
| `source_type` | `TEXT NOT NULL CHECK (IN ('receipt_photo','app_order_screenshot'))` | 图片来源类型 |
| `object_keys_json` | `JSONB NOT NULL` | 待处理 MinIO 对象键列表 |
| `status` | `TEXT NOT NULL CHECK (IN ('queued','processing','succeeded','failed'))` | 异步任务状态 |
| `draft_id` | `TEXT REFERENCES intake_drafts(id) ON DELETE SET NULL` | 产出草稿 ID（由触发器强制同 `user_id`） |
| `current_stage` / `current_operator` | `TEXT` | 当前算子阶段（`pre_process`/`extract`/`post_process`）与算子名 |
| `error_code` / `error_message` | `TEXT` | 失败错误码与脱敏说明 |
| `credit_reservation_id` | `TEXT` | 关联的视觉额度预冻结引用 ID |
| `created_at` / `updated_at` / `completed_at` | `TIMESTAMPTZ` | 创建、更新与完成时间 |

- 索引：`idx_receipt_jobs_user_created(user_id, created_at DESC)`、`idx_receipt_jobs_status_updated(status, updated_at ASC)`（供 `apps/cron` 扫描超时僵死任务）。

#### `intake_draft_images`（草稿与多图关联表）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `user_id` / `draft_id` / `receipt_image_id` | `TEXT NOT NULL` | 复合主键 `(user_id, draft_id, receipt_image_id)`，双复合外键级联删除 |
| `sort_order` | `INTEGER NOT NULL` | 多图合并顺序（`0..3`） |

- 索引：`idx_intake_draft_images_user_receipt(user_id, receipt_image_id)`。

#### `intake_draft_items`（草稿识别条目明细）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `id` | `TEXT PRIMARY KEY` | 草稿条目 ID |
| `user_id` / `draft_id` | `TEXT NOT NULL` | 复合外键 `(user_id, draft_id) -> intake_drafts(user_id, id) ON DELETE CASCADE` |
| `sort_order` | `INTEGER NOT NULL` | 条目顺序 |
| `raw_text` / `name` / `canonical_name` / `category` | `TEXT` | 脱敏原文、标准食材名、归一化名、分类 |
| `quantity` / `unit` | `DOUBLE PRECISION NOT NULL CHECK (>= 0)` / `TEXT NOT NULL` | 数量与单位 |
| `location` | `TEXT NOT NULL CHECK (IN ('fridge','freezer','pantry'))` | 建议存储位置 |
| `expires_at` | `TIMESTAMPTZ` | 预估过期时间 |
| `confidence` | `DOUBLE PRECISION NOT NULL` | VLM 置信度（`0..1`） |
| `selected` / `is_food` | `BOOLEAN NOT NULL DEFAULT TRUE` | 是否勾选入库 / 是否食品项 |
| `allergen_warnings_json` / `operator_notes_json` | `JSONB` | 过敏原预警数组与算子处理溯源备注数组 |

- 索引：`idx_intake_draft_items_user_draft(user_id, draft_id, sort_order)`。

### 4.2 库存、采购与餐史域（4 张）

#### `inventory_items`（食材库存批次表）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `id` | `TEXT PRIMARY KEY` | 库存条目 ID（按购买批次独立存储） |
| `user_id` | `TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE` | 归属用户 |
| `name` / `category` / `notes` | `TEXT` | 食材名、分类与可选备注 |
| `quantity` / `unit` | `DOUBLE PRECISION NOT NULL CHECK (>= 0)` / `TEXT NOT NULL` | 剩余数量与单位 |
| `location` | `TEXT NOT NULL CHECK (IN ('fridge','freezer','pantry'))` | 存储位置 |
| `purchased_at` / `expires_at` | `TIMESTAMPTZ` | 购买时间与过期时间（FEFO 排序依据） |
| `source_draft_id` | `TEXT REFERENCES intake_drafts(id) ON DELETE SET NULL` | 来源小票草稿（触发器强制同 `user_id`） |
| `status` | `TEXT NOT NULL CHECK (IN ('active','low','consumed','discarded'))` | 在库/偏少/已用完/已丢弃 |
| `search_tsv` | `tsvector GENERATED ALWAYS AS (...) STORED` | 基于 `name || category || notes` 的全文检索向量 |
| `embedding` | `vector(1536)` | 预留向量检索列 |
| `created_at` / `updated_at` | `TIMESTAMPTZ NOT NULL` | 创建与更新时间 |

- 索引：`idx_inventory_user_status_expires(user_id, status, expires_at)`、`idx_inventory_user_source_draft(user_id, source_draft_id)`、GIN `idx_inventory_search_tsv(search_tsv)`。

#### `shopping_list_items`（采购待买清单）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `id` | `TEXT PRIMARY KEY` | 清单项 ID |
| `user_id` | `TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE` | 归属用户 |
| `name` / `normalized_name` / `category` | `TEXT NOT NULL` | 展示名、标准化匹配名、分类 |
| `quantity` / `unit` | `DOUBLE PRECISION CHECK (IS NULL OR > 0)` / `TEXT` | 可选计划采购量与单位 |
| `status` | `TEXT NOT NULL CHECK (IN ('pending','purchased','cancelled'))` | 待买/已购核销/取消 |
| `source` | `TEXT NOT NULL CHECK (IN ('manual','agent_proposal','low_stock'))` | 加入来源 |
| `notes` | `TEXT` | 可选备注 |
| `linked_draft_id` | `TEXT REFERENCES intake_drafts(id) ON DELETE SET NULL` | 自动核销来源草稿（触发器强制同 `user_id`） |
| `created_at` / `updated_at` / `purchased_at` | `TIMESTAMPTZ` | 创建、更新与核销时间 |

- 索引：`idx_shopping_pending_unique(user_id, normalized_name) WHERE status = 'pending'`、`idx_shopping_list_user_status_updated(user_id, status, updated_at DESC)`、`idx_shopping_list_user_linked_draft(user_id, linked_draft_id)`。

#### `user_profiles`（用户长期饮食画像，单行表）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `user_id` | `TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE` | 每用户单行主键 |
| `allergens_json` / `dislikes_json` / `tastes_json` | `JSONB NOT NULL` | 过敏原（安全硬拦截依据）、忌口与口味 JSON 数组 |
| `default_servings` | `INTEGER NOT NULL CHECK (>= 1)` | 默认就餐人数 |
| `appliances_json` / `pantry_staples_json` | `JSONB NOT NULL` | 厨具列表与常备调料 JSON 数组 |
| `default_max_prep_minutes` | `INTEGER` | 默认可接受做饭耗时上限（分钟） |
| `onboarding_completed_at` / `updated_at` | `TIMESTAMPTZ` | 首次三步引导完成时间与更新时间 |

#### `meal_logs`（历史餐食记录）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `id` | `TEXT PRIMARY KEY` | 餐食记录 ID |
| `user_id` | `TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE` | 归属用户 |
| `meal_date` | `TEXT NOT NULL CHECK (char_length(meal_date) = 10)` | 就餐日期（`YYYY-MM-DD`） |
| `meal_slot` | `TEXT NOT NULL CHECK (IN ('breakfast','lunch','dinner','snack','unspecified'))` | 餐次 |
| `title` / `notes` | `TEXT` | 菜名/餐食标题与备注 |
| `used_items_json` | `JSONB NOT NULL` | 使用食材清单 JSON |
| `created_at` | `TIMESTAMPTZ NOT NULL` | 创建时间 |

- 索引：`idx_meal_logs_user_date(user_id, meal_date DESC, created_at DESC)`。

### 4.3 对话、上下文与门禁域（5 张）

#### `conversations`（对话会话）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `id` | `TEXT PRIMARY KEY` | 会话 ID（同时声明 `UNIQUE (user_id, id)` 供子表复合外键引用） |
| `user_id` | `TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE` | 归属用户 |
| `title` | `TEXT NOT NULL` | 会话标题 |
| `archived_at` | `TIMESTAMPTZ` | 归档时间（`NULL` 表示活跃） |
| `created_at` / `updated_at` | `TIMESTAMPTZ NOT NULL` | 创建与最近活跃时间 |

- 索引：`idx_conversations_user_archived_updated(user_id, archived_at, updated_at DESC)`。

#### `messages`（会话消息流水）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `id` | `TEXT PRIMARY KEY` | 消息 ID |
| `user_id` / `conversation_id` | `TEXT NOT NULL` | 复合外键 `(user_id, conversation_id) -> conversations(user_id, id) ON DELETE CASCADE` |
| `role` | `TEXT NOT NULL CHECK (IN ('user','assistant','tool','system_note'))` | 消息角色 |
| `content` / `tool_name` / `tool_call_id` | `TEXT` | 消息内容与工具调用元信息 |
| `metadata_json` | `JSONB` | 工具轨迹等扩展元数据 |
| `seq_no` | `BIGSERIAL NOT NULL` | 严格递增消息序号 |
| `search_tsv` | `tsvector GENERATED ALWAYS AS (...) STORED` | 基于 `content || tool_name` 的全文检索向量 |
| `created_at` | `TIMESTAMPTZ NOT NULL` | 创建时间 |

- 索引：`idx_messages_user_conv_created(user_id, conversation_id, created_at ASC)`、GIN `idx_messages_search_tsv(search_tsv)`。

#### `working_contexts`（L3 当餐工作记忆）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `conversation_id` | `TEXT PRIMARY KEY` | 复合外键 `(user_id, conversation_id) -> conversations(user_id, id) ON DELETE CASCADE` |
| `user_id` | `TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE` | 归属用户 |
| `meal_slot` | `TEXT NOT NULL CHECK (IN ('breakfast','lunch','dinner','snack','unspecified'))` | 当餐餐次 |
| `servings` / `max_prep_minutes` | `INTEGER` | 当餐临时人数与耗时上限 |
| `cravings_json` / `exclusions_json` / `prioritize_ingredients_json` / `candidates_json` | `JSONB NOT NULL` | 想吃方向、临时排除、优先消耗食材、候选/否决菜品 |
| `updated_at` | `TIMESTAMPTZ NOT NULL` | 更新时间 |

- 索引：`idx_working_contexts_user_conv(user_id, conversation_id)`。

#### `context_summaries`（L4 异步滚动压缩摘要）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `id` | `TEXT PRIMARY KEY` | 摘要快照 ID |
| `user_id` / `conversation_id` | `TEXT NOT NULL` | 复合外键 `(user_id, conversation_id) -> conversations(user_id, id) ON DELETE CASCADE` |
| `confirmed_decisions_json` / `rejected_options_json` / `mentioned_facts_json` / `open_questions_json` | `JSONB NOT NULL` | 四段结构化摘要 JSON |
| `covered_until_message_id` | `TEXT NOT NULL` | 覆盖截止消息 ID；配合 `UNIQUE (conversation_id, covered_until_message_id)` 与行锁实现乐观锁防并发覆盖 |
| `seq_no` | `BIGSERIAL NOT NULL` | 递增序号 |
| `embedding` | `vector(1536)` | 预留向量列 |
| `created_at` | `TIMESTAMPTZ NOT NULL` | 生成时间 |

- 索引：`idx_context_summaries_user_conv(user_id, conversation_id, created_at DESC)`。

#### `pending_actions`（Agent 写操作待确认门禁）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `id` | `TEXT PRIMARY KEY` | 待确认动作 ID |
| `user_id` / `conversation_id` | `TEXT NOT NULL` | 复合外键 `(user_id, conversation_id) -> conversations(user_id, id) ON DELETE CASCADE` |
| `action_type` | `TEXT NOT NULL CHECK (IN ('inventory_add','inventory_adjust','inventory_consume','meal_log_record','meal_adopt','profile_update','shopping_list_add'))` | 7 类写操作提案类型 |
| `status` | `TEXT NOT NULL CHECK (IN ('pending','approved','rejected','expired'))` | 审批状态 |
| `title` | `TEXT NOT NULL` | 展示标题 |
| `payload_json` / `result_json` | `JSONB` | 提案参数与执行结果快照 |
| `created_at` / `expires_at` / `decided_at` | `TIMESTAMPTZ` | 创建、过期与审批时间 |

- 索引：`idx_pending_actions_user_conv_status(user_id, conversation_id, status)`、`idx_pending_actions_user_status_expires(user_id, status, expires_at)`。

### 4.4 提醒与审计域（2 张）

#### `reminder_settings`（临期 Webhook 提醒配置，单行表）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `user_id` | `TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE` | 每用户单行主键 |
| `enabled` | `BOOLEAN NOT NULL DEFAULT FALSE` | 是否启用每日提醒 |
| `channel` | `TEXT NOT NULL CHECK (IN ('generic_json','feishu','wecom','bark','ntfy'))` | 推送通道格式 |
| `within_days` / `remind_hour` | `INTEGER NOT NULL` | 提前提醒天数（`1..14`）与整点（`0..23`） |
| `timezone` | `TEXT NOT NULL` | IANA 时区标识 |
| `last_sent_local_date` | `TEXT CHECK (IS NULL OR char_length = 10)` | 最近成功推送本地日期（每日一次幂等锚点） |
| `last_attempt_at` / `last_status` / `last_error` | `TIMESTAMPTZ` / `TEXT` | 最近尝试时间、状态与脱敏错误摘要 |
| `next_retry_at` / `daily_fail_count` | `TIMESTAMPTZ` / `INTEGER NOT NULL DEFAULT 0` | 失败退避（15m/60m）与当日失败计数 |
| `updated_at` | `TIMESTAMPTZ NOT NULL` | 更新时间 |

- 索引：`idx_reminder_settings_due(enabled, next_retry_at)`；凭据独立存于 `user_secrets`。

#### `audit_events`（租户级业务审计日志）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `id` | `TEXT PRIMARY KEY` | 审计事件 ID |
| `user_id` | `TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE` | 归属用户 |
| `event_type` / `actor` / `entity_type` / `entity_id` | `TEXT` | 事件类型、主体与目标实体 |
| `payload_json` | `JSONB NOT NULL` | 经 `redact()` 脱敏的 JSON 载荷 |
| `created_at` | `TIMESTAMPTZ NOT NULL` | 创建时间 |

- 索引：`idx_audit_events_user_created_at(user_id, created_at DESC)`。

## 5. 密文密钥、账号额度、LLM 用量账本、Outbox 与迁移表（7 张）

### `system_secrets` 与 `user_secrets`（AES-256-GCM 信封加密表）

两张表共享信封列结构（`key_id`、`format CHECK (= 'v1:aes-256-gcm')`、`iv`、`tag`、`ciphertext`、`updated_at`），缺失 `AGENTMEAL_SECRETS_MASTER_KEY` 时 Fail-closed 拒绝写入，支持经 `pnpm secrets:rotate` 单事务轮换主密钥：

- `system_secrets`（`id TEXT PRIMARY KEY CHECK (id = 'default')`，AAD = `system_secrets:default`，由 `systemPool` 读写）：存储管理员可选覆盖的 Gateway 厂商池凭据。
- `user_secrets`（`user_id TEXT PRIMARY KEY`，AAD = `user_secrets:<userId>`，启用 `FORCE RLS`）：存储用户临期 Webhook URL、鉴权密钥与飞书签名密钥；清空全部凭据时直接 `DELETE` 整行。

### `credit_accounts`（账号 Token 额度账户）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `user_id` | `TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE` | 归属用户（`agentmeal_tenant` 仅可 `SELECT` 且受 `FORCE RLS`） |
| `balance_credits` | `BIGINT NOT NULL CHECK (>= 0)` | 账户总余额（可用 = `balance_credits - frozen_credits`） |
| `frozen_credits` | `BIGINT NOT NULL CHECK (>= 0)` | 进行中任务预冻结额度（强制 `CHECK (frozen_credits <= balance_credits)`） |
| `total_granted_credits` / `total_consumed_credits` | `BIGINT NOT NULL CHECK (>= 0)` | 累计获赠与累计实扣额度 |
| `updated_at` | `TIMESTAMPTZ NOT NULL` | 更新时间 |

### `credit_ledger`（账号额度不可变流水账本）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `id` | `TEXT PRIMARY KEY` | 流水 ID（`agentmeal_tenant` 仅可 `SELECT` 且受 `FORCE RLS`） |
| `user_id` | `TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE` | 归属用户 |
| `type` | `TEXT NOT NULL CHECK (IN ('initial_grant','freeze','settle','refund','admin_adjust'))` | 流水类型 |
| `amount_credits` / `balance_after` / `frozen_after` | `BIGINT NOT NULL` | 变动值及操作后快照 |
| `reference_type` / `reference_id` / `reason` / `created_by_user_id` | `TEXT` | 关联业务单据（如 `conversation_run` / `receipt_job`）与原因说明 |
| `created_at` | `TIMESTAMPTZ NOT NULL` | 记录时间 |

- 索引：部分唯一索引 `idx_credit_ledger_idempotent(user_id, reference_type, reference_id, type) WHERE reference_type IS NOT NULL AND reference_id IS NOT NULL AND type IN ('freeze','settle','refund')`（防重复冻结/结算/退费）、`idx_credit_ledger_user_created(user_id, created_at DESC)`。

### `llm_usage_ledger`（LLM 网关全量用量与成本账本）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `id` | `TEXT PRIMARY KEY` | 记录 ID（由 `apps/llm-gateway` 写入） |
| `request_id` / `correlation_id` / `trace_id` | `TEXT` | 每次 HTTP 请求 ID、关联 `runId`/`jobId`（聚合多轮 Tool Call）与全链路 `traceId` |
| `user_id` | `TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE` | 归属用户 |
| `operation` | `TEXT NOT NULL CHECK (IN ('chat','vision','summarize','embedding'))` | 操作类型 |
| `provider` / `model` / `fallback_used` | `TEXT` / `TEXT` / `BOOLEAN` | 实际命中的上游厂商、模型与是否触发熔断降级 |
| `input_tokens` / `output_tokens` / `cache_read_tokens` | `INTEGER NOT NULL CHECK (>= 0)` | Token 统计（上游缺失时经估算器兜底） |
| `ttft_ms` / `duration_ms` | `INTEGER` | 首字延迟与总耗时（ms） |
| `cost_usd` / `credits_charged` | `DOUBLE PRECISION` / `BIGINT` | 折算 USD 成本与对应 Credits（`summarize` 固定为 `0`） |
| `status` / `error_code` / `created_at` | `TEXT` / `TEXT` / `TIMESTAMPTZ` | 成功/失败状态与记录时间 |

- 索引：`idx_llm_usage_ledger_correlation(correlation_id)`、`idx_llm_usage_ledger_user_created(user_id, created_at DESC)`。

### `outbox_events`（事务发件箱表）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `id` | `TEXT PRIMARY KEY` | Outbox 事件 ID（`agentmeal_tenant` 仅允许 `INSERT` 绑定自身 `user_id` 的行；`worker-async` 经 `systemPool` 跨租户拉取与更新） |
| `aggregate_type` / `aggregate_id` / `event_type` / `user_id` | `TEXT` | 聚合根类型/ID、事件类型（`context.compaction_requested`、`reminder.expiring_due`）与租户 ID |
| `payload_json` | `JSONB NOT NULL` | 事件载荷 |
| `created_at` / `published_at` / `next_retry_at` | `TIMESTAMPTZ` | 创建、已投递 Kafka 与重试退避时间 |
| `retry_count` / `last_error` | `INTEGER` / `TEXT` | 重试次数与脱敏错误 |

- 索引：部分索引 `idx_outbox_unpublished(created_at ASC) WHERE published_at IS NULL`。

### `schema_migrations`（迁移元表）

记录已执行的 SQL 迁移文件版本（`0001_init`、`0002_rls_policies`）及 `applied_at TIMESTAMPTZ`。

## 6. 数据库级防串户机制总结

1. **PostgreSQL `FORCE ROW LEVEL SECURITY`：** 17 张租户表强制绑定 `current_setting('app.current_user_id', true)`；`agentmeal_tenant` 不具备 `BYPASSRLS`，即使无 `WHERE` 子句的直连查询也会被引擎拦截为 0 行。
2. **非空父子复合外键：** `intake_drafts → receipt_images`、`intake_draft_images → intake_drafts/receipt_images`、`intake_draft_items → intake_drafts`、`messages / working_contexts / context_summaries / pending_actions → conversations` 均使用 `FOREIGN KEY (user_id, parent_id) REFERENCES parent(user_id, id)`。
3. **可空外键跨租户防护触发器（4 个 PL/pgSQL `BEFORE INSERT OR UPDATE` 触发器）：**
   - `trg_intake_drafts_dup_tenant`（校验 `intake_drafts.duplicate_of_draft_id`）
   - `trg_inventory_source_draft_tenant`（校验 `inventory_items.source_draft_id`）
   - `trg_shopping_linked_draft_tenant`（校验 `shopping_list_items.linked_draft_id`）
   - `trg_receipt_job_draft_tenant`（校验 `receipt_jobs.draft_id`）
