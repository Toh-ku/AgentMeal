# 02. 架构规范

适用 ADR：[0001](../adr/0001-record-architecture-decisions.md)、[0003](../adr/0003-vlm-draft-confirm-ingestion.md)、[0004](../adr/0004-four-layer-context-and-tool-gate.md)、[0005](../adr/0005-adopt-pi-sdk-for-agent-loop-and-model-runtime.md)、[0009](../adr/0009-http-hardening-model-timeouts-and-sse-keepalive.md)、[0017](../adr/0017-first-run-user-onboarding-in-profile.md)、[0018](../adr/0018-client-receipt-precompression-and-multi-image-merge.md)、[0019](../adr/0019-shopping-list-and-receipt-reconciliation.md)、[0020](../adr/0020-expiring-webhook-reminder-and-ssrf-guard.md)、[0022](../adr/0022-encrypted-secret-tables-with-key-rotation.md)、[0032](../adr/0032-operator-based-receipt-intake-pipeline.md)、[0034](../adr/0034-adopt-postgresql-with-rls-and-async-ports.md)、[0035](../adr/0035-adopt-minio-object-storage-and-presigned-direct-upload.md)、[0036](../adr/0036-adopt-kafka-event-bus-and-redis-coordination.md)、[0037](../adr/0037-decompose-stateless-api-async-workers-and-cronjob.md)、[0038](../adr/0038-extract-stateless-llm-gateway-with-usage-ledger.md)、[0039](../adr/0039-replace-daily-count-quota-with-account-token-credits.md)、[0041](../adr/0041-remove-fakes-and-test-against-real-containers.md)、[0042](../adr/0042-self-service-registration-and-declarative-admin.md)、[0043](../adr/0043-extract-one-shot-bootstrap-command.md)、[0044](../adr/0044-remove-unused-system-secrets-store.md)、[0045](../adr/0045-remove-static-web-hosting-from-api.md)、[0046](../adr/0046-split-api-routes-and-drop-webhook-memory-cache.md)、[0047](../adr/0047-simplify-container-bind-host-and-drop-cloudflared.md)、[0048](../adr/0048-redis-session-cache-and-supersede-adr-0013.md)、[0049](../adr/0049-standardize-docker-compose-delivery-and-drop-kubernetes.md)、[0053](../adr/0053-email-verification-for-registration.md)。

## 1. 系统拓扑与分层数据流

AgentMeal v1.0.0 采用**云原生无状态多副本分布式架构**，将交互入口、Agent 推理循环、小票识别管线、Outbox 异步后处理、定时巡检与多厂商模型路由拆解为独立可水平扩缩容的服务单元，并以 PostgreSQL（`FORCE RLS` + 双角色隔离）、MinIO 对象存储、Kafka（KRaft）与 Redis 作为标准底座。

```mermaid
flowchart TB
  USER["手机 / 桌面浏览器（apps/web PWA）"] -->|"HTTPS / SSE"| ING["Nginx 反向代理\nSSE proxy_buffering off + /s3/ 同域反代"]

  ING -->|"/api/* (负载均衡)"| API["apps/server (api-1, api-2...)\n无状态 Core API / 鉴权 / 限流 / 幂等 / 预签名"]
  ING -->|"/s3/* (直传 MinIO)"| S3[("MinIO / S3\n凭证原图对象存储")]
  ING -->|"静态资源"| WEB["apps/web\nReact + Vite SPA"]

  API <-->|"事务 / RLS 查询"| PG[("PostgreSQL 16 + pgvector\nagentmeal_system / agentmeal_tenant FORCE RLS")]
  API <-->|"锁 / 限流 / 幂等 / 会话缓存 / Run缓冲 / PubSub"| REDIS[("Redis\n低延迟协同 & 实时事件通道")]
  API -->|"conversation.commands / receipt.jobs"| KAFKA[("Kafka KRaft\n异步事件总线 & DLQ")]

  KAFKA -->|"conversation.commands"| WA["apps/worker-agent\nPi SDK Agent Loop + Tool 门禁"]
  KAFKA -->|"receipt.jobs"| WR["apps/worker-receipt\n三段式 ReceiptPipeline + 魔数校验"]
  PG -->|"outbox_events (SKIP LOCKED)"| WAS["apps/worker-async\nOutbox Relay / 上下文压缩 / Webhook 投递"]
  KAFKA -->|"outbox.events"| WAS
  CRON["apps/cron (bootstrap / cron CLI)\nbootstrap / reminders-sweep / cleanup-expired / cleanup-orphan-objects"] -->|"Redis 分布式锁 + Outbox"| PG

  WA -->|"/internal/v1/chat/stream"| GW["apps/llm-gateway\n多厂商池 / 熔断降级 / Token 限流 / 用量账本"]
  WR -->|"/internal/v1/vision/extract"| GW
  WAS -->|"/internal/v1/summarize"| GW
  GW -->|"OpenAI / Anthropic 兼容协议"| LLM["外部大模型池（Primary / Backup）"]
  GW -->|"llm_usage_ledger"| PG

  WA -->|"PUBLISH conv:events & RPUSH"| REDIS
  WR -->|"PUBLISH receipt:job:<id>"| REDIS
  WR <-->|"GetObject / 魔数校验"| S3
  CRON <-->|"24h 孤儿清理"| S3
```

