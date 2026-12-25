# Plan 021: 拆解无状态 Core API、三大独立异步 Worker、CronJob 与前端异步交互

> **执行者须知：** 严格按步骤顺序执行本计划。每完成一步都必须运行对应的 **Verify** 命令并比对预期结果。一旦触发任何 **STOP 条件**，立即停下并向维护者汇报，不要擅自发挥。全部完成后，在 `plans/README.md` 更新本计划状态。

> **漂移检查（Drift check，执行前必跑）：** `git diff --stat b499dcb..HEAD -- apps/server apps/web`
> 如果前置 Plan 018–020 尚未完成，立即 **STOP**。

## 基本信息

- 里程碑：M12（v1.0.0 云原生分布式架构）
- 规模：L
- 风险：HIGH
- 依赖：plan 018, plan 019, plan 020, ADR 0035, ADR 0036, ADR 0037, ADR 0039, ADR 0040
- 规划基准：`b499dcb`, 2026-12-25

## 为什么做这件事

完成核心业务服务的分布式拆解与前后端全链路贯通（Phase 4）。完成后：

- `apps/server`（Core API）彻底变为纯无状态多副本网关，不再承担模型推理、本地原图落地或 `setInterval` 定时巡检；
- 独立 `apps/worker-agent` 经 Kafka 解耦执行对话 Agent Loop，任意 API 副本按 `afterSeq` 续流，强杀单个 API 副本不断流不丢字；
- 独立 `apps/worker-receipt` 消费 Kafka 任务并从 MinIO 拉取预签名直传原图，驱动异步 `ReceiptPipeline` 推送算子进度并落库 `pending_review` 草稿；
- 独立 `apps/worker-async` 消费 Transactional Outbox 执行异步上下文滚动压缩与临期 Webhook 推送；
- 独立 `apps/cron` 承接 K8s CronJob 定时巡检与孤儿清理；
- `apps/web` 完成预签名直传、异步小票进度展示、账号额度余额与管理后台额度管理适配。

本计划落地 [ADR 0035](../adr/0035-adopt-minio-object-storage-and-presigned-direct-upload.md)、[ADR 0036](../adr/0036-adopt-kafka-event-bus-and-redis-coordination.md)、[ADR 0037](../adr/0037-decompose-stateless-api-async-workers-and-cronjob.md) 与 [ADR 0039](../adr/0039-replace-daily-count-quota-with-account-token-credits.md)。

## 当前状态

- `apps/server/src/` 仍耦合 `ConversationRunManager`（进程内 `Map`）、`TenantScopeManager`（SQLite）、`SlidingWindowRateLimiter`（内存）、`RotatingFileLogSink`（同步磁盘文件）与 `maintenanceTimer`（5 分钟 `setInterval`）。
- `apps/web/src/` 当前通过同步 `multipart/form-data` 上传小票并展示旧版每日次数配额与管理员共享 Key 面板。

## 范围边界

**范围内（In scope）：**

- 重构 `apps/server`（纯无状态 Core API）：
  - 移除 `ConversationRunManager`、`RotatingFileLogSink`、`rate-limit.ts` 内存限流与 `maintenanceTimer`；
  - 接入 PG 作用域仓储工厂（RLS）、Redis 分布式锁/Lua 限流/`Idempotency-Key` 中间件/PubSub、MinIO 预签名签发、Kafka 生产与消费；
  - 改造小票入口为 `POST /api/v1/receipt-uploads/presign` → `POST /api/v1/receipt-jobs`（`202 Accepted { jobId }` + 预冻结额度）→ `GET /api/v1/receipt-jobs/:id` & `GET /api/v1/receipt-jobs/:id/stream`（SSE）；
  - 改造对话入口（`POST /messages`、`GET /stream?afterSeq=`、`POST /cancel`）对接 Kafka 指令/事件流与 Redis Pub/Sub 实时通知；
  - 新增账号额度查询与管理员调额 API，移除旧共享 Key 配置与按次日配额路由；
  - 补齐 `/healthz`、`/readyz`、`SIGTERM` 优雅排空与 `AsyncLocalStorage` `traceId` `stdout` JSON 日志。
