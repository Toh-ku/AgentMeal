# Plan 013: 落地单一 SQLite 数据库、扁平化附件存储与约束/查询/认证加固（M11 / Phase 1）

> **执行者须知：** 严格按步骤顺序执行本计划。每完成一步都必须运行对应的 **Verify** 命令并比对预期结果。一旦触发任何 **STOP 条件**，立即停下并向维护者汇报，不要擅自发挥。全部完成后，在 [plans/README.md](README.md) 更新本计划状态。

> **漂移检查（Drift check，执行前必跑）：**
> `git diff --stat 0f8c3f8..HEAD -- packages/protocol packages/core packages/adapters packages/fakes apps/server`
> 如果上述路径已发生变化，导致下方「当前状态」不再准确，立即 **STOP**。

## 基本信息

- 里程碑：M11（v0.5.0 单库重构与存储治理 — Phase 1）
- 规模：L
- 风险：HIGH（涉及数据存储拓扑变更、全部 SQLite 表重构、移除 `TenantRuntimePool`、多租户隔离边界切换与 `PasswordHasher` 异步化）
- 依赖：[ADR 0021](../adr/0021-unify-single-sqlite-database-and-flat-storage.md)（已 `Accepted`）、[ADR 0023](../adr/0023-sqlite-schema-integrity-query-pushdown-and-async-hasher.md)（已 `Accepted`）、基线 `0.5.0`
- 规划基准：`0f8c3f8`, 2026-12-13

## 为什么做这件事

完成本计划后，AgentMeal 将彻底告别按用户拆分子目录与多库的碎片化结构，落地单一 `<DATA_DIR>/agentmeal.db` + 扁平化 `<DATA_DIR>/receipts/<yyyy-mm>/` 存储架构，并一次性修复单库 SQLite 场景下的关键正确性、性能与并发阻塞缺陷：

1. **存储拓扑统一（[ADR 0021](../adr/0021-unify-single-sqlite-database-and-flat-storage.md)）：** 合并控制面 5 表与租户业务 15 表至单一 `agentmeal.db`，移除 `TenantRuntimePool` 消除 LRU 缓存抖动、句柄无界增长与 5 分钟全量唤醒风暴；通过复合外键 `(user_id, parent_id)` + 作用域仓储工厂 `createTenantRepositories(sqlite, userId)` + 全表越权契约/E2E 测试守住多租户隔离防线。
2. **质量、性能与非阻塞加固（[ADR 0023](../adr/0023-sqlite-schema-integrity-query-pushdown-and-async-hasher.md)）：** 补齐枚举 `CHECK`、采购清单部分唯一索引、`YYYY-MM-DD`/UTC ISO 日期归一化与 PRAGMA 调优；下推 `listExpiring()`、`getReceiptStorageStats()`、`listMessages()` 与临期提醒筛选（含失败退避与防 Lost Update）；修复 `PendingActionService.decide()` 回滚吞掉过期状态和 `allergen.blocked` 审计的 Bug；将 `PasswordHasher` 异步化（`crypto.scrypt` + 恒定时间防用户名枚举）。

实现覆盖 [02-architecture.md](../spec/02-architecture.md)、[03-security.md](../spec/03-security.md) 与 [04-delivery.md](../spec/04-delivery.md)。

## 当前状态

基于 `0f8c3f8` 实测仓库现状：