### 核心主路径 A：预签名直传与异步小票入库

1. `apps/web` 选择单张或分段多张（最多 4 张）图片并在浏览器端预压缩后，向 `apps/server` 请求 `POST /api/v1/receipt-uploads/presign`。服务端校验张数、MIME、单图 `10MB` 上限及单用户未清理原图配额（默认 `200MB`），签发同域 `/s3/...` 预签名 `PUT` URL（绑定 `Content-Type` 与精确 `ContentLength`）。
2. 浏览器并行直接 `PUT` 上传至 Nginx `/s3/`（代理至 MinIO，二进制流完全绕过 Core API）。
3. 浏览器调用 `POST /api/v1/receipt-jobs`（支持 `Idempotency-Key`）。`apps/server` 校验 `objectKey` 正则防穿越与归属、`headObject` 核实字节数、调用 `CreditService.freezeForVision()` 预冻结视觉额度，落库 `receipt_jobs`（`queued`）并向 Kafka `receipt.jobs` 投递任务后立即返回 `202 Accepted`。
4. `apps/worker-receipt` 消费任务，幂等抢占 `receipt_jobs` 后从 MinIO 拉取对象流并执行零信任文件头魔数/大小校验；随后运行三段式 `ReceiptPipelineRunner`（通过 Redis Pub/Sub `receipt:job:<jobId>` 实时向 API SSE 推送 `operator_progress`），未命中缓存时通过 `GatewayVisionIntakeProvider` 调用 `apps/llm-gateway`。
5. 管线完成后落库 `pending_review` `IntakeDraft` 并更新任务为 `succeeded`，按 `llm_usage_ledger` 中 `correlation_id = jobId` 的实际费用结算 `CreditService.settleFromUsage()`；若命中哈希缓存或识别失败，自动全额退还冻结额度（`refundOnFailureOrCacheHit()`）。
6. 用户在 Web 界面核对微调后调用 `POST /api/v1/intake-drafts/:id/confirm`，单事务写入 `inventory_items`、核销 `shopping_list_items` 并记录 `DraftCorrectionDiff` 审计。详见 [07-vlm-receipt-intake.md](07-vlm-receipt-intake.md)。

### 核心主路径 B：跨副本 Agent 对话与 Outbox 上下文压缩

1. `apps/web` 调用 `POST /api/v1/conversations/:id/messages`。`apps/server` 在 Redis 原子注册会话活跃锁 `conv:active:<userId>:<conversationId>`（并发返回 `409 CONVERSATION_BUSY`）与单用户活跃并发集合 `user:active_runs:<userId>`（默认上限 3，超限返回 `429`），预冻结聊天额度（`freezeForChat()`），写入 `ConversationCommandEvent` 到 Kafka `conversation.commands`，并**先订阅** Redis Pub/Sub `conv:events:<runId>` 再合并 `LRANGE run:events:<runId>`，向客户端输出带单调 `id: <seq>` 的 SSE 流。
2. `apps/worker-agent` 消费命令，持有 Redis 分布式锁 `conv-lock:<userId>:<conversationId>`（30s TTL、每 10s 自动续约）并监听 `conv:cancel:<conversationId>` 与 `run:cancel:<runId>` 取消信号；在 `runAsTenant(userId)` 事务上下文下通过 `packages/core/context` 拼装四层上下文与尾部在库快照，经 Pi SDK（`@earendil-works/pi-agent-core`）+ `GatewayClient` 调用 `apps/llm-gateway` 执行受控 Tool Loop。
3. 每个流式帧同步发布至 Kafka `conversation.events`、Redis List `run:events:<runId>` 与 Pub/Sub `conv:events:<runId>`；即使当前连接的 `api-1` 宕机，客户端切至 `api-2` 调用 `GET /api/v1/conversations/:id/stream?afterSeq=N` 仍可零丢字、零重复续流直至终态。
4. 回合结束落库消息后，若满足压缩阈值，在**同一 PostgreSQL 事务**内写入 `outbox_events`（`context.compaction_requested`），并依据 `llm_usage_ledger` 中 `correlation_id = runId` 的累计费用结算额度（若在产出正文前显式取消或上游失败则全额退费）。
5. `apps/worker-async` 通过 `FOR UPDATE SKIP LOCKED` 拉取 `outbox_events` 转发至 Kafka `outbox.events` 并执行 `ContextCompactor`（调用 `apps/llm-gateway` `/internal/v1/summarize`，系统记账 `credits_charged = 0`，配合 `context_summaries` 乐观锁防并发覆盖）。详细机制见 [05-agent-context.md](05-agent-context.md)。

