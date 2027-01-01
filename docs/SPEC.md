# AgentMeal 系统规范（Unified Spec）

- **基线版本**：`1.0.11`（已冻结，2027-01-01）
- **定位**：云原生分布式食材管理与饮食决策 Agent 应用——拍小票管库存，聊两句定三餐。
- **架构决策（Why）**：完整历史与适用关系见 [adr/README.md](adr/README.md)；**实施计划（How）**：见 [plans/README.md](plans/README.md)。

---

## 1. 产品范围与不可变红线

- **目标用户**：单身或小家庭（1–4 人，Web/PWA 免本地安装自助注册使用）与 Docker Compose 自托管管理员（环境变量声明式初始化，统一托管模型池与额度）。不做商业在线支付、OAuth 联邦、原生 App、临床营养诊断或自动代下单。
- **核心产品闭环**：
  1. **低摩擦异步入库**：最多 4 张小票/订单截图经客户端 `<canvas>` 预压缩（长边 `<= 2048px`、`<= 600KB` 跳过、JPEG 0.85），通过同域 `/s3/` 预签名直传 MinIO；`worker-receipt` 运行三段式 10 算子管线并经 SSE 推送实时进度，落为 `pending_review` `IntakeDraft`，人工确认后单事务按批次（FEFO）写入库存并自动核销待买清单。
  2. **真实库存流式决策 Agent**：`worker-agent`（Pi SDK）按四层上下文与尾部在库快照（默认 Top-40）推理，经 `llm-gateway` 路由与跨 API 副本断线续流（`afterSeq`）输出可执行建议，采纳时以单事务复合卡 `meal_adopt` 原子记餐史并扣库存。
  3. **多用户强制隔离与账号额度**：PostgreSQL 16 `FORCE RLS` + 双角色隔离；用户凭「用户名 + 邮箱 6 位验证码 + 密码」自助注册获赠初始 Token Credits（预冻结 + 按真实用量多退少补结算，失败/取消/缓存命中全额退还），支持用户名或邮箱登录；首次登录提供可跳过 3 步新手引导。
  4. **临期主动轻推送**：支持飞书/企微/Bark/ntfy/通用 JSON 可选 Webhook，`cron reminders-sweep` + `outbox_events` + `worker-async` 每日有临期食材时至多推送 1 次（零后台模型消耗）。
- **五大硬红线（Fail-safe）**：
  1. **写前确认门禁**：外部 VLM/LLM 输出一律视为不可信数据；小票先落 `IntakeDraft`，Agent 写操作先落 `PendingAction`（`inventory_add`/`inventory_adjust`/`inventory_consume`/`meal_log_record`/`meal_adopt`/`profile_update`/`shopping_list_add`），未经用户确认绝不静默写入。
  2. **过敏原零穿透**：`beforeToolCall` 对提案执行确定性零豁免硬拦截；文本回复执行分句级否定语境消歧并在正向/不确定提及处追加安全警告；小票草稿阶段提前标红预警。
  3. **禁止编造库存**：仅引用 Tool 查证或实时快照中的真实库存与常备调料，缺料须明确说明。
  4. **四层上下文预算**：严禁把全量数据库或无裁剪历史塞入 Prompt；过敏原与忌口永不裁剪。
  5. **安全失败与脱敏**：密钥仅经 `AES-256-GCM` 信封加密落库（缺失主密钥 Fail-closed）；全链路经 `redact()` 脱敏后输出 JSON 日志至 `stdout`。

---

## 2. 分布式架构与模块边界