- 控制面数据库位于 `packages/adapters/src/sqlite/control-database.ts` 与 `control-repositories.ts`（管理 `<DATA_DIR>/control.db`，迁移表主键 `id`）；租户数据库位于 `packages/adapters/src/sqlite/database.ts`、`migrations.ts`、`repositories.ts`、`agent-repositories.ts`、`shopping-reminder-repositories.ts`（管理 `<DATA_DIR>/users/<userId>/agentmeal.db`，迁移表主键 `version`，不含 `user_id` 列）。
- `apps/server/src/tenant-pool.ts` 持有 `TenantRuntimePool`（按 `userId` 懒加载并 LRU 缓存 20 个租户连接），`FilesystemTenantStorageInspector` 同步递归扫描 `users/<userId>/` 目录并逐个读取 `secrets.json`。
- `packages/core/src/ports/index.ts` 中 `PasswordHasher` 为同步接口；`packages/adapters/src/security/scrypt-hasher.ts` 使用 `crypto.scryptSync`；`packages/core/src/auth/auth-service.ts` 在用户不存在时短路跳过哈希校验。
- `packages/core/src/pending-action/pending-action-service.ts` 的 `decide()` 将过期标定与 `assertAllergenSafe()` 置于 `tx.runInTransaction()` 内，抛出错误后触发 `ROLLBACK` 导致状态与审计丢失。
- `packages/core/src/inventory/inventory-service.ts` 的 `listExpiring()` 调用 `repo.list({})` 全表捞取过滤；`packages/core/src/intake/intake-service.ts` 的 `getReceiptStorageStats()` 与 `purgeReceiptImages()` 对每张图循环查草稿形成 3N+1 查询；`packages/core/src/reminder/reminder-service.ts` 无失败退避字段且异步发信后整行覆盖配置存在 Lost Update。
- 密钥存储暂在本计划中保持兼容过渡（计划 014 再统一替换为密文密钥表），但新单库中先预留平滑接入点，不在本计划中强行修改 `secrets.json` 路径以免破坏单一职责边界。

## 范围边界

**范围内（In scope）：**

- `packages/core`：
  - 将 `PasswordHasher` 契约改为异步 `Promise`（`AuthService` 对应方法 `bootstrapAdmin` / `registerWithInvite` / `login` / `ensureEnvAdmin` 改为 `async`，并在用户不存在时对内置哑哈希执行等成本校验）；
  - 扩展仓储端口支持单库下推查询：
    - `InventoryRepository.listExpiring(...)`（SQL 过滤 + 排序 + 限条）；
    - `IntakeDraftRepository.getReceiptStorageStats()` 与 `listPurgeableReceiptImages(...)`（单 SQL 联查/聚合消除 3N+1）；
    - `ConversationRepository.listMessagesAfter(conversationId, afterMessageId)` 或按游标增量窗口读取；
    - `ShoppingListRepository.findPendingByNormalizedName(normalizedName)`（走部分唯一索引）；
    - `ReminderSettingsRepository` 增量更新推送状态方法（`recordDeliveryOutcome(...)` 避免覆写用户并发修改的配置）与跨租户待提醒筛选端口；
    - `ControlRepository` 新增按 `user_id` 聚合原图体积统计的只读查询（替代递归扫盘）；
  - 修复 `PendingActionService.decide()`：在事务外或先提交过期状态 / `allergen.blocked` 审计再抛 `CONFLICT` / `ALLERGEN_BLOCKED`；补齐 `InventoryService` / `MealLogService` / `ProfileService` / `ShoppingListService` / `AuthService` / `AdminService` 的“主表写 + 审计写”同事务包裹；
  - 统一日历日期（`YYYY-MM-DD`）与 UTC ISO-8601（`...Z`）格式归一化函数并接入 `MealLogService` / `InventoryService` / `IntakeService`；
  - `ReminderService` 增加失败指数退避（如 15m → 60m → 当日停止，每日上限 3 次）与防 Lost Update 状态写回。
