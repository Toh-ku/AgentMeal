# 08. 单库 SQLite 数据库结构规范

适用 ADR：[0001](../adr/0001-record-architecture-decisions.md)、[0021](../adr/0021-unify-single-sqlite-database-and-flat-storage.md)、[0022](../adr/0022-encrypted-secret-tables-with-key-rotation.md)、[0023](../adr/0023-sqlite-schema-integrity-query-pushdown-and-async-hasher.md)、[0024](../adr/0024-consistent-backup-restore-and-receipt-storage-governance.md)、[0025](../adr/0025-remove-user-byok-and-use-admin-shared-provider.md)、[0026](../adr/0026-webhook-gateway-boundary-and-lightweight-reminder-sweep.md)。

本规范汇总单一数据库 `<DATA_DIR>/agentmeal.db` 的全部 **23 张表**（控制面 5 表 + 租户业务 15 表 + 密文密钥 2 表 + 迁移元表 1 表）、索引、触发器与运行时约束；权威 DDL 以 `packages/adapters/src/sqlite/migrations.ts` 为准。

## 1. 运行时引擎与通用口径

- **唯一写连接与内置驱动：** 由 `apps/server` 单进程通过 Node.js 内置 `node:sqlite`（`DatabaseSync`）封装为 `SqliteDatabase` 统一持有，启用预编译语句缓存（`prepareCached`）。
- **连接初始化 PRAGMA：**

| PRAGMA | 配置值 | 作用 |
| --- | --- | --- |
| `auto_vacuum` | `INCREMENTAL` | 建库前启用增量空间回收，配合维护巡检 `PRAGMA incremental_vacuum(64)` |
| `journal_mode` | `WAL` | 读写并发与零停机热备（`VACUUM INTO`）基础 |
| `foreign_keys` | `ON` | 强制执行全部单列与复合外键约束 |
| `busy_timeout` | `5000` | 写锁争用时等待最多 5 秒 |
| `synchronous` | `NORMAL` | WAL 模式下兼顾落盘可靠性与写入性能 |
| `temp_store` | `MEMORY` | 排序与临时表驻留内存 |
| `journal_size_limit` | `67108864` | 限制 WAL 文件收缩上限为 `64 MB` |

- **事务与停机行为：** 最外层事务使用 `BEGIN IMMEDIATE` 避免读写升级死锁，嵌套调用自动降级为 `SAVEPOINT sp_<depth>`；关库（`close()`）前依次执行 `PRAGMA optimize;` 与 `PRAGMA wal_checkpoint(TRUNCATE);`。
- **通用字段口径：**
  - **租户标识 `user_id`：** 严格匹配 `^usr_[a-f0-9]{16}$`，所有仓储经 `assertSafeUserId()` 校验。
  - **日历日期列：** `quota_usage_daily.usage_date`、`meal_logs.meal_date`、`reminder_settings.last_sent_local_date` 强制 10 位 `YYYY-MM-DD`（`CHECK (length(...) = 10)`）。
  - **时间戳列：** 其余 `*_at` 列统一归一化为标准 UTC ISO-8601（`...Z`），支持字典序直接比较与索引范围扫描。
  - **布尔列：** 使用 `INTEGER` + `CHECK (col IN (0, 1))`。

## 2. 全库实体关系图（ER Diagram）