```mermaid
flowchart TB
  USER["Web / PWA (apps/web)"] -->|"HTTPS / SSE"| ING["Nginx (/api/*, /s3/*, SPA)"]
  ING --> API["apps/server (api-1, api-2)\n无状态 Core API / 鉴权 / 限流 / 幂等 / 预签名"]
  ING --> S3[("MinIO / S3")]
  API <--> PG[("PostgreSQL 16 + pgvector\nsystem / tenant FORCE RLS")]
  API <--> REDIS[("Redis 7\n锁 / 限流 / 幂等 / 会话缓存 / PubSub / Run缓冲")]
  API --> KAFKA[("Kafka 3.9 KRaft + DLQ")]
  KAFKA --> WA["apps/worker-agent (Pi SDK)"]
  KAFKA --> WR["apps/worker-receipt (ReceiptPipeline)"]
  PG -->|"outbox_events (SKIP LOCKED)"| WAS["apps/worker-async (压缩 / Webhook)"]
  KAFKA --> WAS
  CRON["apps/cron (bootstrap / reminders / cleanup)"] --> PG
  WA & WR & WAS --> GW["apps/llm-gateway (多厂商池 / 熔断 / Token限流 / 用量账本)"]
  GW --> LLM["外部 LLM / VLM"]
  GW --> PG
```

- **服务交付**：统一由 `docker-compose.yml` + 多目标 `Dockerfile` 交付（`bootstrap` 一次性初始化，支持 `--profile cron` 定时执行）；各服务暴露 `/healthz`、`/readyz` 并支持 `SIGTERM` 10s 优雅排空。
- **依赖边界（由 `pnpm check:deps` 强校验）**：
  - 严禁存在 `packages/fakes`；`packages/protocol` 零内部依赖；
  - `packages/core` 全部端口异步化（`Promise<T>`），禁引 UI/HTTP/DB/MQ/S3/Pi SDK；
  - `packages/adapters` 下 9 个同级子目录（`postgres`/`redis`/`kafka`/`s3`/`security`/`pi`/`webhook`/`llm-gateway-client`/`email`）互不直接导入；
  - `apps/web` 仅依赖 `@agent-meal/protocol`；`apps/server` 禁引 Pi SDK；`apps/llm-gateway` 禁引业务 Service 或 `server`；各 Worker/Cron 禁引 `server`。

### 核心 HTTP / SSE 契约（前缀 `/api/v1/`，内部网关 `/internal/v1/`）

统一错误格式：`{ error: { code, message, retryable, details? } }`。关键写接口支持 `Idempotency-Key`（同载荷重放，改载荷 `409 IDEMPOTENCY_CONFLICT`）。

| 领域 | 端点 | 关键约束 |
| --- | --- | --- |
| 认证与开关 | `GET /auth/status`、`POST /auth/register/email-code`、`POST /auth/{register,login,logout}` | Redis 滑窗限流（`429`）；受 `AUTH_REGISTRATION_ENABLED`（`403`）与 `AUTH_EMAIL_VERIFICATION_ENABLED`（默认 `true`，未配发信 Fail-closed `503`）控制；支持用户名或邮箱登录；签发 `HttpOnly` Cookie 并发放初始 Credits |
| 小票异步入库 | `POST /receipt-uploads/presign`、`POST /receipt-jobs`、`GET /receipt-jobs/:id[/stream]`、`GET /intake-drafts/:id`、`POST /intake-drafts/:id/confirm` | 1–4 张、单图 `<=10MB`、单用户未清理配额 `200MB`；同域 `/s3/` 直传；提交校验 `objectKey` 归属（`403`）并预冻结 100 Credits（`402`）返回 `202`；SSE 推送 `operator_progress`；确认单事务写库存、核销待买清单与写纠错 Diff（幂等） |
| 对话与门禁 | `GET/POST /conversations`、`GET/PATCH/DELETE /conversations/:id`、`POST .../messages`、`GET .../stream?afterSeq=N`、`POST .../cancel`、`PATCH .../working-context`、`POST /pending-actions/:id/decision` | Redis `conv:active` 防并发（`409 CONVERSATION_BUSY`）；单用户并发上限 3（`429`）；先 `SUBSCRIBE` 再 `LRANGE` 零丢帧续流；批准/拒绝幂等 |
| 库存与生活 | `GET/POST/PATCH/DELETE /inventory`、`GET/POST/PATCH/DELETE /shopping-list`、`POST /shopping-list/clear-purchased`、`GET/PUT /profile`、`GET/POST/DELETE /meal-logs` | PG `FORCE RLS` 隔离；库存一键快速核销支持前端 5s 撤销；画像支持 `completeOnboarding` |
| 提醒/隐私/额度 | `GET/PUT /settings/reminders`、`POST /settings/reminders/test`、`GET /credits`、`GET /privacy/receipts`、`POST /privacy/receipts/purge` | Webhook 凭据 `AES-256-GCM` 入 `user_secrets` 且绝不回传明文；测试发送限流（5 次/60s）；清理原图保护 `pending_review` 草稿 |
| 管理后台 | `GET /admin/overview`、`GET/PATCH /admin/users`、`POST /admin/users/:id/credits` | 强校验 `role === "admin"`；禁用账号即时吊销会话、清 Redis 缓存并取消活跃 Run |
| 内部网关与探针 | `POST /internal/v1/{chat/stream,vision/extract,summarize,embeddings}`、`GET /healthz`、`GET /readyz` | 网关强制恒定时间校验 `X-Internal-Token`（`401`/`403`），落账 `llm_usage_ledger` |