- 新增 `apps/worker-agent`：消费 Kafka `conversation.commands`，获取并自动续期 Redis 会话锁，调用 `AgentService` + `PiAgentRuntime`（经 `llm-gateway`），每帧事件分配单调 `seq` 写入 Kafka `conversation.events` + Redis Pub/Sub，监听 Redis 取消广播，回合结束后单事务写库 + 写 Outbox 上下文压缩事件并结算/退还额度。
- 新增 `apps/worker-receipt`：消费 Kafka `receipt.jobs`，基于 PG `receipt_jobs` 幂等防重，从 MinIO 拉取原图并做魔数/大小二次校验，运行异步 `ReceiptPipeline`（经 `onProgress` 推送算子进度），单事务写入 `pending_review` `IntakeDraft` 并更新 `receipt_jobs`，按真实消耗结算或缓存命中/失败全额退还额度。
- 新增 `apps/worker-async`：轮询 PG `outbox_events`（`FOR UPDATE SKIP LOCKED`）投递至 Kafka `outbox.events`，并消费执行异步上下文滚动压缩（按 `compacted_up_to_message_id` 乐观锁保护）、临期 Webhook 发送（复用 `StoredWebhookGateway` + SSRF 防护），异常退避重试超限入 DLQ。
- 新增 `apps/cron`：独立 CLI 入口（支持子命令 `reminders-sweep`、`cleanup-expired`、`cleanup-orphan-objects`），执行前抢占 Redis 互斥锁防重入。
- 更新 `apps/web`：适配三步预签名直传与算子实时进度条、账号额度展示与管理员额度调整界面，保持前端 `ChatRunStore` 非阻塞切换与断线续流体验。
- 新增多副本端到端测试（2x Core API + Workers + Gateway + PG/Redis/Kafka/MinIO + Mock LLM Server）。

**范围外（Out of scope）：**

- 不在本计划中编写生产级多目标 Dockerfile 与 Kubernetes Kustomize 清单（见 Plan 022）。

## 常用命令

```bash
node scripts/check-deps.mjs
node scripts/typecheck-all.mjs
pnpm --filter @agent-meal/web build
npx vitest run test/e2e/distributed
```

## 实施步骤

### Step 1: 重构 `apps/server` 为纯无状态 Core API

按新异步端口与中间件改造 `apps/server` 组装根与全部路由：
- 认证鉴权、库存/餐史/采购/画像/PendingAction 确认路由接入 PG RLS 作用域仓储与 `Idempotency-Key` 中间件；
- 落地小票预签名与异步 `202` 提交/进度查询/SSE 路由、对话异步指令投递与跨副本 `afterSeq` SSE 续流路由、账号额度与管理员调额路由；
- 接入 `/healthz`、`/readyz`、优雅停机与异步 `StdoutJsonLogSink`。

**Verify:** `pnpm --filter @agent-meal/server typecheck` → 退出码 0。

### Step 2: 实现 `apps/worker-agent` 与 `apps/worker-receipt`

1. 初始化 `apps/worker-agent`：实现 Kafka 指令消费、Redis 会话锁与租约续期、流式事件顺序发布、显式取消响应、额度结算/退还及 Worker 健康检查与优雅停机；
2. 初始化 `apps/worker-receipt`：实现 Kafka `receipt.jobs` 消费、PG `receipt_jobs` 幂等抢占、MinIO 拉取 + 零信任校验、异步 `ReceiptPipeline` 执行与算子进度实时广播、草稿落库与缓存命中退费。

**Verify:** `pnpm --filter @agent-meal/worker-agent typecheck` 且 `pnpm --filter @agent-meal/worker-receipt typecheck` → 退出码 0。

### Step 3: 实现 `apps/worker-async`（Outbox）与 `apps/cron`