- `packages/adapters`：
  - 合并 `ControlDatabase` 与 `SqliteDatabase` 为单一 `SqliteDatabase`（`<DATA_DIR>/agentmeal.db`），补齐全部 PRAGMA（`WAL`、`foreign_keys = ON`、`busy_timeout = 5000`、`synchronous = NORMAL`、`temp_store = MEMORY`、`journal_size_limit = 67108864`、`auto_vacuum = INCREMENTAL`），关库前执行 `PRAGMA optimize` 与 `PRAGMA wal_checkpoint(TRUNCATE)`，修复 `runInTransaction()` 在 `BEGIN IMMEDIATE` 失败时的深度错乱与 `ROLLBACK` 异常兜底；
  - 重写统一初始迁移 `0001_unified_schema`（合并控制面 5 表 + 租户业务 15 表 + 统一 `schema_migrations`，全部 15 张租户表带 `user_id`、父子复合外键 `(user_id, parent_id)`、枚举 `CHECK`、采购清单部分唯一索引、`user_profiles` / `reminder_settings` 改 `user_id PRIMARY KEY`、日期格式 `CHECK`、全套 `user_id` 前缀索引与退避字段）；
  - 实现 `createTenantRepositories(sqlite, userId)` 作用域工厂与 `PreparedStatement` 缓存、容错 JSON 解析、全部查询下推实现；
  - 将 `LocalImageStore` 改为扁平目录 `<DATA_DIR>/receipts/<yyyy-mm>/<id>.<ext>`；
  - 将 `ScryptPasswordHasher` 升级为异步 `crypto.scrypt`。
- `packages/fakes`：适配异步 `PasswordHasher` 与新增下推仓储方法，提供支持多租户 `userId` 作用域隔离的内存仓储实现。
- `apps/server`：
  - 移除 `apps/server/src/tenant-pool.ts` 中的 `TenantRuntimePool` 与 `FilesystemTenantStorageInspector`，改为全局单一 `SqliteDatabase` + 轻量化按请求作用域工厂（`createTenantScope(userId)`），共享全局 `AgentService` 并发锁表（按 `${userId}:${conversationId}` 隔离）与单一 `LocalImageStore`；
  - 更新 `runMaintenanceSweep()` 改用单条 SQL 筛选到期提醒租户、超期小票租户、清理过期会话并加重入锁与停机等待保护；
  - 适配 `AuthService` 异步登录/注册路由；
  - 同步更新既有测试（含 `apps/server/test/`、`packages/adapters/test/`、`packages/core/test/`、`tests/e2e/`），新增全表跨租户越权契约/E2E 测试与单库加固测试。

**范围外（Out of scope）：**

- 不在本计划中替换 `FileSecretStore` 或新增 `system_secrets` / `user_secrets` 密文表（留待 [Plan 014](014-encrypted-secret-tables-and-master-key-rotation.md) 专注处理 ADR 0022；本计划过渡期按 `userId` 继续复用 `FileSecretStore` 位于 `<DATA_DIR>/secrets/<userId>.json` 或兼容旧路径直至 Plan 014 彻底移除）。
- 不在本计划中重写 `scripts/backup-data.mjs`、`scripts/restore-data.mjs`、孤儿原图清理、单租户原图配额或存量 v0.4 数据迁移脚本（留待 [Plan 015](015-consistent-backup-restore-orphan-cleanup-and-legacy-migration.md) 落地 ADR 0024 与迁移闭环）。
- 不修改前端 `apps/web` 既有 API 契约与界面交互（前端对后端合库完全透明）。

## 常用命令

```bash
# 依赖边界、文档治理与类型检查
pnpm check:docs
pnpm check:deps
pnpm typecheck

# 局部与全量单元测试 / 后端 E2E
pnpm exec vitest run packages/core packages/adapters packages/fakes apps/server
pnpm exec vitest run tests/e2e/multi-user-isolation.test.ts tests/e2e/production-hardening.test.ts
pnpm test

# 前端构建与 Playwright E2E
pnpm build:web
pnpm test:e2e:web

# 全量验收
pnpm verify:all
```

## 实施步骤

### Step 1: 异步化 `PasswordHasher` 并补齐恒定时间登录校验

