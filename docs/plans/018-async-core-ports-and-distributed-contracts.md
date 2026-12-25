# Plan 018: 完成核心端口异步化、v1 分布式契约扩展与单进程遗留清理

> **执行者须知：** 严格按步骤顺序执行本计划。每完成一步都必须运行对应的 **Verify** 命令并比对预期结果。一旦触发任何 **STOP 条件**，立即停下并向维护者汇报，不要擅自发挥。全部完成后，在 `plans/README.md` 更新本计划状态。

> **漂移检查（Drift check，执行前必跑）：** `git diff --stat b499dcb..HEAD -- packages/protocol packages/core packages/adapters packages/fakes scripts/check-deps.mjs`
> 如果相关文件已发生变化，导致下方「当前状态」不再准确，立即 **STOP**。

## 基本信息

- 里程碑：M12（v1.0.0 云原生分布式架构）
- 规模：L
- 风险：HIGH
- 依赖：ADR 0034, ADR 0035, ADR 0036, ADR 0037, ADR 0038, ADR 0039, ADR 0040, ADR 0041
- 规划基准：`b499dcb`, 2026-12-25

## 为什么做这件事

这是云原生分布式架构重构的奠基阶段（Phase 1）。完成后：

- `packages/core` 全部仓储与事务端口从同步迁就 `node:sqlite` 升级为标准 `Promise<T>` 异步契约，并新增分布式基础设施抽象端口（对象存储、Kafka 事件总线/任务队列、分布式锁、限流、幂等、Outbox、账号额度账本与 LLM Gateway 客户端）；
- `packages/protocol` 补齐异步小票任务（`ReceiptJob`）、预签名直传、跨实例对话事件流与账号 Token 额度账本契约，移除旧版单进程共享日配额契约；
- 彻底清理 `packages/adapters/src/sqlite/`、`LocalImageStore`、`packages/fakes` 与旧单进程运维脚本，更新 `scripts/check-deps.mjs` 依赖红线，为后续直接接入真实 PostgreSQL / MinIO / Kafka / Redis 扫清全部历史耦合。

本计划落地 [ADR 0034](../adr/0034-adopt-postgresql-with-rls-and-async-ports.md)、[ADR 0035](../adr/0035-adopt-minio-object-storage-and-presigned-direct-upload.md)、[ADR 0036](../adr/0036-adopt-kafka-event-bus-and-redis-coordination.md)、[ADR 0039](../adr/0039-replace-daily-count-quota-with-account-token-credits.md)、[ADR 0040](../adr/0040-adopt-kustomize-hpa-and-stdout-json-logging.md) 与 [ADR 0041](../adr/0041-remove-fakes-and-test-against-real-containers.md) 的核心契约与边界重构部分。

## 当前状态

- `packages/core/src/ports/index.ts`：全部 Repository 与 `TransactionManager.runInTransaction()` 为同步签名；缺少 `ObjectStorage`、`EventBus`、`JobQueue`、`DistributedLock`、`RateLimiter`、`IdempotencyStore`、`OutboxRepository`、`CreditLedgerRepository` 等分布式端口。
- `packages/core/src/intake/pipeline/runner.ts`：内部 `drafts` 与 `profileRepo` 均为同步调用，且未暴露 `onProgress` 算子进度回调。
- `packages/adapters/src/sqlite/`、`packages/adapters/src/storage/local-image-store.ts`、`packages/fakes/` 仍存在并被根工作区与单测引用。
- `scripts/check-deps.mjs`：`adapterPeers` 仅列举 `["sqlite", "storage", "security", "pi", "webhook"]`，未禁止 `packages/core` 引入 `pg`、`ioredis`、`kafkajs`、`@aws-sdk/client-s3`。

## 范围边界

**范围内（In scope）：**