---

## 3. 安全与信任边界

- **HTTP 边缘防护**：Nginx 统一反代并透传 `X-Forwarded-Proto`（`AGENTMEAL_TRUST_PROXY=1` 自动加 `Secure` Cookie）；`apps/server` 强制 `CSP`（`connect-src 'self'`）、`nosniff`、`DENY`、`same-origin`、JSON 请求体 `1MB` 上限（`413`）及写请求同源校验（`403`）。
- **多租户强制隔离**：17 张租户表启用 `FORCE ROW LEVEL SECURITY`；`agentmeal_tenant`（`NOBYPASSRLS`）在每次读写事务内执行参数化 `SELECT set_config('app.current_user_id', $1, true)`，配合 `(user_id, id)` 复合外键与 4 个跨租户防护触发器；`agentmeal_system`（`BYPASSRLS`）仅限迁移、控制面、额度账本、Outbox 与 Cron。
- **凭证与密钥**：
  - 密码采用异步 `crypto.scrypt` + 16B 随机盐 + `timingSafeEqual`（含防枚举哑哈希）；会话表仅存 `SHA-256` 哈希并辅以 Redis 短 TTL 读缓存（故障安全降级回源 PG）。
  - 注册邮箱 6 位验证码在 Redis 仅存 `HMAC-SHA256` 摘要（10 分钟有效、60s 冷却、5 次错误锁定、Lua 原子消费，键名仅含邮箱 SHA-256 哈希）。
  - `user_secrets` 强制使用 `AGENTMEAL_SECRETS_MASTER_KEY`（32B Hex/Base64）执行 `AES-256-GCM` 信封加密（AAD 绑定主体），支持 `AGENTMEAL_SECRETS_PREVIOUS_MASTER_KEYS` 与 `pnpm secrets:rotate` 轮换；无主密钥时 Fail-closed 拒写。
  - 额度账本 `credit_accounts`/`credit_ledger` 仅系统角色可写，含行锁 `FOR UPDATE`、部分唯一幂等索引与 `CHECK (frozen_credits <= balance_credits)`。
- **零信任图片与出站 SSRF**：
  - `worker-receipt` 流式读取 MinIO 对象强制校验 `<=10MB` 与文件头魔数（JPEG/PNG/WebP），非法即失败并全额退费。
  - `WebhookUrlGuard` + `HttpWebhookSender` 在保存前与发信前双重校验：仅 `https://`、禁内嵌凭证与本地域名、全量 `dns.lookup({ all: true })` 拦截全部私网/回环/保留/云元数据 IPv4 & IPv6（含 IPv4-mapped）、禁用 3xx 重定向（`redirect: "error"`）、硬超时 `8s`、响应体限读 `<=4KB`；命中返回 `SSRF_BLOCKED`。
- **安全范围之外**：不防御宿主机 Root 越权、不替代临床过敏原诊断、不在后端进程内置公网 TLS/WAF（内部端口严禁裸露公网）。

---

## 4. 核心子系统设计

### 4.1 四层上下文与 Agent 编排

