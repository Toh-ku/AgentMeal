# ADR 0034: 采用 PostgreSQL（RLS + 双角色 + 异步连接池）取代 SQLite

- 状态：Accepted
- 日期：2026-12-25
- 影响规范：02, 03, 04, 08
- 关联：[docs/spec/00-baseline.md](../spec/00-baseline.md)、[ADR 0006](0006-single-process-tenant-per-directory-multi-user.md)、[ADR 0021](0021-unify-single-sqlite-database-and-flat-storage.md)、[ADR 0023](0023-sqlite-schema-integrity-query-pushdown-and-async-hasher.md)、[ADR 0024](0024-consistent-backup-restore-and-receipt-storage-governance.md)

## 背景（Context）

单文件 SQLite 受限于单进程写入锁与本地文件系统，无法支撑无状态多副本与独立 Worker 水平扩展；同时既有 `packages/core` 全部 Repository 与 `TransactionManager` 采用同步签名以迁就 `node:sqlite`。系统决定彻底转向云原生分布式架构并全新部署，不再兼容单机 SQLite 形态。

## 决策（Decision）

- **彻底下线 SQLite：** 移除 `packages/adapters/src/sqlite/` 与单进程数据迁移负担，不保留双存储模式，不提供旧 SQLite 存量数据迁移工具（全新初始化部署）。
- **核心端口全面异步化：** 将 `packages/core` 全部仓储接口与 `TransactionManager.runInTransaction()` 升级为 `Promise<T>` 异步签名，保持核心层对具体数据库驱动零依赖。
- **驱动与迁移方式：** 新增 `packages/adapters/src/postgres/`，采用原生 `pg`（`node-postgres`）连接池与版本化纯 SQL 迁移脚本，不引入 ORM。
- **RLS 强隔离与事务传播：**
  - 所有租户业务表保留 `(user_id, id)` 复合外键并强制开启 `FORCE ROW LEVEL SECURITY`；
  - 使用双数据库角色隔离：租户业务池使用受限角色 `agentmeal_tenant`（`NOBYPASSRLS`），控制面与跨租户后台任务使用独立系统角色 `agentmeal_system`；
  - 通过 `AsyncLocalStorage` 隐式透传当前事务 `PoolClient` 与租户上下文，统一执行 `SET LOCAL app.current_user_id`。
- **预留检索基础能力：** 数据库初始化预装 `pgvector` 扩展并预留全文检索（`tsvector`）支持，暂不在本次重构中改造现有四层上下文记忆机制。
- **取代关系：** 实施生效后取代 [ADR 0021](0021-unify-single-sqlite-database-and-flat-storage.md)（数据库部分）与 [ADR 0023](0023-sqlite-schema-integrity-query-pushdown-and-async-hasher.md)，并演进 [ADR 0024](0024-consistent-backup-restore-and-receipt-storage-governance.md) 热备方式为 PG 标准备份。

## 备选方案（Alternatives）

- **保留 SQLite + PostgreSQL 双适配器并存：** 长期承担两套 SQL 方言、两套迁移与双倍测试维护成本，违背彻底重构目标。
- **引入 Prisma / Drizzle ORM：** 与 `packages/protocol` 既有 Zod 契约重复定义模型，且在 RLS、`FOR UPDATE SKIP LOCKED` 与 `pgvector` 原生特性上增加抽象泄漏。
- **显式在全链路方法签名传递 `tx` 句柄：** 污染 `packages/core` 领域接口，改造成本高且不如 `AsyncLocalStorage` 简洁。

## 后果（Consequences）

- **正面收益：** 解除单机写锁瓶颈，多副本与多 Worker 可安全并发读写；多租户隔离下沉至 PostgreSQL 引擎层与双角色权限边界。
- **代价与约束：** 全部核心 Service 需完成异步化重构；运行与集成测试强依赖 PostgreSQL 实例，连接池与 RLS 会话变量管理须严格防泄漏。
