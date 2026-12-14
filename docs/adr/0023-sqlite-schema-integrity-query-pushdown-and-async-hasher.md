# ADR 0023: SQLite 约束与索引重构、查询下推及事务/认证非阻塞加固

- 状态：Accepted
- 日期：2026-12-13
- 影响规范：02, 03, 04, 06, 08
- 关联：[docs/spec/00-baseline.md](../spec/00-baseline.md)、[docs/spec/02-architecture.md](../spec/02-architecture.md)、[docs/spec/03-security.md](../spec/03-security.md)、[docs/spec/04-delivery.md](../spec/04-delivery.md)、[ADR 0006](0006-single-process-tenant-per-directory-multi-user.md)、[ADR 0020](0020-expiring-webhook-reminder-and-ssrf-guard.md)、[ADR 0021](0021-unify-single-sqlite-database-and-flat-storage.md)

## 背景（Context）

在对既有 SQLite 适配层与领域服务进行专项审查后，发现在单进程 SQLite（尤其是按 [ADR 0021](0021-unify-single-sqlite-database-and-flat-storage.md) 合并为单一 `agentmeal.db` 共用全局 WAL 写锁）场景下，存在多处数据正确性漏洞、低效查询模式与主线程阻塞隐患：

1. **事务边界与异常处理缺陷：** `PendingActionService.decide()` 在 `runInTransaction()` 内部写入 `status = "expired"` 或 `allergen.blocked` 审计后立即抛出业务异常，导致 SQLite 执行 `ROLLBACK` 将过期状态与安全审计全部吞掉；`ControlDatabase.runInTransaction()` 在 `BEGIN IMMEDIATE` 前递增 `txDepth`，遇到 `SQLITE_BUSY` 会触发无事务 `ROLLBACK` 覆盖原错误；多处主表写与 `audit_events` 写（以及 `SqliteShoppingListRepository.createMany`）未纳入同一事务。
2. **Schema 约束缺失与日期比较 Bug：** 租户表普遍缺少枚举 `CHECK` 约束与待买清单防重唯一索引；`meal_logs.meal_date` 允许混存 `YYYY-MM-DD` 与完整 ISO 时间戳，导致 `WHERE meal_date >= sinceIso` 按字典序漏查边界天记录；`inventory_items.source_draft_id` 缺 `ON DELETE SET NULL`。
3. **索引失效、3N+1 查询与全量拉取：** `listExpiring()` 全表捞取全部库存（含历史已消耗条目）在内存过滤；`getReceiptStorageStats()` 与 `purgeReceiptImages()` 对每张图循环查草稿及子表形成 3N+1 查询；`listMessages()` 每次全量读取整个会话历史消息；`sessions` 与 `pending_actions` 清理缺少时间索引；`reminder_settings` 推送失败无退避上限导致每 5 分钟重复发信。
4. **PRAGMA 调优缺失与同步密码哈希阻塞主线程：** SQLite 未配置 `synchronous = NORMAL`、`temp_store = MEMORY`、`journal_size_limit`、`auto_vacuum = INCREMENTAL` 与关库前 `optimize`/`wal_checkpoint(TRUNCATE)`，删数据后 `.db` 文件不收缩；`ScryptPasswordHasher` 调用同步 `crypto.scryptSync` 阻塞单进程事件循环，且登录时对不存在用户直接短路形成用户名枚举时序侧信道。

## 决策（Decision）

- **补齐表级数据完整性约束与日期格式规范：**
  - 为全部状态、存储位置、提醒渠道、消息角色、待确认动作类型与审计操作者列补充数据库级 `CHECK` 约束；
  - 为 `shopping_list_items` 新增部分唯一索引 `UNIQUE(user_id, normalized_name) WHERE status = 'pending'`，根治并发加购重复；
  - 为 `inventory_items.source_draft_id` 与 `shopping_list_items.linked_draft_id` 统一配置 `ON DELETE SET NULL`；
  - 强制统一日期/时间口径：日历日期列（`meal_logs.meal_date`、`quota_usage_daily.usage_date`、`reminder_settings.last_sent_local_date`）严格规范为 10 位 `YYYY-MM-DD`（加 `CHECK (length(...) = 10)`），范围查询统一按 `YYYY-MM-DD` 比较；其余时间戳列入库前强制归一化为标准 UTC ISO-8601（`...Z`）。