- 修改 `packages/core/src/ports/index.ts`：`PasswordHasher.hash(password: string): Promise<string>` 与 `verify(password: string, storedHash: string): Promise<boolean>`。
- 修改 `packages/adapters/src/security/scrypt-hasher.ts`：改用 `util.promisify(crypto.scrypt)` 在线程池异步执行，避免阻塞事件循环。
- 修改 `packages/core/src/auth/auth-service.ts`：`bootstrapAdmin`、`ensureEnvAdmin`、`registerWithInvite`、`login` 改为 `async`；在 `login()` 中预生成/缓存内置哑 scrypt 哈希，当用户不存在时同样执行 `await hasher.verify(password, DUMMY_HASH)` 消除用户名枚举时序差；将 `login` 签发会话与写 `auth.login_succeeded` 审计纳入同一事务。
- 同步更新 `packages/fakes/src/control-fakes.ts`（或测试用 hasher）、`packages/core/test/auth-and-quota.test.ts` 与 `apps/server/src/app.ts` / `main.ts` 调用点。

**Verify:** `pnpm typecheck` 与 `pnpm exec vitest run packages/core/test/auth-and-quota.test.ts` → 全部通过。

### Step 2: 修复 `packages/core` 事务边界、日期归一化、查询下推端口与提醒退避

- 在 `packages/core/src/ports/index.ts` 新增/精化下推端口与状态更新方法：
  - `InventoryRepository.listExpiring(params: { maxExpiresAtIso: string; includeExpired: boolean; minExpiresAtIso?: string; limit: number }): InventoryItem[]`；
  - `IntakeDraftRepository.getReceiptStorageStats(): ReceiptStorageStats` 与 `listPurgeableReceiptImages(params: { olderThanIso?: string; includeFailed: boolean; includeCancelled: boolean }): ReceiptImage[]`；
  - `ConversationRepository.listMessagesAfter(conversationId: string, afterMessageId: string | null): Message[]`；
  - `ShoppingListRepository.findPendingByNormalizedName(normalizedName: string): ShoppingListItem | null`；
  - `ReminderSettingsRepository.recordDeliveryOutcome(patch: { lastSentLocalDate?: string; lastAttemptAt: string; lastStatus: ReminderDeliveryStatus; lastError: string | null; nextRetryAt: string | null; dailyFailCount: number; updatedAt: string }): ReminderSettings`；
  - `ControlRepository` 新增 `listDueReminderUserIds(nowIso: string)`、`listReceiptStorageBytesByUser(): Map<string, number>` 等跨租户只读摘要方法。
- 修复 `packages/core/src/pending-action/pending-action-service.ts`：
  - `decide()` 在检测过期或命中过敏原时，先于独立事务提交 `status = "expired"` 或 `allergen.blocked` 审计记录，提交成功后再抛出 `CONFLICT` / `ALLERGEN_BLOCKED`，确保状态与审计永不被主事务 `ROLLBACK` 吞掉。
- 为 `InventoryService`、`MealLogService`、`ProfileService`、`ShoppingListService`、`AdminService` 注入 `TransactionManager`（或合并写入边界），将「主表写入 + 审计写入」包裹在同一原子事务中。
- 统一日期口径：
  - `MealLogService` 将 `mealDate` 强制归一化为 10 位 `YYYY-MM-DD`，`listRecent({ days })` 按 `YYYY-MM-DD` 边界字符串查询，根治字典序漏查；
  - `InventoryService` 与 `IntakeService` 入库前将 `purchasedAt` / `expiresAt` 归一化为标准 UTC ISO-8601（`...Z`），并用本地/配置时区日期口径校准临期天数边界；
  - `InventoryService.listExpiring()` 与 `IntakeService.getReceiptStorageStats()` / `purgeReceiptImages()` 与 `ShoppingListService.add()` 全部切换调用下推端口，消灭全表内存过滤与 3N+1；
  - `ReminderService` 在 `runScheduledCheck()` 引入失败指数退避（第 1 次失败 +15 分钟、第 2 次 +60 分钟、第 3 次当日停止）并改用 `recordDeliveryOutcome()` 局部更新送达字段，消除并发修改配置时的 Lost Update。