1. 初始化 `apps/worker-async`：实现 Outbox Relay（`FOR UPDATE SKIP LOCKED` 批量转发至 Kafka 并标记 `published_at`）与领域事件消费者（上下文滚动压缩 + 乐观锁防并发覆盖、临期 Webhook 投递与失败入 DLQ）；
2. 初始化 `apps/cron`：实现临期提醒扫描（写入 Outbox）、过期会话与 `pending_actions` 清理、原图留存与 MinIO 孤儿对象扫描清理，全入口加 Redis 互斥锁。

**Verify:** `pnpm --filter @agent-meal/worker-async typecheck` 且 `pnpm --filter @agent-meal/cron typecheck` → 退出码 0。

### Step 4: 适配 `apps/web` 前端交互与构建验证

1. 改造小票上传组件：保留客户端预压缩，切换为「请求 `/receipt-uploads/presign` → 直传 MinIO → 提交 `/receipt-jobs` → 订阅进度 SSE → 自动打开 `pending_review` 草稿核对页」；
2. 更新设置页与管理后台：替换每日次数配额展示为账号额度余额与流水，管理员后台改为管理用户账号额度与邀请码；
3. 验证 `ChatRunStore` 在无状态多副本 SSE 续流与显式取消下行为正常。

**Verify:** `pnpm --filter @agent-meal/web typecheck` 且 `pnpm --filter @agent-meal/web build` → 构建成功，退出码 0。

### Step 5: 运行多副本分布式全链路 E2E 验证

同时拉起 2 个 `apps/server` 实例（置于 Nginx 之后）+ `apps/llm-gateway` + `worker-agent` + `worker-receipt` + `worker-async` + Mock LLM Server + 基础设施容器，运行分布式 E2E 套件验证：
- 注册登录 → 预签名直传 MinIO → 异步小票识别进度与草稿确认入库（含恶意文件魔数拦截与缓存命中退费）；
- **跨实例 SSE 断线续流**：向 `api-1` 发起长对话流，中途终止 `api-1` 进程，客户端切至 `api-2` 按 `afterSeq` 零丢字接续至 `done`；
- 多副本并发会话锁（`409`）、Lua 滑窗限流（`429`）、`Idempotency-Key` 幂等重放、Outbox 异步压缩与 Webhook 零重复触发、CronJob 并发防重入。

**Verify:** `node scripts/check-deps.mjs`、`node scripts/typecheck-all.mjs` 且 `npx vitest run test/e2e/distributed` → 全部通过，退出码 0。

## 测试计划

- `test/e2e/distributed/multi-replica-sse-failover.test.ts`（跨副本 SSE 续流与杀 API 实例零丢字）
- `test/e2e/distributed/presigned-receipt-async-flow.test.ts`（预签名直传、异步 Worker 算子进度、魔数拦截、缓存退费、人工确认入库与过敏原红线）
- `test/e2e/distributed/outbox-cron-and-coordination.test.ts`（多副本并发锁、限流、幂等键、Outbox 异步压缩乐观锁、Webhook 与 CronJob 防重入）

## 完成标准（Done criteria）

- [ ] `apps/server`、`apps/worker-agent`、`apps/worker-receipt`、`apps/worker-async`、`apps/cron` 与 `apps/web` 全量类型检查与构建通过
- [ ] 多副本 E2E 实测证明强杀单个 API 实例不断流不丢字、直传零二进制穿透、Outbox 与定时任务零重复
- [ ] 人工确认门禁（`IntakeDraft` / `PendingAction`）与过敏原 100% 确定性拦截保持完整
- [ ] 已在 `docs/plans/README.md` 更新 Plan 021 状态

## STOP 条件

- 跨副本 SSE 续流在强杀 API 实例场景下出现丢帧、乱序或重复消息，必须立即停止排查 Kafka 分区/Redis 序号同步机制。
- 发现 `worker-agent` 或 `worker-receipt` 绕过人工确认门禁直接写库存，或漏传租户上下文破坏 RLS 隔离。
- 同一项 E2E 在尝试修复两次后依然失败。

## 维护备注（Maintenance notes）

- `apps/server`、`apps/worker-agent`、`apps/worker-receipt`、`apps/worker-async` 与 `apps/cron` 需同步登记到 `scripts/typecheck-all.mjs` 与根 `package.json` 脚本。