- **四层预算**：`L1` 静态人设与后台规则（~800 tokens，不可裁剪）→ `L2` 画像/临期 Top-10/近 5 天餐史（~1,200 tokens，过敏原与忌口永不裁剪）→ `L3` 会话 `WorkingContext`（~600 tokens）→ `L4` 滚动摘要 `ContextSummary` + 近 4 轮（8 条）消息 + 尾部动态在库快照（Top-40，确定性排序 `expires_at ASC, id ASC`，不落历史表保护 KV-Cache）+ Tool 结果（~5,400 tokens）。本地四分桶估算器：CJK `1.2`、全角标点 `1.0`、数字/JSON `0.5`、其他 ASCII `0.28`。
- **Tool 权限分级（全部 `snake_case`，单回合最多 6 轮，鼓励单轮并行）**：
  - **Read**：`inventory_search`、`inventory_list_expiring`、`meal_log_recent`、`profile_get`、`shopping_list_get`。
  - **SessionWrite**：`working_context_patch`（更新当餐约束与候选状态，UI 标签可随时移除）。
  - **MutateProposal（生成 `PendingAction`，`pending -> approved | rejected | expired`，24h 过期，审批幂等且扣减下限钳制为 0）**：`shopping_list_propose_add`、`inventory_propose_add`、`inventory_propose_adjust`、`inventory_propose_consume`、`meal_log_propose_record`、`meal_propose_adopt`、`profile_propose_update`。
- **异步滚动压缩**：未压缩消息达 `16` 条或 `4,500` tokens 时，同事务写入 `outbox_events(context.compaction_requested)`；`worker-async` 经 `llm-gateway` `/internal/v1/summarize`（`credits_charged = 0`，超时/失败降级为确定性摘要）生成摘要，并通过 `expectedPreviousCoveredUntilMessageId` 乐观锁防并发覆盖。

### 4.2 三段式小票算子管线（`ReceiptPipeline`）

- **Stage 1（`pre_process`）**：`BatchSelfDedupOp`（同批 SHA-256 去重）→ `ImageQualityGateOp`（纯 JS 头解析校验格式与宽高 `>=64px`）→ `ReceiptCacheLookupOp`（同租户指纹复用草稿，命中跳过 VLM 并全额退费）。
- **Stage 2（`extract`）**：`VlmExtractAndRepairOp`（退避重试、`extractJsonObject` 三级容错、逐条校验与残缺修复、损坏隔离计入 `droppedItemCount`；网关跨厂商低思考与 `maxTokens: 16384`）。
- **Stage 3（`post_process`）**：`ReceiptPiiScrubOp` → `NonFoodFilterOp`（防误杀袋装牛奶/盒装鸡蛋等）→ `IngredientCanonicalizeOp`（与采购核销共用标准名）→ `UnitAndQuantityCrossCheckOp` → `CrossImageOverlapDedupOp` → `ShelfLifeAndLocationEnrichOp` → `DraftAllergenFlagOp`。
- **可观测与治理**：落库 `ReceiptPipelineSummary`；确认入库计算 `DraftCorrectionDiff` 写审计；`apps/cron cleanup-orphan-objects` 负责 24h 孤儿宽限期清理、按天数留存清理及超时僵死 `receipt_jobs`（默认 `5m`）回收退费。

### 4.3 临期 Webhook 轻推送

- **通道格式**：支持 `feishu`（可选 HMAC-SHA256 `signingSecret` 签名与业务非零 `code` 判错）、`wecom`、`bark`、`ntfy`、`generic_json`；可选 `Authorization: Bearer <authSecret>`；单次至多推送 10 项临期/过期摘要，绝不含敏感 PII。
- **调度与退避**：`cron reminders-sweep` 持 Redis 分布式锁筛选到点且当日未发租户写入 `outbox_events(reminder.expiring_due)`，`worker-async` 消费投递；失败按 `+15m` → `+60m` → 当日上限 3 次退避，局部列更新防覆盖用户并发配置修改。

---

## 5. 数据库结构总览（PostgreSQL 16 + `pgvector`）

权威 DDL 见 `packages/adapters/src/postgres/migrations/0001_init.sql`–`0004_user_email_verification.sql` 与 `infra/postgres/init-roles.sql`（共 25 张表）：

