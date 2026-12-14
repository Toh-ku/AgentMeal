# ADR 0021: 合并为单一 SQLite 数据库与扁平化附件目录

- 状态：Accepted
- 日期：2026-12-13
- 影响规范：02, 03, 04, 06, 07, 08
- 关联：[docs/spec/00-baseline.md](../spec/00-baseline.md)、[docs/spec/02-architecture.md](../spec/02-architecture.md)、[docs/spec/03-security.md](../spec/03-security.md)、[docs/spec/04-delivery.md](../spec/04-delivery.md)、[ADR 0006](0006-single-process-tenant-per-directory-multi-user.md)、[ADR 0008](0008-tenant-pool-refcount-conversation-lock-and-graceful-shutdown.md)、[ADR 0022](0022-encrypted-secret-tables-with-key-rotation.md)、[ADR 0023](0023-sqlite-schema-integrity-query-pushdown-and-async-hasher.md)、[ADR 0024](0024-consistent-backup-restore-and-receipt-storage-governance.md)

## 背景（Context）

AgentMeal 面向个人服务器 / mini 主机自托管（约 2–100 位活跃用户），核心优势是「单进程、零外部数据库运维」的极简部署体验。此前评估迁移至 PostgreSQL 虽具备多实例水平扩展能力，但引入了独立数据库容器、连接池与全量核心端口异步化等过高运维和改造成本。

然而，[ADR 0006](0006-single-process-tenant-per-directory-multi-user.md) 引入的「`control.db` + 按用户分目录 `users/<userId>/agentmeal.db` + `users/<userId>/receipts/`」多库架构在功能持续叠加后暴露出明显结构性弊端：

1. **目录碎片化与租户池抖动：** 每 5 分钟后台维护巡检（临期提醒、超期原图清理）必须遍历全部活跃用户并逐个打开租户 SQLite，反复挤爆 `TenantRuntimePool`（默认 LRU 容量 20）引发缓存抖动；高并发长连接下 `maxActiveTenants` 亦无法硬性封顶文件描述符数量。
2. **懒迁移版本漂移：** 每个租户数据库仅在下次被访问时才同步执行迁移，长期不活跃的租户会滞后多个 Schema 版本。
3. **跨库统计与运维成本线性放大：** 管理员查看概览或用户用量时，需要同步递归扫描每个用户目录；删号、跨用户聚合与统一备份均需遍历 N 个文件目录。

因此需要保持 SQLite 引擎不变，单独针对**存储拓扑与多租户隔离模型**做出重构决策：取消 `users/<userId>/` 目录分层，合并为单一数据库与扁平化附件目录。

## 决策（Decision）

- **数据目录彻底扁平化，取消 `users/<userId>/` 用户目录分层：**
  - `<DATA_DIR>/agentmeal.db`：全系统唯一的 SQLite 数据库（合并原控制面与全部用户业务表，并统一 `schema_migrations` 迁移表）；
  - `<DATA_DIR>/receipts/<yyyy-mm>/<imageId>.<ext>`：按年月分桶的小票原图，采用无隐私含义的服务端 UUID 命名，归属权由数据库 `receipt_images.user_id` 唯一界定；
  - `<DATA_DIR>/logs/server.log*`：脱敏轮转运行日志。
- **合并控制面与租户业务表至单一 SQLite 数据库：**
  - 原 `control.db` 的 5 张控制面表（`users`、`sessions`、`invite_codes`、`quota_usage_daily`、`admin_audit_events`）与原租户库的 15 张业务表合并入单一 `agentmeal.db`；
  - 全部 15 张租户业务表统一新增 `user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE`；
  - 每用户单行配置表（`user_profiles`、`reminder_settings`）改为以 `user_id TEXT PRIMARY KEY` 建表，彻底废弃伪主键 `id = 'default'`。