- 同步更新 `packages/fakes/src/` 与 `packages/core/test/`（新增事务不回滚审计、餐史日期边界、提醒退避与防 Lost Update 单测）。

**Verify:** `pnpm check:deps`、`pnpm typecheck` 与 `pnpm exec vitest run packages/core packages/fakes` → 零依赖违规且全部通过。

### Step 3: 构建单一 `SqliteDatabase`、统一 21 表 Schema、作用域仓储工厂与 PRAGMA 调优

- 重构 `packages/adapters/src/sqlite/database.ts`（吸收并移除旧 `control-database.ts`）：
  - 管理唯一 `<DATA_DIR>/agentmeal.db`；初始化开启 `PRAGMA journal_mode = WAL;`、`PRAGMA foreign_keys = ON;`、`PRAGMA busy_timeout = 5000;`、`PRAGMA synchronous = NORMAL;`、`PRAGMA temp_store = MEMORY;`、`PRAGMA journal_size_limit = 67108864;`、`PRAGMA auto_vacuum = INCREMENTAL;`；
  - 修复 `runInTransaction()`：先执行 `BEGIN IMMEDIATE` / `SAVEPOINT` 成功后再 `txDepth += 1`，`catch` 内对 `ROLLBACK` 加防御捕获避免覆盖原始异常；
  - `close()` 前安全执行 `PRAGMA optimize;` 与 `PRAGMA wal_checkpoint(TRUNCATE);`；新增 `runIncrementalVacuum(pages?: number)` 供低频维护调用。
- 重写 `packages/adapters/src/sqlite/migrations.ts` 为统一单库迁移 `0001_unified_schema`：
  - 统一 `schema_migrations(version TEXT PRIMARY KEY, applied_at TEXT NOT NULL)`；
  - 控制面 5 表（`users`、`sessions`、`invite_codes`、`quota_usage_daily`、`admin_audit_events`），补齐 `sessions(expires_at, revoked_at)` 索引与 `usage_date` 10 位日期 `CHECK`；
  - 租户业务 15 表全部增加 `user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE`：
    - 父表 `receipt_images`、`intake_drafts`、`conversations` 建 `UNIQUE(user_id, id)`；
    - 子表 `intake_draft_items`、`intake_draft_images`、`messages`、`working_contexts`、`context_summaries`、`pending_actions` 建复合外键 `FOREIGN KEY (user_id, parent_id) REFERENCES parent(user_id, id) ON DELETE CASCADE`；
    - `user_profiles` 与 `reminder_settings` 直接以 `user_id TEXT PRIMARY KEY` 建表，`reminder_settings` 增加 `next_retry_at TEXT` 与 `daily_fail_count INTEGER NOT NULL DEFAULT 0`；
    - 全表枚举列补 `CHECK`；`shopping_list_items` 建部分唯一索引 `UNIQUE(user_id, normalized_name) WHERE status = 'pending'`；`inventory_items.source_draft_id` 与 `shopping_list_items.linked_draft_id` 补 `ON DELETE SET NULL`；`meal_logs.meal_date` 加 `CHECK (length(meal_date) = 10)`；
    - 全部租户索引以 `user_id` 为最左前缀，补齐 `pending_actions(user_id, status, expires_at)` 与 `reminder_settings(enabled, remind_hour, next_retry_at)`。
- 重写 `packages/adapters/src/sqlite/repositories.ts`、`agent-repositories.ts`、`shopping-reminder-repositories.ts`、`control-repositories.ts`：
  - 新增 `createTenantRepositories(sqlite: SqliteDatabase, userId: string)` 作用域工厂（强制校验 `SAFE_USER_ID_REGEX`），每条读写删 SQL 显式带 `WHERE user_id = ?`（单条操作带 `WHERE user_id = ? AND id = ?`）；
  - 为高频固定 SQL 引入按连接缓存的 `PreparedStatement` 封装；为 `*_json` 列解析加防御封装避免单条脏数据引发未捕获异常；
  - `SqliteShoppingListRepository.createMany()` 包裹事务；落实全部下推 SQL（含 `getReceiptStorageStats()` 单 SQL 聚合与 `listMessagesAfter()` 基于 `rowid` 增量读取）。