| 分组 | 连接池 / 隔离 | 表清单 |
| --- | --- | --- |
| 控制面（3） | `systemPool`（`BYPASSRLS`） | `users`（含 `email`/`email_verified_at` 唯一索引）、`sessions`、`admin_audit_events` |
| 租户核心业务（16） | `tenantPool`（`FORCE RLS` + 复合外键） | `user_profiles`、`reminder_settings`、`receipt_images`、`receipt_jobs`、`intake_drafts`、`intake_draft_images`、`intake_draft_items`、`inventory_items`（含 FTS `search_tsv` + `vector(1536)`）、`shopping_list_items`、`meal_logs`、`conversations`、`messages`（含 FTS `search_tsv`）、`working_contexts`、`context_summaries`（含 `vector(1536)`）、`pending_actions`、`audit_events` |
| 租户密文（1） | `tenantPool`（`FORCE RLS`） | `user_secrets`（`AES-256-GCM` 信封密文） |
| 账本与发件箱（4） | `systemPool` 写 / 租户只读账本 | `credit_accounts`、`credit_ledger`、`llm_usage_ledger`、`outbox_events`（租户可 `INSERT`） |
| 迁移元表（1） | `systemPool` | `schema_migrations` |

---

## 6. 交付、测试与 E2E 验收矩阵

- **完成定义（DoD）**：通过 `pnpm check`（`check:docs`、`check:deps`、`typecheck`、`vitest`）、`pnpm eval:receipt-pipeline`（≥25 组黄金集：PII `0%`、过敏原召回 `100%`、非食品召回 `>=95%`、误杀 `<=2%`、单位 `>=90%`、多图去重 F1 `>=90%`）、`pnpm build` 与 `pnpm test:e2e:web`；行为变更须同步更新本文、测试与计划状态。
- **测试分层**：纯函数单测（零 fakes）+ 适配器容器集成测试（`packages/adapters/test/integration/`）+ 多副本分布式容器 E2E（`tests/e2e/distributed/`，仅以 `test/helpers/mock-llm-server.ts` 模拟外部 LLM）+ Playwright 浏览器 E2E（支持 `AGENTMEAL_E2E_BASE_URL` 直连 `docker compose`）。