- **单库多租户隔离硬防线（复合外键 + 作用域工厂 + 越权测试门禁）：**
  - **关系层防串户：** 所有租户父表（`receipt_images`、`intake_drafts`、`conversations`）声明 `UNIQUE (user_id, id)`，所有租户子表（`intake_draft_items`、`intake_draft_images`、`messages`、`working_contexts`、`context_summaries`、`pending_actions`）统一建复合外键 `FOREIGN KEY (user_id, parent_id) REFERENCES parent(user_id, id) ON DELETE CASCADE`，由 SQLite 外键引擎直接阻断跨用户关联写入；
  - **应用层作用域封装：** 禁止业务 Service 与路由直接持有裸 `DatabaseSync`；所有租户 Repository 仅经 `createTenantRepositories(sqlite, userId)` 工厂实例化并绑定认证后的固定 `userId`，单条查询/更新/删除一律强制 `WHERE user_id = ? AND id = ?`；
  - **CI 跨租户越权门禁：** 针对全部租户表编写统一越权隔离契约测试与 E2E 测试，验证用户 A 持用户 B 的任意资源 ID 执行读写改删均严格返回 `NOT_FOUND` 或零影响行数。
- **移除 `TenantRuntimePool` 并统一启动期迁移：**
  - 彻底移除 `apps/server` 的 `TenantRuntimePool`（每租户连接池、LRU 驱逐、`inFlight` 引用计数与延迟关库机制），全进程统一共享单一 `SqliteDatabase` 实例；
  - 服务启动时对唯一 `agentmeal.db` 一次性执行全库版本化 SQL 迁移，彻底消除租户懒迁移版本漂移；
  - 提供一次性存量升级迁移脚本，将旧版 `control.db` + `users/<userId>/agentmeal.db` + `users/<userId>/receipts/` 无损合库迁移，并核验行数、外键与原图哈希一致性。
- **生效与基线联动：** 实施并全量验收通过后，将本 ADR 改为 `Accepted`、`影响规范` 更新为 `02, 03, 04`，递增 [00-baseline.md](../spec/00-baseline.md) 基线版本，并更新 [ADR 0006](0006-single-process-tenant-per-directory-multi-user.md) 与 [ADR 0008](0008-tenant-pool-refcount-conversation-lock-and-graceful-shutdown.md) 的演进状态。

## 备选方案（Alternatives）

- **迁移至 PostgreSQL（启用或关闭 RLS）：** 虽能支持多实例水平扩展和引擎级 RLS，但需要额外部署与运维 PostgreSQL 容器、连接池、双角色与远程测试环境，并需把 `packages/core` 全部 Repository 重写为异步，超出单机 2–100 人自托管的投入产出比。
- **维持按用户目录分库（`users/<userId>/agentmeal.db`）：** 虽有天然文件级物理隔离，但无法消除 `TenantRuntimePool` 复杂度、5 分钟巡检全量唤醒抖动、懒迁移版本漂移与跨库运维成本。

## 后果（Consequences）

- **正面收益：**
  - 保留零外部数据库依赖的单进程极简部署，同时彻底消除用户目录碎片、多库 LRU 缓存抖动、句柄无界风险与租户 Schema 漂移；
  - 后台临期提醒巡检、原图清理与管理员全局统计均可直接在单库内通过索引 SQL 完成，不再需要全量唤醒或递归扫盘；
  - 保留 `packages/core` 既有同步 Repository 接口，业务层改造成本远低于切换异步外部数据库。
- **代价与约束：**
  - **多租户隔离由物理分文件转为关系层 + 应用层纪律防线：** 必须严守禁止业务层直接访问裸连接、强制 `(user_id, id)` 复合条件与 CI 全表跨租户越权测试红线；
  - **全站共享单库 SQLite 写锁：** 仍定位于单机单进程自托管（2–100 活跃用户），不追求多节点水平扩展，须配合 [ADR 0023](0023-sqlite-schema-integrity-query-pushdown-and-async-hasher.md) 落实事务边界与引擎调优。