- **重设计索引与 SQL 查询下推（消除全表扫与 3N+1）：**
  - 全部租户复合索引以 `user_id` 为最左前缀；
  - `inventory_items(user_id, status, expires_at)` 配合 `listExpiring()` 下推 SQL 条件过滤、排序与 `LIMIT`，不再全表捞内存；
  - `receipt_images(user_id, purged_at, created_at)` 配合单条 SQL 联查/聚合重写 `getReceiptStorageStats()`、`purgeReceiptImages()` 与管理员全局磁盘统计，消除 3N+1 与递归扫盘；
  - `messages(user_id, conversation_id, rowid)` 按 `covered_until_message_id` 对应 `rowid` 实现增量窗口读取，避免长对话每次全量加载；
  - 补齐 `sessions(expires_at, revoked_at)` 与 `pending_actions(user_id, status, expires_at)` 清理索引；
  - 为 `reminder_settings` 建 `(enabled, remind_hour)` 索引并新增失败退避字段（`next_retry_at`、`daily_fail_count`），单条 SQL 筛出待推送租户并实施指数退避与每日重试上限，同时修复发送回调覆写用户新配置的 Lost Update 问题；
  - Repository 层对高频固定 SQL 启用 `PreparedStatement` 缓存，并为反序列化 `*_json` 列补充容错处理。
- **修复事务边界缺陷与补齐 SQLite 引擎 PRAGMA 调优：**
  - 修正 `PendingActionService.decide()`：过期状态落盘与 `allergen.blocked` 审计在主回滚路径之外持久化（先提交安全审计/过期态再返回业务错误），杜绝关键审计被回滚蒸发；
  - 补齐所有「业务写入 + `audit_events` 写入」及 `SqliteShoppingListRepository.createMany` 的同事务包裹；修复 `runInTransaction()` 在 `BEGIN IMMEDIATE` 失败时才递增深度，并对 `ROLLBACK` 加安全兜底避免掩盖原始错误；
  - 严守「事务内绝不 `await` 外部网络 / VLM / LLM / Webhook 请求」，保证单库写锁仅持续毫秒级；
  - 统一数据库初始化与关闭 PRAGMA：`journal_mode = WAL`、`foreign_keys = ON`、`busy_timeout = 5000`、`synchronous = NORMAL`、`temp_store = MEMORY`、`journal_size_limit = 67108864`、`auto_vacuum = INCREMENTAL`；后台低频维护按需执行 `PRAGMA incremental_vacuum` 回收空闲页，优雅停机关闭前执行 `PRAGMA optimize` 与 `PRAGMA wal_checkpoint(TRUNCATE)`。
- **最小范围非阻塞改造（仅异步化密码哈希）：**
  - 保留 `packages/core` 既有同步 Repository 契约以控制重构范围，**仅将 `PasswordHasher` 契约演进为异步 `Promise`**，`ScryptPasswordHasher` 改用异步 `crypto.scrypt` 在 libuv 线程池执行；
  - `AuthService.login()` 在用户不存在时对内置哑哈希执行等成本校验，消除用户名枚举时序侧信道。
- **生效与基线联动：** 实施并验证通过后，将本 ADR 改为 `Accepted`、`影响规范` 更新为 `02, 03, 04`，并同步登记至 [00-baseline.md](../spec/00-baseline.md)。

## 备选方案（Alternatives）

- **将全部 `packages/core` Repository 与 `TransactionManager` 同步改为异步接口：** 可彻底解除 `DatabaseSync` 同步假设，但波及全部 13 个核心 Service、`packages/fakes` 及全量单测/E2E，在确认继续留在 `node:sqlite` 的前提下收益与成本失衡；先异步化 CPU 耗时最高的 `PasswordHasher` 并通过索引/下推把 SQLite 查询压到亚毫秒级，是更务实的渐进策略。
- **仅在应用层用 Zod 校验约束、不补数据库级 `CHECK` 与唯一索引：** 无法阻止并发竞态（如并发加购重复待买项）或历史脚本写入脏数据，数据库约束是最可靠的最后一道防线。

## 后果（Consequences）

- **正面收益：**
  - 根治过期动作状态不落盘、过敏原拦截审计被回滚丢弃、餐史日期边界漏查与提醒配置 Lost Update 四类数据正确性 Bug；
  - 消除全表扫描与 3N+1 查询风暴，单库 SQLite 写锁争用与主线程阻塞显著降低；
  - 登录校验不再冻住同进程内其他用户的 SSE 对话，且堵住用户名枚举侧信道；
  - 开启增量空间回收与 WAL 体积上限后，长期运行磁盘占用可控。
- **代价与约束：**
  - `PRAGMA auto_vacuum = INCREMENTAL` 对新建库直接生效，存量旧库需在一次性合库迁移脚本中建新库导入生效（无需在线重排旧库）；
  - `AuthService` 与其调用路由及测试需适配 `PasswordHasher` 异步签名；
  - `PRAGMA synchronous = NORMAL` 在 WAL 模式下可保证进程崩溃不丢已提交数据，但在极端整机突然断电场景下存在极短窗口回退最近一笔提交的理论可能（符合自托管饮食助手的可用性/性能权衡）。