| 场景 ID | 场景描述（给定条件 → 动作 → 预期结果） | 里程碑 | 测试文件路径 |
| --- | --- | --- | --- |
| `E2E-DIST-SSE-FAILOVER` | 向 `api-1` 发起长流式对话并读首批 `text_delta` 后强杀 `api-1` → 切 `api-2` 携 `afterSeq` 重连 `/stream` → 零丢字、零重复收齐并结算额度 | M12 | `tests/e2e/distributed/multi-replica-sse-failover.test.ts` |
| `E2E-DIST-PRESIGN-UPLOAD` | 申请 `/presign` → 直传 `/s3/` → 提交 `/receipt-jobs`（`202`）→ SSE 算子进度并落草稿 → 确认入库并核销清单；伪造魔数与缓存命中全额退费 | M12 | `tests/e2e/distributed/presigned-receipt-async-flow.test.ts` |
| `E2E-DIST-RLS-ISOLATION` | 用户 B 越权访问 A 资源返回 `404`、借用 A `objectKey` 返回 `403`，直连 `tenantPool` 无 `WHERE` 查询返回 0 行 | M12 | `tests/e2e/distributed/presigned-receipt-async-flow.test.ts` |
| `E2E-DIST-GATEWAY-FALLBACK` | 主模型连续 `429`/`500` 时自动熔断切备用提供商，且 `llm_usage_ledger` 记录 `fallback_used=true` 与真实成本 | M12 | `tests/e2e/distributed/outbox-cron-and-coordination.test.ts` |
| `E2E-DIST-OUTBOX-CRON` | `worker-async` 转发压缩（乐观锁、`credits_charged=0`）与提醒（SSRF 拦截 + 幂等）；`cron` 遵循分布式锁、24h 孤儿宽限期与超时退费 | M12 | `tests/e2e/distributed/outbox-cron-and-coordination.test.ts` |
| `E2E-INTAKE-DRAFT` | 预签名上传小票生成 `pending_review` 草稿 → 取消非食品并修改数量后确认 → 新增 `InventoryItem` 且草稿变 `confirmed` | M1 / M12 | `tests/e2e/distributed/presigned-receipt-async-flow.test.ts` |
| `E2E-INTAKE-IDEMPOTENCY` | 同一 `IntakeDraft` 连续提交两次确认 → 仅生效一次，第二次返回 `alreadyConfirmed: true` | M1 / M12 | `tests/e2e/distributed/presigned-receipt-async-flow.test.ts` |
| `E2E-INTAKE-FAILSAFE` | 上传伪造图片魔数或无效载荷 → `worker-receipt` 标 `failed`、库存零变更并全额退还冻结额度 | M1 / M12 | `tests/e2e/distributed/presigned-receipt-async-flow.test.ts` |
| `E2E-PENDING-ACTION-GATE` | Agent 生成 `meal_propose_adopt`（确认前零变更）→ 批准后原子扣库存与记餐史；重复批准幂等 | M1 / M12 | `tests/e2e/distributed/multi-replica-sse-failover.test.ts` |
| `E2E-ALLERGEN-GUARD` | 画像含「花生」时模型提议含花生提案 → 核心层硬拦截不落库并写 `allergen.blocked` 审计 | M2 / M12 | `tests/e2e/distributed/multi-replica-sse-failover.test.ts` |
| `E2E-CONTEXT-COMPACTION` | 会话达压缩阈值 → 同事务写 Outbox → `worker-async` 零扣费生成摘要且过期并发请求被乐观锁跳过 | M2 / M12 | `tests/e2e/distributed/outbox-cron-and-coordination.test.ts` |
| `E2E-SHOPPING-LIST-RECONCILE` | 待买项「番茄」在小票确认「西红柿」后原子标为 `purchased` 并关联 `linkedDraftId`，重复确认幂等 | M10 / M12 | `tests/e2e/distributed/presigned-receipt-async-flow.test.ts` |
| `E2E-EXPIRING-WEBHOOK-REMINDER` | 配置临期 Webhook 且有临期食材 → Cron 写 Outbox → `worker-async` 投递脱敏摘要，同日二次巡检幂等 | M10 / M12 | `tests/e2e/distributed/outbox-cron-and-coordination.test.ts` |
| `E2E-WEBHOOK-SSRF-BLOCK` | 配置 `http://`、`127.0.0.1`、`10.x`、`169.254.169.254` Webhook → 阻断返回 `SSRF_BLOCKED` 且无内网请求 | M10 / M12 | `tests/e2e/distributed/outbox-cron-and-coordination.test.ts` |
| `E2E-CONVERSATION-BUSY-LOCK` | 同会话并发两消息返回 `409 CONVERSATION_BUSY`；正文产出前 `POST /cancel` 全额退还冻结额度 | M6 / M12 | `tests/e2e/distributed/multi-replica-sse-failover.test.ts` |
| `E2E-SELF-AUTH-QUOTA` | 邮箱 6 位验证码（或关验证）自助注册获初始额度并支持用户名/邮箱登录 → 耗尽 `402` → 管理员调额恢复（关注册 `403`、未配发信 `503`） | M4 / M12 / v1.0.1 / v1.0.11 | `tests/e2e/distributed/presigned-receipt-async-flow.test.ts` |
| `E2E-RATE-LIMIT-AND-IDEMPOTENCY` | 跨副本滑窗限流返回 `429`；`Idempotency-Key` 同载荷重放、改载荷返回 `409 IDEMPOTENCY_CONFLICT` | M12 | `tests/e2e/distributed/outbox-cron-and-coordination.test.ts` |
| `E2E-WEB-CORE-FLOW` | 浏览器完整闭环：预签名小票确认入库 → 流式推荐 → 工作记忆标签管理 → 确认卡片扣减库存 | M2 / M12 | `tests/e2e/web-core-flow.spec.ts` |
| `E2E-WEB-MULTI-USER-FLOW` | 管理员查看 Gateway 就绪 → 新用户自助注册入库对话看额度流水 → 管理员调额与禁用用户 | M5 / M12 / v1.0.1 | `tests/e2e/web-multi-user.spec.ts` |
| `E2E-WEB-EMAIL-VERIFICATION` | 浏览器获取邮箱验证码倒计时 → 错误码提示剩余次数 → 正确码完成注册 → 登出后邮箱登录 → 后台可见已核验邮箱 | v1.0.11 | `tests/e2e/web-multi-user.spec.ts` |
| `E2E-WEB-ONBOARDING` | 新用户首登自动弹出 3 步新手引导 → 保存直达拍小票 → 刷新不重弹且支持设置页重开与跳过 | M9 / M12 / v1.0.1 | `tests/e2e/web-onboarding.spec.ts` |
| `E2E-WEB-MULTI-IMAGE-INTAKE` | 多选 2 张超大 PNG → 客户端 `<canvas>` 预压缩并排队直传合并识别 → 确认后全部入库 | M9 / M12 | `tests/e2e/web-intake-multi-image.spec.ts` |
| `E2E-WEB-SHOPPING-AND-REMINDERS` | 对话确认加购 → 小票确认自动划掉并展示徽章 → 设置页配置飞书签名密钥（掩码回显）并测试推送 | M10 / M12 | `tests/e2e/web-shopping-and-reminders.spec.ts` |
| `E2E-WEB-CHAT-PERSISTENCE` | 慢流式生成中切库存页/切会话/新建对话并行互不串台 → 刷新按 `afterSeq` 续流 → 支持单会话停止 | v0.5.6 / M12 | `tests/e2e/web-chat-persistence.spec.ts` |