## 2. 服务与进程单元

| 服务 / 进程 | 职责 | 状态与扩缩容特性 |
| --- | --- | --- |
| `apps/server`（Core API） | 托管 `/api/v1/*` HTTP + SSE 接口、Cookie 会话鉴权、Redis 限流/幂等/活跃会话缓存、MinIO 预签名、Credit 预冻结与写操作审批；暴露 `/healthz` 与 `/readyz` | 完全无状态，支持多副本水平扩容（Docker Compose `api-1`/`api-2`），收到 `SIGTERM` 后 10s 优雅排空 |
| `apps/llm-gateway`（LLM 网关） | 托管 `/internal/v1/{chat/stream,vision/extract,summarize,embeddings}`；管理多厂商 Provider Pool、滑动窗口熔断器与自动降级、Redis Token 级限流与 `llm_usage_ledger` 落账 | 完全无状态，校验 `X-Internal-Token`；支持独立水平扩容 |
| `apps/worker-agent` | 消费 Kafka `conversation.commands`，执行四层上下文拼装、Pi SDK Agent Loop、`PendingAction` 门禁与过敏原硬拦截，实时发布有序 SSE 帧并结算对话额度 | 无状态消费者组，支持按分区横向扩容 |
| `apps/worker-receipt` | 消费 Kafka `receipt.jobs`（含 `.dlq`），零信任下载并校验 MinIO 图片魔数，运行三段式 `ReceiptPipelineRunner` 并推送算子进度，落库 `IntakeDraft` 并结算视觉额度 | 无状态消费者组，支持横向扩容 |
| `apps/worker-async` | 轮询转发 PG `outbox_events` 至 Kafka `outbox.events`（含 `.dlq`），异步执行 `context.compaction_requested` 摘要压缩与 `reminder.expiring_due` Webhook 投递 | 无状态中继与消费者，Webhook 凭据按需直查 PG 解密 |
| `apps/cron` | 一次性初始化（`bootstrap`）与定时批处理 CLI：`reminders-sweep`、`cleanup-expired`、`cleanup-orphan-objects`（含超时 `receipt_jobs` 回收退费与 24h MinIO 孤儿宽限期清理） | Docker Compose `bootstrap` 服务 / `cron` profile（配合宿主机定时调度）+ Redis 分布式锁防重入 |
| `apps/web` | React + Vite + Tailwind 响应式 SPA / PWA（支持浏览器端图片预压缩、MinIO 直传、SSE 进度条与断线续流） | 静态资源由独立 `web` 容器或前置 Nginx 托管，不直连任何后端存储 |

## 3. 模块结构与依赖边界

```text
apps/
  server/                 # 无状态 Core API 服务（Composition Root）
  llm-gateway/            # 无状态多厂商 LLM 路由、熔断与成本账本服务（Composition Root）
  worker-agent/           # 对话推理消费 Worker（Composition Root）
  worker-receipt/         # 异步小票识别消费 Worker（Composition Root）
  worker-async/           # Outbox 中继、上下文压缩与 Webhook 投递 Worker（Composition Root）
  cron/                   # 定时任务 CLI（Composition Root）
  web/                    # React + Vite + Tailwind 响应式前端
packages/
  protocol/               # 共享 Zod Schema、实体/API/事件契约与错误码（零内部依赖）
  core/                   # 领域服务、CreditService、ReceiptPipeline、四层上下文引擎、TraceContext、脱敏器与异步端口定义
  adapters/               # postgres / redis / kafka / s3 / security / pi / webhook / llm-gateway-client / email 具体适配器
tests/
  fixtures/               # 脱敏黄金小票评测集（receipt-golden-dataset.ts）与离线夹具
  e2e/distributed/        # 针对真实 PG/Redis/Kafka/MinIO 容器的多副本分布式 E2E
  e2e/web-*.spec.ts       # Playwright 浏览器端到端 E2E
```