- 修改 `packages/adapters/src/storage/local-image-store.ts`：直接使用 `<DATA_DIR>/receipts/<yyyy-mm>/<id>.<ext>` 扁平路径（不再拼接 `users/<userId>`）。
- 扩展 `packages/adapters/test/repository-contract.test.ts` 与 `packages/adapters/test/control-db.test.ts`：
  - 覆盖全部 15 张租户表的**跨租户越权读写删隔离测试**及**复合外键拒插跨租户子记录测试**；
  - 覆盖 `CHECK` 约束、部分唯一索引、日期边界与 `runInTransaction` 异常不覆盖原错误测试。

**Verify:** `pnpm check:deps`、`pnpm typecheck` 与 `pnpm exec vitest run packages/adapters` → 全部通过。

### Step 4: 移除 `TenantRuntimePool`，重构 `apps/server` 为单库作用域路由与防重入巡检

- 移除 `apps/server/src/tenant-pool.ts` 中的 `TenantRuntimePool`、`PoolEntry`、`detached` 与 `FilesystemTenantStorageInspector`，替换为轻量 `apps/server/src/tenant-scope.ts`（持有单一 `SqliteDatabase`、全局共享 `LocalImageStore`、全局 `Map<string, Set<string>>` 或按 `${userId}:${conversationId}` 键控的会话并发锁与在途请求计数器 `inFlightRequests`）。
- 重构 `apps/server/src/app.ts`：
  - 启动时仅初始化单一 `SqliteDatabase(<DATA_DIR>/agentmeal.db)`；
  - 所有租户路由通过 `withTenantScope(user.id, ...)` 构造轻量作用域服务并统计在途请求数（供优雅停机排空）；
  - 管理员 `listUsers` / `getOverview` 的 `storageBytes` 直接读取单库 SQL 聚合（不再递归扫磁盘）；
  - `runMaintenanceSweep()` 增加防重入互斥标志（`sweepInFlight`），并在 `beginShutdown()` 中等待正在执行的巡检结束后再执行关库；
  - 临期提醒巡检改由 `controlRepo.listDueReminderUserIds(nowIso)` 单条 SQL 筛出候选租户后逐户发送，彻底消除全量唤醒；
  - （过渡兼容至 Plan 014）个人与共享密钥先按单目录扁平路径过渡（`<DATA_DIR>/secrets.json` 与 `<DATA_DIR>/secrets/<userId>.json`），确保在 Plan 014 上线前不生成 `users/<userId>/` 目录且全部现有密钥测试通过。
- 更新 `apps/server/test/tenant-pool.test.ts` 为单库作用域、优雅停机排空与防重入巡检测试；适配全部 `tests/e2e/*.test.ts`（特别是 `multi-user-isolation.test.ts`、`production-hardening.test.ts`、`admin-ops.test.ts`、`expiring-webhook.test.ts`、`p1-quality-and-ops.test.ts`）。

**Verify:** `pnpm test` → 全部单元测试与后端 E2E 测试通过。

### Step 5: 全量回归验收与状态更新

- 运行 `pnpm build:web` 与 `pnpm test:e2e:web`，确认全部 Playwright 浏览器 E2E（核心流、多用户、新手引导、多图入库、采购清单与临期提醒）在单库新架构下零回归。
- 核对 [docs/spec/04-delivery.md](../spec/04-delivery.md) 中 `E2E-MULTI-USER-ISOLATION`、`E2E-TENANT-REFCOUNT-EVICT` 等既有场景描述（如原“物理目录独立 / 租户池驱逐”按单库优雅排空与全表越权隔离同步更新），登记本计划新增的 2 项 E2E 场景。
- 在 [docs/plans/README.md](README.md) 将 `Plan 013` 状态更新为 `DONE`。