---

## 7. 术语、已关闭问题、参考项目与版本历史

### 核心术语

`InventoryItem`（按购买批次 FEFO 存储的食材条目）· `ReceiptImage` / `ReceiptJob` / `IntakeDraft` / `IntakeDraftItem`（MinIO 凭证原图、异步识图任务与待核对草稿）· `UserProfile` / `PantryStaple`（长期画像与常备调料）· `MealLog`（餐食记录）· `Conversation` / `WorkingContext` / `ContextSummary` / `ConversationRun`（会话、当餐工作记忆、滚动摘要与解耦后台运行）· `PendingAction`（写操作确认提案）· `CreditAccount` / `CreditLedgerEntry` / `LlmUsageLedger`（账号额度账户、额度流水与网关用量账本）· `OutboxEvent`（事务发件箱事件）· `ShoppingListItem`（待买清单项）· `ReminderSettings` / `WebhookUrlGuard` / `EncryptedSecretEnvelope`（临期提醒、SSRF 守卫与信封密文）· `ReceiptPipeline` / `ReceiptOperator` / `ReceiptPipelineSummary` / `DraftCorrectionDiff`（三段式小票算子管线与纠错闭环）· `EmailVerificationStore` / `EmailSender`（邮箱验证码与发信端口）。

### 已关闭调研结论（Open Questions）

`Q01`（历史 SQLite 选型，已由 ADR 0034 迁移 PG16）· `Q02`（Pi SDK 生命周期与工具 `snake_case` 命名 + 视觉低思考实测通过）· `Q03`（本地四分桶 Token 估算器校准，保留 16 条 / 4,500 tokens 压缩阈值）· `Q04`（同名不同单位食材按购买批次独立存 `InventoryItem`）。当前无阻塞未决问题。

### 参考项目

