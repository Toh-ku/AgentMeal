# Plan 019: 落地 PostgreSQL（RLS）、MinIO、Kafka 与 Redis 基础设施适配器及容器集成测试

> **执行者须知：** 严格按步骤顺序执行本计划。每完成一步都必须运行对应的 **Verify** 命令并比对预期结果。一旦触发任何 **STOP 条件**，立即停下并向维护者汇报，不要擅自发挥。全部完成后，在 `plans/README.md` 更新本计划状态。

> **漂移检查（Drift check，执行前必跑）：** `git diff --stat b499dcb..HEAD -- packages/core/src/ports packages/adapters`
> 如果前置 Plan 018 尚未完成或端口签名与本计划不一致，立即 **STOP**。

## 基本信息

- 里程碑：M12（v1.0.0 云原生分布式架构）
- 规模：L
- 风险：HIGH
- 依赖：plan 018, ADR 0034, ADR 0035, ADR 0036, ADR 0041
- 规划基准：`b499dcb`, 2026-12-25

## 为什么做这件事

完成分布式架构的全部基础设施适配层（Phase 2），让系统拥有可独立运行、经真实容器验证的数据与消息底座：

- PostgreSQL 16（含 `pgvector` 与 FTS 索引）完整承载业务表、控制面表、密文密钥表、`receipt_jobs`、`outbox_events`、`credit_accounts`/`credit_ledger` 与 `llm_usage_ledger`，通过 `FORCE RLS` + 双数据库角色（`agentmeal_tenant` / `agentmeal_system`）+ `AsyncLocalStorage` 事务连接透传实现引擎级多租户强隔离；
- MinIO 对象存储支持同域反代 `S3_PUBLIC_ENDPOINT` 预签名直传与零信任拉取校验；
- Kafka（KRaft 无 ZK 模式）承担分区有序事件流、任务队列与 DLQ；
- Redis 承担带 `ownerToken` 续期的分布式会话锁、Lua 原子滑窗限流、写接口幂等键与 Pub/Sub 实时通知；
- 全部适配器直接针对本地 Docker 真实容器通过集成测试（零 `packages/fakes`）。

本计划落地 [ADR 0034](../adr/0034-adopt-postgresql-with-rls-and-async-ports.md)、[ADR 0035](../adr/0035-adopt-minio-object-storage-and-presigned-direct-upload.md)、[ADR 0036](../adr/0036-adopt-kafka-event-bus-and-redis-coordination.md) 与 [ADR 0041](../adr/0041-remove-fakes-and-test-against-real-containers.md)。

## 当前状态

- Plan 018 已完成 `packages/core` 全部异步端口定义并移除 SQLite 与 `packages/fakes`。
- `packages/adapters/src/` 尚未实现 `postgres/`、`s3/`、`redis/`、`kafka/` 四个适配器目录。
- 仓库缺少用于开发与集成测试的本地基础设施 Docker Compose 编排（PG + MinIO + Kafka KRaft + Redis + Nginx 同域反代）。

## 范围边界

**范围内（In scope）：**

- `docker-compose.infra.yml` 与 `infra/nginx/dev-proxy.conf`：拉起 PostgreSQL（`pgvector/pgvector:pg16`）、MinIO、Kafka（KRaft 单节点）、Redis 7 与 Nginx（提供 `/s3/` 同域反代映射至 MinIO）。
- `packages/adapters/src/postgres/`：
  - 连接池管理器（区分 `agentmeal_tenant` `NOBYPASSRLS` 与 `agentmeal_system` 双角色连接池）；
  - 基于 `AsyncLocalStorage` 的 `PgTransactionManager`（自动绑定 `PoolClient` 并执行 `SET LOCAL app.current_user_id`）；
  - 版本化纯 SQL 迁移脚本（`migrations/0001_init.sql`、`0002_rls_policies.sql`）与迁移执行器；
  - 全部租户业务 Repository、控制面 `ControlRepository`、`OutboxRepository`、`ReceiptJobRepository`、`CreditRepository`、`LlmUsageLedgerRepository` 与密文密钥仓储（延续 ADR 0022 信封加密与主密钥轮换）。
- `packages/adapters/src/s3/`：基于 `@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner` 实现 `MinioObjectStorage`（区分内网 `S3_ENDPOINT` 与外部签名 `S3_PUBLIC_ENDPOINT`、流式读取、魔数与大小校验、对象列表与删除）。
- `packages/adapters/src/redis/`：基于 `ioredis` 实现 `RedisDistributedLock`（唯一 `ownerToken` + 自动续期 + Lua 释放）、`RedisRateLimiter`（Lua 原子滑窗）、`RedisIdempotencyStore` 与 `RedisPubSub`。
- `packages/adapters/src/kafka/`：基于 `kafkajs` 实现 `KafkaEventBus` / `KafkaJobQueue`（Topic 自动初始化、按实体 ID 分区、Consumer Group 消费与 DLQ 投递）。
- `packages/adapters/test/integration/`：覆盖 PG RLS 越权拦截、事务回滚、Outbox `SKIP LOCKED` 并发拉取、MinIO 经 Nginx 同域预签名直传、Redis 锁与限流、Kafka 分区有序与 DLQ 的真实容器测试。

**范围外（Out of scope）：**

- 不在本计划中构建 `apps/llm-gateway` 与各独立 Worker/API 应用入口（见 Plan 020–021）。

## 常用命令

```bash
docker compose -f docker-compose.infra.yml up -d
node scripts/check-deps.mjs
pnpm --filter @agent-meal/adapters typecheck
npx vitest run packages/adapters/test/integration
```

## 实施步骤

### Step 1: 搭建本地开发与测试基础设施栈（`docker-compose.infra.yml`）