依赖方向铁律（由 `node scripts/check-deps.mjs` 自动强制校验）：

- **彻底移除 `packages/fakes`：** 仓库严禁存在 `packages/fakes` 或 `@agent-meal/fakes` 引用；测试采用纯函数单测、容器集成测试与协议级 `MockLlmServer`（见 [ADR 0041](../adr/0041-remove-fakes-and-test-against-real-containers.md)）。
- **`packages/protocol`：** 不依赖仓库内任何其他业务包，仅依赖 `zod`。
- **`packages/core`：** 仅依赖 `@agent-meal/protocol` 与自身 `src/ports/index.ts` 定义的异步端口接口（全部返回 `Promise<T>`），**严格禁止**导入 `node:sqlite`、`pg`、`ioredis`、`kafkajs`、`@aws-sdk/*`、`hono`、`react`、`@earendil-works/pi-*`、`@agent-meal/adapters` 或任何 `apps/*`。
- **`packages/adapters`：** 9 个同级子目录（`postgres`、`redis`、`kafka`、`s3`、`security`、`pi`、`webhook`、`llm-gateway-client`、`email`）之间**严禁相互导入**，全部仅依赖 `@agent-meal/core` 与 `@agent-meal/protocol`，由各 `apps/*` 组装根注入串联。
- **应用进程边界：** `apps/web` 仅依赖 `@agent-meal/protocol`；`apps/server` 禁止导入 `@earendil-works/pi-*`；`apps/llm-gateway` 禁止导入 `@agent-meal/server`、业务领域服务（`InventoryService`、`AgentService`、`CreditService` 等）或 `@earendil-works/pi-agent-core`；各 Worker / Cron 禁止导入 `@agent-meal/server`。

## 4. 核心 HTTP / SSE 协议与幂等契约

- **统一前缀与错误格式：** 外部接口前缀 `/api/v1/`；错误统一为 `{ error: { code, message, retryable, details? } }`；内部网关前缀 `/internal/v1/`（强制校验 `X-Internal-Token`）。
- **分布式请求幂等：** `POST /api/v1/receipt-jobs` 等关键写接口支持标准请求头 `Idempotency-Key`（基于 `RedisIdempotencyStore` 原子状态机跨副本共享：同键同载荷重放原响应，同键改载荷返回 `409 IDEMPOTENCY_CONFLICT`）；`confirmDraft` 与 `decidePendingAction` 在 PostgreSQL 事务层保持天然幂等。