- `packages/protocol`：新增 `ReceiptJobSchema`、预签名上传请求/响应契约、Kafka 指令与事件信封契约、`CreditAccountSchema` / `CreditTransactionSchema` / `LlmUsageRecordSchema`，移除旧 `QuotaUsageDaily` 与单进程共享模型配置契约。
- `packages/core`：
  - 将 `ports/index.ts` 全部仓储接口与 `TransactionManager` 改为 `Promise<T>`，补齐全部分布式端口定义；
  - 将 `packages/core/src/*` 下全部 Service 与 `ReceiptPipelineRunner` + 全部算子升级为 `async/await`，为 `ReceiptPipelineRunner.run` 增加 `onProgress` 回调；
  - 新增 `packages/core/src/credits/credit-service.ts`（预冻结 → 真实结算 → 失败/缓存命中退还领域逻辑）；
  - 新增基于 `AsyncLocalStorage` 的请求追踪上下文与异步脱敏 `StdoutJsonLogSink` 抽象。
- 彻底移除 `packages/fakes/`、`packages/adapters/src/sqlite/`、`packages/adapters/src/storage/local-image-store.ts` 及旧 SQLite 专属脚本（`scripts/backup-data.mjs`、`scripts/restore-data.mjs`、`scripts/start-local.mjs`）。
- 更新 `scripts/check-deps.mjs` 适配新适配器目录集合与 `packages/core` 依赖禁令。
- 梳理并保留零外部依赖的纯函数单元测试（`protocol`、`redact`、`allergen-guard`、`ingredient-normalizer`、`token-estimator`、`receipt-pipeline` Stage 3 纯函数算子等）。

**范围外（Out of scope）：**

- 不在本计划中实现具体 PostgreSQL / MinIO / Kafka / Redis 适配器代码（见 Plan 019）。
- 不在本计划中实现 `apps/llm-gateway` 与各独立 Worker 进程（见 Plan 020–021）。

## 常用命令

```bash
node scripts/check-docs.mjs
node scripts/check-deps.mjs
pnpm --filter @agent-meal/protocol typecheck
pnpm --filter @agent-meal/core typecheck
npx vitest run packages/protocol packages/core
```

## 实施步骤

### Step 1: 升级 `packages/protocol` 至 v1 分布式契约

在 `packages/protocol/src/` 更新实体与 API 契约：
- 新增 `ReceiptUploadPresignRequestSchema` / `ReceiptUploadPresignResponseSchema`、`CreateReceiptJobInputSchema`、`ReceiptJobStatusSchema`（`queued | processing | succeeded | failed`）、`ReceiptJobSchema`、`ReceiptJobProgressEventSchema`；
- 新增 `CreditAccountSchema`、`CreditLedgerEntrySchema`、`AdminAdjustCreditsInputSchema`、`LlmUsageLedgerSchema`、`OutboxEventSchema`；
- 新增 Kafka 消息信封契约（`ConversationCommandEventSchema`、`SequencedConversationEventSchema`、`ReceiptJobPayloadSchema`）；
- 移除旧 `DailyQuotaUsage` 与单进程共享模型配置公开契约，并更新 `packages/protocol/test/` 覆盖新 Schema。

**Verify:** `pnpm --filter @agent-meal/protocol typecheck` 且 `npx vitest run packages/protocol` → 全部通过，退出码 0。

### Step 2: 全面异步化 `packages/core` 端口并新增分布式抽象接口

修改 `packages/core/src/ports/index.ts`：
- 将 `TransactionManager.runInTransaction<T>(fn: () => Promise<T>): Promise<T>` 与全部业务/控制面 Repository 方法返回类型统一升级为 `Promise<T>`；
- 新增 `ObjectStorage`（`createPresignedUploadUrl`、`getObjectStream`、`getObjectBytes`、`deleteObject`、`listObjects`）、`EventBus`、`JobQueue`、`DistributedLock`（含 `ownerToken` 与 `renew`）、`RateLimiter`、`IdempotencyStore`、`OutboxRepository`、`CreditRepository`、`ReceiptJobRepository`、`LlmUsageLedgerRepository`、`LogSink`（异步 stdout JSON）接口；
- 移除旧 `ImageStore` 本地路径相关耦合方法与旧日次配额接口。

**Verify:** `pnpm --filter @agent-meal/core typecheck`（仅校验 `ports` 与类型声明无语法错误）并在 Step 3 完成后整体通过。

### Step 3: 重构 `packages/core` 全部 Service 与 `ReceiptPipeline` 为全异步模型