新增 `docker-compose.infra.yml` 与初始化脚本：
- PostgreSQL 16（`pgvector/pgvector:pg16`），初始化脚本创建 `agentmeal_system` 与受限角色 `agentmeal_tenant`（`NOBYPASSRLS`）并预装 `CREATE EXTENSION IF NOT EXISTS vector;`；
- MinIO（自动初始化默认 bucket `agentmeal-receipts`）+ Nginx 反代配置将 `/s3/` 转发至 MinIO 且透传正确 `Host` 头；
- Kafka（`apache/kafka` 或等价官方 KRaft 镜像，无 Zookeeper）；
- Redis 7（配置健康检查）。

**Verify:** `docker compose -f docker-compose.infra.yml up -d` 且各容器健康检查全部 `healthy`。

### Step 2: 实现 `packages/adapters/src/postgres/` 迁移引擎、RLS 与全套仓储

1. 安装 `pg` 与 `@types/pg`；
2. 编写 `0001_init.sql`（全部租户业务表含 `(user_id, id)` 复合外键、`BOOLEAN`/`TIMESTAMPTZ` 类型规范化、`receipt_jobs`、`outbox_events`、`credit_accounts`、`credit_ledger`、`llm_usage_ledger`、`system_secrets`、`user_secrets`、FTS `tsvector` 索引与预留向量列/扩展）与 `0002_rls_policies.sql`（全部租户表 `ENABLE` + `FORCE ROW LEVEL SECURITY`，校验 `user_id = current_setting('app.current_user_id', true)`）；
3. 实现 `PgDatabase`、`PgTransactionManager`（`AsyncLocalStorage` 绑定 `PoolClient` 与租户上下文，未显式开事务的租户读操作亦在 `READ ONLY` 短事务内设置 `SET LOCAL` 确保 100% 走 RLS）及全部异步 Repository 与 `rotate-master-key` PG 适配脚本。

**Verify:** `pnpm --filter @agent-meal/adapters typecheck` 且 PG 集成测试（迁移、CRUD、事务回滚、双角色 RLS 跨租户越权拦截、Outbox `SKIP LOCKED`）全部通过。

### Step 3: 实现 `packages/adapters/src/s3/`（MinIO 预签名直传与零信任校验）

1. 安装 `@aws-sdk/client-s3`、`@aws-sdk/s3-request-presigner`；
2. 实现 `MinioObjectStorage`：使用内网 client 执行 `GetObject`/`DeleteObject`/`ListObjectsV2`，使用配置为 `S3_PUBLIC_ENDPOINT` 的 signer client 签发短时有效（如 5 分钟）预签名 PUT URL（绑定 `Content-Type` 与字节上限）；
3. 编写对象流式读取 + JPEG/PNG/WebP 魔数与最大字节数二次校验。

**Verify:** MinIO 集成测试通过：通过 Nginx 同域路径执行真实 HTTP PUT 上传并验证拉取、魔数拦截与删除成功。

### Step 4: 实现 `packages/adapters/src/redis/` 与 `packages/adapters/src/kafka/`

1. 安装 `ioredis` 与 `kafkajs`；
2. 实现 `RedisDistributedLock`（`SET NX PX` + 自动续期定时器 + Lua `GET == ownerToken` 校验释放）、`RedisSlidingWindowRateLimiter`（Lua 原子 ZSET 滑窗）、`RedisIdempotencyStore`（`processing` / `completed` 状态机）与 `RedisPubSub`；
3. 实现 `KafkaEventBus` / `KafkaJobQueue`：声明标准 Topic（`conversation.commands`、`conversation.events`、`receipt.jobs`、`receipt.jobs.dlq`、`outbox.events`、`outbox.events.dlq`），封装分区键路由、手动 Offset 提交与重试超限自动入 DLQ。

**Verify:** `node scripts/check-deps.mjs` 且 `npx vitest run packages/adapters/test/integration` → 全部通过，退出码 0。

## 测试计划

- `packages/adapters/test/integration/postgres-rls.test.ts`：验证双角色隔离、租户 A 无法读写租户 B 任意表数据（即使绕过 `WHERE` 条件亦被 PG RLS 阻断）、事务原子回滚、Outbox 并发 `SKIP LOCKED` 无重复消费。
- `packages/adapters/test/integration/minio-presign.test.ts`：验证经 Nginx 同域反代预签名直传、伪造扩展名/魔数拦截、对象清理。
- `packages/adapters/test/integration/redis-coordination.test.ts`：验证分布式锁续期与防误删、并发 Lua 滑窗限流、幂等键防重、Pub/Sub 广播。
- `packages/adapters/test/integration/kafka-bus.test.ts`：验证同分区键严格有序、Consumer Group 负载均衡与失败消息入 DLQ。

## 完成标准（Done criteria）

- [ ] `docker-compose.infra.yml` 一键拉起全部四大基础设施并通过健康检查
- [ ] `packages/adapters` 四个新目录互不依赖且通过 `node scripts/check-deps.mjs` 与 `tsc --noEmit`
- [ ] 全部真实容器集成测试实测通过
- [ ] 已在 `docs/plans/README.md` 更新 Plan 019 状态

## STOP 条件

- PostgreSQL RLS 在连接池复用场景下出现会话变量污染（未正确使用 `SET LOCAL` 或连接归还前未清理），必须立即停止并修复测试覆盖。
- Nginx 同域反代 MinIO 出现 `SignatureDoesNotMatch` 无法通过标准 `Host` 头透传解决。
- 同一项集成测试在尝试修复两次后依然失败。

## 维护备注（Maintenance notes）

- 集成测试统一使用按测试套件隔离的 schema/前缀或事务清理机制，保证多次重复运行幂等且总耗时可控。