**Verify:** `pnpm verify:all` → 全部检查与测试退出码 0。

## 测试计划

拟新增或强化以下 E2E 场景（随本计划代码提交同步更新 [04-delivery.md](../spec/04-delivery.md)）及单测：

| 场景 ID | 验证内容 | 测试文件 |
| --- | --- | --- |
| `E2E-SINGLE-DB-TENANT-ISOLATION` | 单库 `agentmeal.db` + 扁平 `receipts/` 下用户 A/B 并发写入全部 15 张租户表数据 → B 持 A 的任意资源 ID 调用读写删接口全返回 `404` 且零副作用，确认 `<DATA_DIR>/users/` 目录不再生成；数据库复合外键拒绝跨租户子记录插入 | `tests/e2e/multi-user-isolation.test.ts` |
| `E2E-SQLITE-HARDENING-AND-TX-INTEGRITY` | ① 过期或命中过敏原的 `PendingAction` 调用 `decide()` 后，虽返回 `409`/`422`，但库内 `status = "expired"` 与 `allergen.blocked` 审计已持久化不回滚；② 餐史跨日 `YYYY-MM-DD` 边界查询无漏查；③ 临期 Webhook 连续失败触发退避与每日上限，并发修改提醒配置不被回调覆盖；④ 维护巡检重入防叠与停机排空安全关库 | `tests/e2e/production-hardening.test.ts` |

单元测试：`packages/adapters/test/repository-contract.test.ts`、`packages/adapters/test/control-db.test.ts`、`packages/core/test/pending-action.test.ts`、`packages/core/test/reminder.test.ts`、`packages/core/test/auth-and-quota.test.ts`、`apps/server/test/tenant-scope.test.ts`。

## 完成标准（Done criteria）

- [ ] `pnpm verify:all`（`check:docs`、`check:deps`、`typecheck`、`vitest`、`build:web`、`playwright`）全部实际运行并通过
- [ ] 单一 `<DATA_DIR>/agentmeal.db` 与扁平 `<DATA_DIR>/receipts/<yyyy-mm>/` 落地，不再创建 `control.db` 与 `users/<userId>/` 目录，旧 `TenantRuntimePool` 已移除
- [ ] 全部 15 张租户业务表的复合外键与跨租户越权契约/E2E 测试全绿
- [ ] `PendingActionService.decide()` 审计/过期持久化、日期规范、查询下推、提醒退避、PRAGMA 调优与异步 `scrypt` 均通过测试验证
- [ ] 已更新 [04-delivery.md](../spec/04-delivery.md) E2E 场景表并在 [docs/plans/README.md](README.md) 标记 `Plan 013` 为 `DONE`

## STOP 条件

- 发现 `node:sqlite` 当前版本对 `PRAGMA auto_vacuum = INCREMENTAL`、部分唯一索引或复合外键存在异常行为，立即停止并记录至 [open-questions.md](../spec/open-questions.md)。
- 移除 `TenantRuntimePool` 或异步化 `PasswordHasher` 时被迫修改本计划未提及的公开 HTTP/SSE 协议契约或 `packages/protocol` 外部接口。
- 任一跨租户越权测试出现可跨用户读取/修改任意一条记录的情况，立即停下并根因排查。
- 同一项检查在尝试修复两次后依然失败。

## 维护备注（Maintenance notes）

- 本计划刻意将密钥表化（ADR 0022）推迟至 [Plan 014](014-encrypted-secret-tables-and-master-key-rotation.md)，使本计划聚焦于单库 Schema 合并、查询/事务加固与运行时去池化，避免单次变更同时牵动密钥环境变量与全部测试夹具导致回归面过大。
- 存量旧版 `v0.4.0`（分目录 SQLite）的线上数据迁移脚本放在 [Plan 015](015-consistent-backup-restore-orphan-cleanup-and-legacy-migration.md) 中，待 `system_secrets` / `user_secrets` 表也在 Plan 014 落定后一次性完整迁移。