```mermaid
erDiagram
  users ||--o{ sessions : owns
  users ||--o{ invite_codes : creates
  users ||--o{ quota_usage_daily : tracks
  users ||--o| user_profiles : has
  users ||--o| reminder_settings : configures
  users ||--o| user_secrets : encrypts
  users ||--o{ receipt_images : uploads
  users ||--o{ intake_drafts : reviews
  users ||--o{ inventory_items : stores
  users ||--o{ shopping_list_items : plans
  users ||--o{ meal_logs : records
  users ||--o{ conversations : chats
  users ||--o{ audit_events : audits

  receipt_images ||--o{ intake_drafts : primary_image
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

> 除上述实体外，全局单行密文表 `system_secrets`、管理员审计表 `admin_audit_events` 与迁移元表 `schema_migrations` 不归属单个租户。

## 3. 控制面表（5 张）

### `users`（账号与配额上限）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `id` | `TEXT PRIMARY KEY` | 用户 ID（`usr_<16位hex>`） |
| `username` | `TEXT NOT NULL UNIQUE COLLATE NOCASE` | 大小写不敏感唯一用户名 |
| `password_hash` | `TEXT NOT NULL` | 异步 `scrypt` + 16 字节随机盐哈希 |
| `role` | `TEXT NOT NULL CHECK (IN ('admin','user'))` | 账号角色 |
| `status` | `TEXT NOT NULL CHECK (IN ('active','disabled'))` | 启用/禁用状态 |
| `daily_chat_quota` | `INTEGER NOT NULL CHECK (>= 0)` | 每日共享对话配额上限 |
| `daily_vision_quota` | `INTEGER NOT NULL CHECK (>= 0)` | 每日共享视觉识别配额上限 |
| `created_at` / `updated_at` | `TEXT NOT NULL` | UTC ISO-8601 时间戳 |

### `sessions`（会话凭证哈希）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `id` | `TEXT PRIMARY KEY` | 会话 ID |
| `user_id` | `TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE` | 归属用户 |
| `token_hash` | `TEXT NOT NULL UNIQUE` | 会话 Cookie 的 SHA-256 哈希（不存明文 Token） |
| `created_at` / `expires_at` | `TEXT NOT NULL` | 创建与过期时间 |
| `revoked_at` | `TEXT` | 显式吊销时间（登出或禁用账号时写入） |

- 索引：`idx_sessions_user_id(user_id)`、`idx_sessions_expires_revoked(expires_at, revoked_at)`。

### `invite_codes`（注册邀请码）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `id` | `TEXT PRIMARY KEY` | 邀请码记录 ID |
| `code` | `TEXT NOT NULL UNIQUE` | 邀请码字符串 |
| `created_by_user_id` | `TEXT NOT NULL REFERENCES users(id)` | 签发管理员 |
| `max_uses` | `INTEGER NOT NULL CHECK (>= 1)` | 最大可用次数 |
| `used_count` | `INTEGER NOT NULL DEFAULT 0 CHECK (>= 0)` | 已使用次数 |
| `expires_at` / `revoked_at` / `note` | `TEXT` | 过期时间、吊销时间与备注 |
| `created_at` | `TEXT NOT NULL` | 创建时间 |

### `quota_usage_daily`（共享配额按日用量）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `user_id` | `TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE` | 复合主键之一 |
| `usage_date` | `TEXT NOT NULL CHECK (length = 10)` | 复合主键之一（配置时区 `YYYY-MM-DD`） |
| `chat_count` | `INTEGER NOT NULL DEFAULT 0 CHECK (>= 0)` | 当日已用对话次数 |
| `vision_count` | `INTEGER NOT NULL DEFAULT 0 CHECK (>= 0)` | 当日已用视觉识别次数 |

- 主键：`PRIMARY KEY (user_id, usage_date)`；索引：`idx_quota_usage_date(usage_date)`（供留存裁剪）。

### `admin_audit_events`（管理面审计日志）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `id` | `TEXT PRIMARY KEY` | 审计事件 ID |
| `event_type` | `TEXT NOT NULL` | 事件类型（如邀请码签发、停用账号、共享模型变更） |
| `actor` | `TEXT NOT NULL CHECK (IN ('user','agent','system'))` | 触发主体 |
| `entity_type` / `entity_id` | `TEXT` | 目标实体类型与 ID |
| `payload_json` | `TEXT NOT NULL` | 经 `redact()` 脱敏的 JSON 载荷 |
| `created_at` | `TEXT NOT NULL` | 创建时间 |

- 索引：`idx_admin_audit_created_at(created_at DESC)`。

## 4. 租户业务表（15 张）

全部 15 张租户业务表均包含 `user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE`（单行表直接作为主键），应用层一律通过 `createTenantRepositories(sqlite, userId)` 作用域工厂访问。

### 4.1 小票与入库草稿域（4 张）

#### `receipt_images`（小票原图元数据）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `id` | `TEXT PRIMARY KEY` | 原图 ID（同时声明 `UNIQUE (user_id, id)` 供子表复合外键引用） |
| `user_id` | `TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE` | 归属用户 |
| `sha256` | `TEXT NOT NULL` | 图片字节 SHA-256（用于同租户疑似重复上传提示） |
| `source_type` | `TEXT NOT NULL CHECK (IN ('receipt_photo','app_order_screenshot'))` | 图片来源类型 |
| `mime_type` | `TEXT NOT NULL CHECK (IN ('image/jpeg','image/png','image/webp'))` | 魔数识别后的真实 MIME |
| `size_bytes` | `INTEGER NOT NULL CHECK (>= 0)` | 原图字节数（参与 `200 MB` 配额统计） |
| `relative_path` | `TEXT NOT NULL` | 相对 `<DATA_DIR>/receipts/` 的扁平路径 `<yyyy-mm>/<id>.<ext>` |
| `created_at` / `purged_at` | `TEXT NOT NULL` / `TEXT` | 上传时间与物理清理标记时间 |

- 索引：`idx_receipt_images_user_sha256(user_id, sha256)`、`idx_receipt_images_user_purged_created(user_id, purged_at, created_at)`、`idx_receipt_images_purged_created(purged_at, created_at)`。

#### `intake_drafts`（入库草稿主表）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `id` | `TEXT PRIMARY KEY` | 草稿 ID（同时声明 `UNIQUE (user_id, id)`） |
| `user_id` | `TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE` | 归属用户 |
| `receipt_image_id` | `TEXT NOT NULL` | 首图 ID；复合外键 `(user_id, receipt_image_id) -> receipt_images(user_id, id) ON DELETE CASCADE` |
| `status` | `TEXT NOT NULL CHECK (IN ('pending_review','confirmed','cancelled','failed'))` | 草稿生命周期状态 |
| `duplicate_of_draft_id` | `TEXT REFERENCES intake_drafts(id) ON DELETE SET NULL` | 疑似重复草稿 ID（由租户触发器强制同 `user_id`） |
| `cache_hit` | `INTEGER NOT NULL DEFAULT 0 CHECK (cache_hit IN (0, 1))` | 是否命中同租户历史可复用草稿缓存（迁移 `0004_receipt_pipeline_metadata` 新增） |
| `pipeline_summary_json` | `TEXT` | 脱敏 `ReceiptPipelineSummary` JSON 摘要（迁移 `0004_receipt_pipeline_metadata` 新增） |
| `purchased_at` / `error_summary` | `TEXT` | 识别出的购买时间 / 脱敏失败摘要 |
| `created_at` / `updated_at` / `confirmed_at` | `TEXT NOT NULL` / `TEXT` | 创建、更新与确认入库时间 |

- 索引：`idx_intake_drafts_user_receipt(user_id, receipt_image_id, created_at DESC)`、`idx_intake_drafts_user_status(user_id, status)`。

#### `intake_draft_images`（草稿与多图关联表）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `user_id` | `TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE` | 复合主键与复合外键前缀 |
| `draft_id` | `TEXT NOT NULL` | 复合外键 `(user_id, draft_id) -> intake_drafts(user_id, id) ON DELETE CASCADE` |
| `receipt_image_id` | `TEXT NOT NULL` | 复合外键 `(user_id, receipt_image_id) -> receipt_images(user_id, id) ON DELETE CASCADE` |
| `sort_order` | `INTEGER NOT NULL` | 多图合并顺序（`0..3`） |

- 主键：`PRIMARY KEY (user_id, draft_id, receipt_image_id)`；索引：`idx_intake_draft_images_user_receipt(user_id, receipt_image_id)`。

#### `intake_draft_items`（草稿识别条目明细）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `id` | `TEXT PRIMARY KEY` | 草稿条目 ID |
| `user_id` / `draft_id` | `TEXT NOT NULL` | 复合外键 `(user_id, draft_id) -> intake_drafts(user_id, id) ON DELETE CASCADE` |
| `sort_order` | `INTEGER NOT NULL` | 条目顺序 |
| `raw_text` / `name` / `category` | `TEXT NOT NULL` | 脱敏小票原文、标准食材名、分类 |
| `canonical_name` | `TEXT` | 经共享食材归一化器计算的标准化食材名（迁移 `0004_receipt_pipeline_metadata` 新增） |
| `quantity` / `unit` | `REAL NOT NULL CHECK (>= 0)` / `TEXT NOT NULL` | 数量与单位 |
| `location` | `TEXT NOT NULL CHECK (IN ('fridge','freezer','pantry'))` | 建议存储位置 |
| `expires_at` | `TEXT` | 预估过期时间 |
| `confidence` | `REAL NOT NULL` | VLM 置信度（`0..1`） |
| `selected` / `is_food` | `INTEGER NOT NULL CHECK (IN (0, 1))` | 是否勾选入库 / 是否食品项 |
| `allergen_warnings_json` / `operator_notes_json` | `TEXT` | 草稿阶段命中的过敏原预警 JSON 数组与算子处理溯源备注 JSON 数组（迁移 `0004_receipt_pipeline_metadata` 新增） |

- 索引：`idx_intake_draft_items_user_draft(user_id, draft_id, sort_order)`。

### 4.2 库存、采购与餐史域（4 张）

#### `inventory_items`（食材库存批次表）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `id` | `TEXT PRIMARY KEY` | 库存条目 ID（按购买批次独立存储） |
| `user_id` | `TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE` | 归属用户 |
| `name` / `category` | `TEXT NOT NULL` | 食材名与分类 |
| `quantity` / `unit` | `REAL NOT NULL CHECK (>= 0)` / `TEXT NOT NULL` | 剩余数量与单位 |
| `location` | `TEXT NOT NULL CHECK (IN ('fridge','freezer','pantry'))` | 存储位置 |
| `purchased_at` / `expires_at` | `TEXT NOT NULL` / `TEXT` | 购买时间与过期时间（FEFO 排序依据） |
| `source_draft_id` | `TEXT REFERENCES intake_drafts(id) ON DELETE SET NULL` | 来源小票草稿（由租户触发器强制同 `user_id`） |
| `status` | `TEXT NOT NULL CHECK (IN ('active','low','consumed','discarded'))` | 在库/偏少/已用完/已丢弃 |
| `notes` | `TEXT` | 可选备注 |
| `created_at` / `updated_at` | `TEXT NOT NULL` | 创建与更新时间 |

- 索引：`idx_inventory_user_status_expires(user_id, status, expires_at)`、`idx_inventory_user_source_draft(user_id, source_draft_id)`。

#### `shopping_list_items`（采购待买清单）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `id` | `TEXT PRIMARY KEY` | 清单项 ID |
| `user_id` | `TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE` | 归属用户 |
| `name` / `normalized_name` / `category` | `TEXT NOT NULL` | 展示名、标准化匹配名、分类 |
| `quantity` / `unit` | `REAL CHECK (IS NULL OR > 0)` / `TEXT` | 可选计划采购量与单位 |
| `status` | `TEXT NOT NULL CHECK (IN ('pending','purchased','cancelled'))` | 待买/已购核销/取消 |
| `source` | `TEXT NOT NULL CHECK (IN ('manual','agent_proposal','low_stock'))` | 加入来源 |
| `notes` | `TEXT` | 可选备注 |
| `linked_draft_id` | `TEXT REFERENCES intake_drafts(id) ON DELETE SET NULL` | 自动核销来源草稿（由租户触发器强制同 `user_id`） |
| `created_at` / `updated_at` / `purchased_at` | `TEXT NOT NULL` / `TEXT` | 创建、更新与核销时间 |

- 索引：部分唯一索引 `idx_shopping_pending_unique(user_id, normalized_name) WHERE status = 'pending'`（防止重复待买）、`idx_shopping_list_user_status_updated(user_id, status, updated_at DESC)`、`idx_shopping_list_user_linked_draft(user_id, linked_draft_id)`。

#### `user_profiles`（用户长期饮食画像，单行表）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `user_id` | `TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE` | 每用户单行主键 |
| `allergens_json` / `dislikes_json` / `tastes_json` | `TEXT NOT NULL` | 过敏原（安全硬拦截依据）、忌口与口味 JSON 数组 |
| `default_servings` | `INTEGER NOT NULL CHECK (>= 1)` | 默认就餐人数 |
| `appliances_json` / `pantry_staples_json` | `TEXT NOT NULL` | 厨具列表与常备调料 JSON 数组 |
| `default_max_prep_minutes` | `INTEGER` | 默认可接受做饭耗时上限（分钟） |
| `onboarding_completed_at` | `TEXT` | 首次三步新手引导完成时间 |
| `updated_at` | `TEXT NOT NULL` | 更新时间 |

#### `meal_logs`（历史餐食记录）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `id` | `TEXT PRIMARY KEY` | 餐食记录 ID |
| `user_id` | `TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE` | 归属用户 |
| `meal_date` | `TEXT NOT NULL CHECK (length = 10)` | 就餐日期（`YYYY-MM-DD`） |
| `meal_slot` | `TEXT NOT NULL CHECK (IN ('breakfast','lunch','dinner','snack','unspecified'))` | 餐次 |
| `title` | `TEXT NOT NULL` | 菜名/餐食标题 |
| `used_items_json` | `TEXT NOT NULL` | 使用食材清单 JSON |
| `notes` | `TEXT` | 可选评价与备注 |
| `created_at` | `TEXT NOT NULL` | 创建时间 |

- 索引：`idx_meal_logs_user_date(user_id, meal_date DESC, created_at DESC)`。

### 4.3 对话、上下文与门禁域（5 张）

#### `conversations`（对话会话）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `id` | `TEXT PRIMARY KEY` | 会话 ID（同时声明 `UNIQUE (user_id, id)` 供子表复合外键引用） |
| `user_id` | `TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE` | 归属用户 |
| `title` | `TEXT NOT NULL` | 会话标题 |
| `archived_at` | `TEXT` | 归档时间（`NULL` 表示活跃） |
| `created_at` / `updated_at` | `TEXT NOT NULL` | 创建与最近活跃时间 |

- 索引：`idx_conversations_user_archived_updated(user_id, archived_at, updated_at DESC)`。

#### `messages`（会话消息流水）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `id` | `TEXT PRIMARY KEY` | 消息 ID |
| `user_id` / `conversation_id` | `TEXT NOT NULL` | 复合外键 `(user_id, conversation_id) -> conversations(user_id, id) ON DELETE CASCADE` |
| `role` | `TEXT NOT NULL CHECK (IN ('user','assistant','tool','system_note'))` | 消息角色 |
| `content` | `TEXT NOT NULL` | 文本或序列化内容 |
| `tool_name` / `tool_call_id` / `metadata_json` | `TEXT` | 工具调用元信息 |
| `created_at` | `TEXT NOT NULL` | 创建时间 |

- 索引：`idx_messages_user_conv_created(user_id, conversation_id, created_at ASC)`。

#### `working_contexts`（L3 当餐工作记忆）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `conversation_id` | `TEXT PRIMARY KEY` | 与会话 1:1 对应；复合外键 `(user_id, conversation_id) -> conversations(user_id, id) ON DELETE CASCADE` |
| `user_id` | `TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE` | 归属用户 |
| `meal_slot` | `TEXT NOT NULL CHECK (IN ('breakfast','lunch','dinner','snack','unspecified'))` | 当餐餐次 |
| `servings` / `max_prep_minutes` | `INTEGER` | 当餐临时人数与耗时上限 |
| `cravings_json` / `exclusions_json` / `prioritize_ingredients_json` / `candidates_json` | `TEXT NOT NULL` | 想吃方向、临时排除、优先消耗食材、候选/否决菜品 JSON |
| `updated_at` | `TEXT NOT NULL` | 更新时间 |

- 索引：`idx_working_contexts_user_conv(user_id, conversation_id)`。

#### `context_summaries`（L4 滚动压缩摘要）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `id` | `TEXT PRIMARY KEY` | 摘要快照 ID |
| `user_id` / `conversation_id` | `TEXT NOT NULL` | 复合外键 `(user_id, conversation_id) -> conversations(user_id, id) ON DELETE CASCADE` |
| `confirmed_decisions_json` / `rejected_options_json` / `mentioned_facts_json` / `open_questions_json` | `TEXT NOT NULL` | 四段结构化摘要 JSON |
| `covered_until_message_id` | `TEXT NOT NULL` | 覆盖截止消息 ID（滑动窗口切分锚点） |
| `created_at` | `TEXT NOT NULL` | 生成时间 |

- 索引：`idx_context_summaries_user_conv(user_id, conversation_id, created_at DESC)`。

#### `pending_actions`（Agent 写操作待确认门禁）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `id` | `TEXT PRIMARY KEY` | 待确认动作 ID |
| `user_id` / `conversation_id` | `TEXT NOT NULL` | 复合外键 `(user_id, conversation_id) -> conversations(user_id, id) ON DELETE CASCADE` |
| `action_type` | `TEXT NOT NULL CHECK (IN ('inventory_add','inventory_adjust','inventory_consume','meal_log_record','meal_adopt','profile_update','shopping_list_add'))` | 7 类写操作提案类型 |
| `status` | `TEXT NOT NULL CHECK (IN ('pending','approved','rejected','expired'))` | 审批状态 |
| `title` / `payload_json` / `result_json` | `TEXT NOT NULL` / `TEXT` | 展示标题、提案参数与执行结果快照 |
| `created_at` / `expires_at` / `decided_at` | `TEXT NOT NULL` / `TEXT` | 创建、过期与审批时间 |

- 索引：`idx_pending_actions_user_conv_status(user_id, conversation_id, status)`、`idx_pending_actions_user_status_expires(user_id, status, expires_at)`。

### 4.4 提醒与审计域（2 张）

#### `reminder_settings`（临期 Webhook 提醒配置，单行表）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `user_id` | `TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE` | 每用户单行主键 |
| `enabled` | `INTEGER NOT NULL DEFAULT 0 CHECK (IN (0, 1))` | 是否启用每日提醒 |
| `channel` | `TEXT NOT NULL CHECK (IN ('generic_json','feishu','wecom','bark','ntfy'))` | 推送通道格式 |
| `within_days` | `INTEGER NOT NULL CHECK (BETWEEN 1 AND 14)` | 提前提醒天数 |
| `remind_hour` | `INTEGER NOT NULL CHECK (BETWEEN 0 AND 23)` | 目标时区每日提醒整点 |
| `timezone` | `TEXT NOT NULL` | IANA 时区标识 |
| `last_sent_local_date` | `TEXT CHECK (IS NULL OR length = 10)` | 最近成功推送的本地日期（每日一次幂等锚点） |
| `last_attempt_at` / `last_status` / `last_error` | `TEXT` / `CHECK (IN ('never','sent','failed','skipped_empty'))` | 最近尝试时间、投递状态与脱敏错误摘要 |
| `next_retry_at` / `daily_fail_count` | `TEXT` / `INTEGER NOT NULL DEFAULT 0 CHECK (>= 0)` | 失败指数退避（15m/60m）与当日失败计数（上限 3） |
| `updated_at` | `TEXT NOT NULL` | 更新时间 |

- 索引：`idx_reminder_settings_due(enabled, next_retry_at)`（迁移 `0003_reminder_sweep_index`）；凭据独立存于 `user_secrets`，详见 [06-webhook-reminders.md](06-webhook-reminders.md)。

#### `audit_events`（租户级业务审计日志）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `id` | `TEXT PRIMARY KEY` | 审计事件 ID |
| `user_id` | `TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE` | 归属用户 |
| `event_type` | `TEXT NOT NULL` | 业务事件类型（入库、确认、过敏原拦截、压缩、提醒等） |
| `actor` | `TEXT NOT NULL CHECK (IN ('user','agent','system'))` | 操作主体 |
| `entity_type` / `entity_id` | `TEXT` | 目标实体类型与 ID |
| `payload_json` | `TEXT NOT NULL` | 经 `redact()` 脱敏的 JSON 载荷 |
| `created_at` | `TEXT NOT NULL` | 创建时间 |

- 索引：`idx_audit_events_user_created_at(user_id, created_at DESC)`。

## 5. 密文密钥表与迁移元表（3 张）

### `system_secrets` 与 `user_secrets`（AES-256-GCM 信封加密表）

两张表共享相同的信封结构，**严禁明文降级写入**（缺失 `AGENTMEAL_SECRETS_MASTER_KEY` 时 Fail-closed 拒绝写入），支持通过 `pnpm secrets:rotate` 在单事务内轮换重加密：

| 表名 | 主键与 AAD 绑定 | 存放内容 | 共有密文列 |
| --- | --- | --- | --- |
| `system_secrets` | `id TEXT PRIMARY KEY CHECK (id = 'default')`；AAD = `system_secrets:default` | 管理员共享模型 Provider 配置（对话/视觉 API Key、Base URL 与模型名） | `key_id`、`format CHECK (= 'v1:aes-256-gcm')`、`iv`、`tag`、`ciphertext`、`updated_at` |
| `user_secrets` | `user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE`；AAD = `user_secrets:<userId>` | 用户可选临期 Webhook 的 `{ webhookUrl, authSecret, signingSecret, updatedAt }`；三字段均清空时直接 `DELETE` 该行 | 同上 |

### `schema_migrations`（统一迁移记录表）

| 列名 | 类型与约束 | 说明 |
| --- | --- | --- |
| `version` | `TEXT PRIMARY KEY` | 已应用的迁移版本号 |
| `applied_at` | `TEXT NOT NULL` | 应用时间（UTC ISO-8601） |

当前已冻结迁移序列：
1. `0001_unified_schema`：创建控制面 5 表 + 租户业务 15 表 + 全部索引与 6 个跨租户防护触发器。
2. `0002_encrypted_secret_tables`：创建 `system_secrets` 与 `user_secrets`。
3. `0003_reminder_sweep_index`：将 `idx_reminder_settings_due` 调整为 `(enabled, next_retry_at)`。
4. `0004_receipt_pipeline_metadata`：为 `intake_drafts` 新增 `cache_hit` 与 `pipeline_summary_json` 列，为 `intake_draft_items` 新增 `canonical_name`、`allergen_warnings_json` 与 `operator_notes_json` 列。

## 6. 数据库级防串户机制

除应用层强制经 `createTenantRepositories(sqlite, userId)` 拼接 `WHERE user_id = ?` 外，数据库层本身也提供硬防线：

- **非空父子关系 → 复合外键：** `intake_drafts → receipt_images`、`intake_draft_images → intake_drafts/receipt_images`、`intake_draft_items → intake_drafts`、`messages / working_contexts / context_summaries / pending_actions → conversations` 均使用 `FOREIGN KEY (user_id, parent_id) REFERENCES parent(user_id, id)`，从数据库引擎层杜绝跨租户挂载子记录。
- **可空弱引用 → 6 个 `BEFORE INSERT / BEFORE UPDATE` 触发器：** 因 SQLite 复合外键在引用列为 `NULL` 时不校验匹配性（且 `ON DELETE SET NULL` 不能只置空复合键的半边），以下 3 处可空外键额外通过触发器阻断跨租户引用：
  - `trg_intake_drafts_dup_tenant_insert` / `trg_intake_drafts_dup_tenant_update`（校验 `intake_drafts.duplicate_of_draft_id`）
  - `trg_inventory_source_draft_tenant_insert` / `trg_inventory_source_draft_tenant_update`（校验 `inventory_items.source_draft_id`）
  - `trg_shopping_linked_draft_tenant_insert` / `trg_shopping_linked_draft_tenant_update`（校验 `shopping_list_items.linked_draft_id`）

## 7. 生命周期维护与热备契约

- **5 分钟后台维护巡检（`apps/server`）：** 清理过期/已吊销 `sessions`、批量翻转过期 `pending_actions` 为 `expired`、按 `AGENTMEAL_RECEIPT_RETENTION_DAYS` 清理超期原图及 24 小时孤儿 `receipt_images`、触发临期 Webhook 巡检、按 `AGENTMEAL_AUDIT_RETENTION_DAYS`（默认 `180` 天）裁剪 `audit_events` / `admin_audit_events` / `quota_usage_daily`，并在删除记录后调用 `PRAGMA incremental_vacuum(64)`。
- **一致性热备与恢复（`pnpm backup` / `pnpm restore`）：** 热备对在线 WAL 库执行单次 `VACUUM INTO` 生成完整一致性快照（包含全部 23 张表），按库内未清理 `receipt_images` 清单归档原图并计算 SHA-256 清单；恢复前强制校验清单、SQLite `PRAGMA integrity_check` 与原图完整性，详见 [ADR 0024](../adr/0024-consistent-backup-restore-and-receipt-storage-governance.md)。