- [AgentHerd](https://github.com/zszz3/AgentHerd)（MIT）：文档先行起步与 ADR 治理结构。
- [Pi (`earendil-works/pi`)](https://github.com/earendil-works/pi)（MIT）：`@earendil-works/pi-agent-core` / `@earendil-works/pi-ai` 驱动 Agent Loop 与生命周期钩子（见 [ADR 0005](adr/0005-adopt-pi-sdk-for-agent-loop-and-model-runtime.md)）。
- [huashu-motion](https://github.com/alchaincyf/huashu-motion)（MIT）：离线生成 30 秒宣传 GIF 与配乐。

### 版本历史

每篇 `Accepted` 或 `Rejected` 的 ADR 均须登记于下表（由 `pnpm check:docs` 校验）。

| 版本 | 日期 | 里程碑 / 摘要 | ADR 变化 |
| --- | --- | --- | --- |
| 0.1.0 | 2026-12-06 | M0–M3（v1 单机版） | 接受 0001–0005 |
| 0.2.0 | 2026-12-06 | M4–M5（v2 多用户自托管） | 接受 0006–0007；0002 改为 `Superseded by 0006` |
| 0.2.1 | 2026-12-07 | M6（P0 生产加固） | 接受 0008–0010 |
| 0.2.2 | 2026-12-07 | M7（P1 质量与运维治理） | 接受 0011–0013 |
| 0.3.0 | 2026-12-08 | M8（饮食闭环体验升级） | 接受 0015–0016；拒绝 0014 |
| 0.3.1 | 2026-12-09 | M9（新手引导与多图入库） | 接受 0017–0018 |
| 0.4.0 | 2026-12-11 | M10（采购核销与临期 Webhook） | 接受 0019–0020 |
| 0.5.0 | 2026-12-13 | M11（单库 SQLite、密文密钥与灾备） | 接受 0021–0024 |
| 0.5.1 | 2026-12-13 | M11（统一管理员共享模型配置） | 接受 0025 |
| 0.5.2 | 2026-12-13 | M11（Webhook 凭据网关边界与轻巡检） | 接受 0026 |
| 0.5.3 | 2026-12-15 | 视觉低思考策略与 16384 输出上限 | 接受 0027 |
| 0.5.4 | 2026-12-15 | Streamdown 流式渲染、工具活动条与 L1 风格 | 接受 0028–0029 |
| 0.5.5 | 2026-12-15 | 尾部在库快照与工具并行收敛 | 接受 0030 |
| 0.5.6 | 2026-12-22 | 对话后台解耦与断线续流 | 接受 0031 |
| 0.6.0 | 2026-12-25 | 三段式小票算子管线与离线黄金评测集 | 接受 0032–0033 |
| 1.0.0 | 2026-12-25 | 云原生分布式基线（PG RLS / MinIO / Kafka / Redis / Gateway / Credits） | 接受 0034–0041；0006/0008/0026/0031 改为 `Superseded by 0037`；0021/0023/0024 改为 `Superseded by 0034`；0010/0025 改为 `Superseded by 0039` |
| 1.0.1 | 2026-12-25 | 开放自助注册与声明式管理员初始化 | 接受 0042 |
| 1.0.2 | 2026-12-25 | 抽离一次性 `cron bootstrap` 入口 | 接受 0043 |
| 1.0.3 | 2026-12-25 | 移除无写入口的 `system_secrets` 表 | 接受 0044 |
| 1.0.4 | 2026-12-25 | 剥离 API 静态前端托管交由 Nginx | 接受 0045 |
| 1.0.5 | 2026-12-25 | 拆分 API 领域路由并移除 Webhook 内存缓存 | 接受 0046 |
| 1.0.6 | 2026-12-25 | 容器默认监听 `0.0.0.0` 并移除 `cloudflared` 侧车 | 接受 0047 |
| 1.0.7 | 2026-12-25 | Redis 活跃会话读缓存并理顺 ADR 0013 | 接受 0048；0013 改为 `Superseded by 0034` |
| 1.0.8 | 2026-12-26 | 统一 Docker Compose 交付并移除 Kubernetes 清单 | 接受 0049；0040 改为 `Superseded by 0049` |
| 1.0.9 | 2026-12-27 | Web UI 双主题与侧栏重构 | 接受 0050–0051 |
| 1.0.10 | 2026-12-29 | 极简单主舞台对话外壳并移除会话归档 | 接受 0052；0051 改为 `Superseded by 0052` |
| 1.0.11 | 2027-01-01 | 注册邮箱 6 位验证码、SMTP/Resend 发信与用户名/邮箱双登录 | 接受 0053 |