| 端点 | 用途 | 关键约束 |
| --- | --- | --- |
| `POST /api/v1/receipt-uploads/presign` | 申请 MinIO 预签名直传 PUT URL | 校验张数（`1–4`）、MIME、单图 `<= 10MB` 与用户未清理原图配额（`200MB`）；返回 `/s3/` 同域地址与 `{ "Content-Type" }` 签名头 |
| `POST /api/v1/receipt-jobs` | 提交异步小票识别任务 | 校验 `objectKey` 正则与归属、`headObject`、预冻结视觉额度；投递 Kafka `receipt.jobs` 返回 `202 Accepted`；支持 `Idempotency-Key` |
| `GET /api/v1/receipt-jobs/:id`、`GET /api/v1/receipt-jobs/:id/stream` | 查询任务状态与订阅 SSE 算子实时进度 | 先订阅 Redis `receipt:job:<id>` 再读库防竞态；推送 `job_status`、`operator_progress`、`job_completed`、`job_failed` |
| `POST /api/v1/intake-drafts/:id/confirm` | 确认草稿入库并核销采购清单 | PG 单事务写库存、核销 `shopping_list_items` 与记录纠错 Diff，幂等 |
| `GET / POST / PATCH / DELETE /api/v1/inventory` | 食材库存列表、筛选、手动新增、编辑与核销 | PG `FORCE RLS` 租户隔离；支持位置、状态与临期过滤 |
| `GET / POST / PATCH / DELETE /api/v1/shopping-list`、`POST /clear-purchased` | 采购待买清单管理与清理已购项 | 支持与小票确认单事务自动核销联动 |
| `GET / PUT /api/v1/settings/reminders`、`POST /test` | 配置临期 Webhook 与触发测试发送 | `user_secrets` 密文保存，按需直查 PG 解密；强制 SSRF 校验与限流 |
| `GET / PUT /api/v1/profile`、`GET / POST / DELETE /api/v1/meal-logs` | 用户画像（含过敏原与新手引导状态）与餐史管理 | 过敏原变更写审计事件；支持 `completeOnboarding` |
| `GET / POST /api/v1/conversations`、`GET / PATCH / DELETE /api/v1/conversations/:id` | 会话列表（含 Redis `activeConversationIds`）、详情（含 `activeRun`）、重命名、归档与删除 | 活跃运行中的会话禁止删除（`409 CONVERSATION_BUSY`） |
| `POST /api/v1/conversations/:id/messages`、`GET .../stream?afterSeq=N`、`POST .../cancel` | 发起后台对话、跨副本断线续流与显式取消 | `conv:active` 锁防并发（`409`）；单用户并发上限 3（`429`）；先 `SUBSCRIBE` 再 `LRANGE` 零丢帧续流 |
| `PATCH /api/v1/conversations/:id/working-context`、`POST /api/v1/pending-actions/:id/decision` | 更新当餐约束与批准/拒绝待确认写操作 | 批准支持微调参数，PG 单事务执行并幂等 |
| `GET /api/v1/credits` | 查询当前账号 Token 余额、冻结中额度与近期流水 | 数据源自 `credit_accounts` & `credit_ledger` |
| `GET /api/v1/privacy/receipts`、`POST /api/v1/privacy/receipts/purge` | 原图占用统计与手动清理已确认/失败原图 | 物理删除 MinIO 对象并保留元数据，保护 `pending_review` 草稿 |
| `GET /api/v1/auth/status`、`POST /api/v1/auth/register/email-code`、`POST /api/v1/auth/{register,login,logout}` | 认证与开关查询、注册邮箱 6 位验证码发送、自助注册、用户名/邮箱账密登录与退出 | 跨副本 Redis 滑窗限流（IP + 邮箱双维度，`429`）；受 `AUTH_REGISTRATION_ENABLED`（关闭 `403`）与 `AUTH_EMAIL_VERIFICATION_ENABLED`（默认 `true`，未配发信通道 Fail-closed 返回 `503`）控制；签发 `HttpOnly` Cookie 并发放初始额度 |
| `GET /api/v1/admin/overview`、`GET / PATCH /api/v1/admin/users`、`POST /api/v1/admin/users/:id/credits` | 管理员概览（探测 `llm-gateway/readyz`）、用户启停、用户额度增减 | 强校验 `role === "admin"`；管理员由环境变量声明式初始化；禁用用户即时吊销会话、清除会话缓存并取消活跃 Run |
| `GET /healthz`、`GET /readyz` | 进程存活与依赖就绪探针 | `/readyz` 检查 PG/Redis/Kafka/MinIO/Gateway，优雅停机期间返回 `503` |

## 5. 分布式基础设施与性能约束

- **PostgreSQL 16 + `pgvector`：** 双角色连接池分离（`agentmeal_system` 持 `BYPASSRLS` 负责迁移、控制面、额度账本与 Outbox 中继；`agentmeal_tenant` 持 `NOBYPASSRLS` 在每次查询/事务内强制 `SET LOCAL app.current_user_id` 触发 `FORCE RLS`），详见 [08-database-schema.md](08-database-schema.md)。
- **MinIO 对象存储：** 对象键规范为 `receipts/<userId>/<yyyy-mm>/<id>.<ext>`；所有上传经同域 Nginx `/s3/` 代理直传，支持单用户未清理体积上限（默认 `200MB`）及 `cron cleanup-orphan-objects` 24 小时宽限期清理。
- **Kafka KRaft + Redis：** Kafka 承载 `conversation.commands`、`conversation.events`、`receipt.jobs`（`.dlq`）与 `outbox.events`（`.dlq`），手动提交位点且禁用自动建 Topic；Redis 承载分布式锁（Lua 校验 ownerToken 续约/释放）、滑窗限流、请求幂等、活跃会话读缓存、有序事件流缓冲与实时 Pub/Sub。
- **可观测性与结构化日志：** 所有服务统一通过 `TraceContext`（`AsyncLocalStorage` 传递 `traceId`、`requestId`、`userId`、`service`）与 `StdoutJsonLogSink` 输出经 `redact()` 脱敏的单行 JSON 至标准输出（`stdout`），对接容器日志采集系统（见 [ADR 0049](../adr/0049-standardize-docker-compose-delivery-and-drop-kubernetes.md)）。
- **离线容错与推理上限：** 单次对话回合最多执行 **6 轮 Tool Calling**；外部模型不可用时，库存浏览、手动增删改、画像与餐史管理仍可独立正常使用。