逐一将 `packages/core/src/` 下 `inventory`、`intake`（含 `pipeline/runner.ts` 及全部算子）、`agent`、`auth`、`conversation`、`meal-log`、`pending-action`、`profile`、`reminder`、`shopping-list`、`context` 升级为 `async/await`：
- 在 `ReceiptPipelineRunner.run` 增加 `onProgress?: (event: ReceiptJobProgressEvent) => Promise<void> | void` 钩子，允许按需调整算子异步签名；
- 在 `AgentService` 改为通过 `OutboxRepository` 写入上下文压缩事件（替代回合末尾同步压缩），并在 `ContextCompactor` 中支持按 `compactedUpToMessageId` 乐观锁保护；
- 新增 `packages/core/src/credits/credit-service.ts` 与 `packages/core/src/observability/trace-context.ts`（`AsyncLocalStorage` 透传 `traceId`/`requestId`/`userId` + 脱敏异步 `StdoutJsonLogSink`）。

**Verify:** `pnpm --filter @agent-meal/core typecheck` → 无类型错误，退出码 0。

### Step 4: 移除 `packages/fakes`、SQLite 遗留代码并更新依赖检查脚本

1. 删除 `packages/fakes/` 目录及根 `package.json` / `tsconfig` / `vitest` 中对 `@agent-meal/fakes` 的引用；
2. 删除 `packages/adapters/src/sqlite/`、`packages/adapters/src/storage/local-image-store.ts` 及旧 SQLite 专属运维脚本（`scripts/backup-data.mjs`、`scripts/restore-data.mjs`、`scripts/start-local.mjs`），清理 `packages/adapters/src/index.ts` 导出；
3. 更新 `scripts/check-deps.mjs`：
   - `forbiddenCoreDeps` 与 `forbiddenImports` 加入 `pg`、`ioredis`、`kafkajs`、`@aws-sdk/client-s3`、`@aws-sdk/s3-request-presigner`；
   - `adapterPeers` 更新为 `["postgres", "redis", "kafka", "s3", "security", "pi", "webhook", "llm-gateway-client"]`。

**Verify:** `node scripts/check-deps.mjs` → 输出 `Dependency boundary check passed.`，退出码 0。

### Step 5: 收敛纯函数单元测试并验证核心层全绿

清理依赖旧 `packages/fakes` 的单测文件，确保以下零外部依赖纯函数测试全部通过：
- `packages/protocol/test/`；
- `packages/core/test/` 下的纯逻辑测试（`redact`、`allergen-guard`、`ingredient-normalizer`、`token-estimator`、单位换算与临期计算、`ReceiptPipeline` Stage 3 纯函数算子与 `DraftCorrectionDiff`、`CreditService` 计算规则）。

**Verify:** `npx vitest run packages/protocol packages/core` 且 `node scripts/check-docs.mjs` → 全部通过，退出码 0。

## 测试计划

- 单元测试：`packages/protocol/test/protocol.test.ts`、`packages/core/test/` 全部纯函数逻辑测试。
- 集成与 E2E 测试：原依赖 SQLite/`fakes` 的服务级测试将在 Plan 019–021 重建为真实容器集成测试与多副本 E2E 测试。

## 完成标准（Done criteria）

- [ ] `packages/protocol` 与 `packages/core` 全异步契约与领域服务通过 `tsc --noEmit` 严格类型检查
- [ ] `packages/fakes`、SQLite 适配器与本地原图存储代码已彻底移除
- [ ] `node scripts/check-deps.mjs`、`node scripts/check-docs.mjs` 与核心纯函数单测全部通过
- [ ] 已在 `docs/plans/README.md` 更新 Plan 018 状态

## STOP 条件

- 发现既有 `ReceiptPipeline` 算子或 `packages/core` 领域逻辑存在无法异步化的隐式同步假设，导致需要改动外部协议红线（人工确认门禁/过敏原拦截）。
- 同一项类型或依赖检查在尝试修复两次后依然失败。

## 维护备注（Maintenance notes）

- 本计划完成后，`apps/server` 暂处于待重构状态（将在 Plan 021 彻底拆分为无状态 Core API 与三大 Worker），因此本计划仅要求 `packages/protocol` 与 `packages/core` 类型检查与纯函数单测通过。
