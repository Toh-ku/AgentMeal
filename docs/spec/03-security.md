# 03. 安全与信任边界

适用 ADR：[0001](../adr/0001-record-architecture-decisions.md)、[0003](../adr/0003-vlm-draft-confirm-ingestion.md)、[0004](../adr/0004-four-layer-context-and-tool-gate.md)、[0009](../adr/0009-http-hardening-model-timeouts-and-sse-keepalive.md)、[0012](../adr/0012-allergen-text-guard-negation-disambiguation.md)、[0015](../adr/0015-gate-conversational-inventory-mutations-via-pending-actions.md)、[0016](../adr/0016-adopt-atomic-meal-adopt-composite-action.md)、[0017](../adr/0017-first-run-user-onboarding-in-profile.md)、[0018](../adr/0018-client-receipt-precompression-and-multi-image-merge.md)、[0019](../adr/0019-shopping-list-and-receipt-reconciliation.md)、[0020](../adr/0020-expiring-webhook-reminder-and-ssrf-guard.md)、[0022](../adr/0022-encrypted-secret-tables-with-key-rotation.md)、[0032](../adr/0032-operator-based-receipt-intake-pipeline.md)、[0033](../adr/0033-receipt-pipeline-observability-feedback-diff-and-offline-eval.md)、[0034](../adr/0034-adopt-postgresql-with-rls-and-async-ports.md)、[0035](../adr/0035-adopt-minio-object-storage-and-presigned-direct-upload.md)、[0036](../adr/0036-adopt-kafka-event-bus-and-redis-coordination.md)、[0037](../adr/0037-decompose-stateless-api-async-workers-and-cronjob.md)、[0038](../adr/0038-extract-stateless-llm-gateway-with-usage-ledger.md)、[0039](../adr/0039-replace-daily-count-quota-with-account-token-credits.md)、[0042](../adr/0042-self-service-registration-and-declarative-admin.md)、[0044](../adr/0044-remove-unused-system-secrets-store.md)、[0046](../adr/0046-split-api-routes-and-drop-webhook-memory-cache.md)、[0047](../adr/0047-simplify-container-bind-host-and-drop-cloudflared.md)、[0048](../adr/0048-redis-session-cache-and-supersede-adr-0013.md)、[0049](../adr/0049-standardize-docker-compose-delivery-and-drop-kubernetes.md)、[0053](../adr/0053-email-verification-for-registration.md)。

AgentMeal 持有用户上传的小票/订单截图（可能含收货地址、手机号、支付尾号等隐私信息）、平台托管的大模型 API Key、用户 Webhook 密钥以及直接关联饮食安全的过敏原信息，同时允许 Agent 通过 Tool 提出状态变更。因此必须在网络入口、服务间边界、数据库引擎、对象存储与外部模型之间划定不可绕过的硬边界。

## 1. 信任边界

| 边界（从 → 到） | 必须强制执行的规则 |
| --- | --- |
| 浏览器客户端 / Nginx → `apps/server` & `/s3/` | 全站经 Nginx 反向代理统一终止 TLS 并对外暴露单一同源入口（API 走 `/api/*`，MinIO 预签名直传走 `/s3/*`）；`apps/server` 下发 `CSP`（`connect-src 'self'`）、`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: same-origin` 安全头；JSON 请求体强制 `1MB` 硬上限（`413`）；写操作校验同源 `Origin` 与 `Sec-Fetch-Site: cross-site`（拦截返回 `403`）；除 `/healthz`、`/readyz`、`/api/v1/health` 与 `/api/v1/auth/*` 外，所有接口强校验有效会话 Cookie（`AGENTMEAL_TRUST_PROXY=1` 时识别 `X-Forwarded-Proto` 自动加 `Secure` Cookie，并基于 `RedisSlidingWindowRateLimiter` 对登录/注册/测试提醒实施跨副本一致的防爆破限流 `429`）；关键写接口经 `RedisIdempotencyStore` 校验 `Idempotency-Key` 防重放与载荷篡改（`409 IDEMPOTENCY_CONFLICT`）。 |
| 多租户数据隔离（用户 A → 用户 B） | 17 张租户业务表在 PostgreSQL 启用 `ENABLE` + **`FORCE ROW LEVEL SECURITY`**，并拆分双数据库角色：`agentmeal_tenant`（`NOBYPASSRLS`）仅能读写匹配 `SET LOCAL app.current_user_id` 的行；即使独立单条只读查询也强制包裹在 `BEGIN READ ONLY` + `SELECT set_config('app.current_user_id', $1, true)` 中执行，连接归还连接池后会话变量自动清空，杜绝连接复用串户；可空跨表外键额外通过 4 个 PL/pgSQL 触发器阻断跨租户引用；`agentmeal_system`（`BYPASSRLS`）仅限控制面、额度结算、Outbox 中继与 Cron 巡检使用。管理员接口 `/api/v1/admin/*` 强校验 `role === "admin"`。 |
| 内部服务边界（Workers / API → `apps/llm-gateway`） | `/internal/v1/*` 内部模型接口强制校验 `X-Internal-Token`（使用 SHA-256 摘要 + `crypto.timingSafeEqual` 恒定时间比对，缺失 `401`、错误 `403`）；各业务服务与前端**完全不持有**上游 LLM API Key；`apps/llm-gateway` 独自从部署配置/Secret 加载厂商池，并通过 `X-Trace-Id`、`X-Request-Id`、`X-Correlation-Id` 与 `X-User-Id` 落账 `llm_usage_ledger`。 |
| 浏览器 → MinIO 对象存储（预签名直传） | `POST /api/v1/receipt-uploads/presign` 绑定 `userId` 前缀路径 `receipts/<userId>/<yyyy-mm>/<id>.<ext>`、唯一 `Content-Type` 白名单与精确 `ContentLength`；`POST /api/v1/receipt-jobs` 严格校验 `objectKey` 正则（禁止 `..` 与跨用户路径，越权返回 `403`）并通过 `headObject` 核实真实字节数；`apps/worker-receipt` 读取流时执行**零信任二次校验**（流式超 `10MB` 立即中断返回 `PAYLOAD_TOO_LARGE`，逐张检测图片文件头魔数，伪造魔数直接标记任务 `failed` 返回 `UNSUPPORTED_MEDIA_TYPE`）。 |
| `apps/web` → 敏感配置 | 最小权限暴露：前端永远无法回读明文 LLM API Key、Webhook URL/Secret 或用户密码哈希，严禁写入 `localStorage`/`sessionStorage`；普通用户仅见自身 `CreditAccount` 余额与流水，无任何模型密钥配置入口。 |
| 外部 VLM / LLM 返回 → `packages/core` | 外部模型返回（包括小票 JSON、Tool Call 参数、摘要 JSON 与自然语言回复）**一律视为不可信输入**，必须经 Zod Schema 严格校验；VLM 小票识别结果经三段式 `ReceiptPipeline` 条目级校验、强化脱敏与过敏原前置标记（`DraftAllergenFlagOp`）后，仍一律落为 `IntakeDraft` 待人工确认；模型发起的持久写操作只落为 `PendingAction`；顶层解析失败、全量条目不可恢复或触发过敏原红线时走安全降级，绝不自动放行。 |
| 小票/订单截图隐私 → 数据库 / 日志 / Prompt | VLM 提取 Prompt 明确指令**丢弃**收货人姓名、手机号、详细地址、支付账号与商户流水号；Stage 3 `ReceiptPiiScrubOp` 追加拦截 16–19 位银行卡号/尾号、长订单流水号、中文详细门牌地址模式与会员手机号；支持确认后一键清理、按天数清理及 Cron 24h 宽限期孤儿清理 MinIO 对象。 |
| `apps/server` / `apps/worker-async` → 外部 Webhook | 强制经 `WebhookUrlGuard` 执行保存前与发信前双重 SSRF 校验：默认仅允许 `https://`、禁止内嵌凭证与本地域名、强制解析目标全部 IPv4/IPv6 并拦截回环/私网/链路本地/云元数据段、禁用 3xx 重定向（`redirect: "error"`）、硬超时 `8s`；凭据经 `AES-256-GCM` 存入 `user_secrets`，按需直接从 PostgreSQL 解密读取，无进程内缓存脏读。 |

## 2. 密钥、凭据与额度防线

- **存储位置与强制信封加密：** 用户临期提醒 Webhook 凭据持久化至 PostgreSQL 专用密文表 `user_secrets`；写入前**必须**经外部环境变量 `AGENTMEAL_SECRETS_MASTER_KEY`（32 字节 Hex/Base64）执行 `AES-256-GCM` 静态信封加密（随机 12 字节 IV、认证标签、绑定表名与主体 ID 的 AAD 及 `key_id` 指纹，支持经 `AGENTMEAL_SECRETS_PREVIOUS_MASTER_KEYS` 与 `pnpm secrets:rotate` 平滑轮换主密钥）。**未配置有效主密钥时严禁写入或明文降级保存（Fail-closed）**；**严禁在数据库列、Git 仓库、日志或前端 `localStorage` 中存放任何明文密钥**。
- **访问范围：** 仅 `apps/llm-gateway` 从部署环境变量读取上游模型凭据；仅 `apps/server`（响应配置与测试发信）及 `apps/worker-async`（响应定时投递）按需解密 `user_secrets`，`packages/core` 与 `apps/web` 均不接触已存原始密钥；用户清空全部 Webhook 凭据时直接删除 `user_secrets` 行。
- **账号凭证安全：** 用户密码使用异步 `crypto.scrypt` + 16 字节随机盐派生存储，`crypto.timingSafeEqual` 校验，并在用户/邮箱不存在时对内置哑哈希执行等成本校验以消除账号枚举时序侧信道；注册邮箱验证码仅在 Redis 以 `HMAC-SHA256` 哈希短时留存（默认 10 分钟有效、60 秒重发冷却、5 次错误自动锁定失效、经 Lua 脚本原子校验消费防重放，且 Redis 键名仅含邮箱 SHA-256 摘要不落明文 PII）；会话 Token 仅向浏览器下发 `HttpOnly` Cookie，服务端 `sessions` 表仅存 `SHA-256` 哈希，并经 `RedisSessionCache` 以短 TTL（默认 `300s`）缓存活跃会话快照以降低 `systemPool` 读压（Redis 异常时安全降级回源 PostgreSQL）。
- **账号 Token 额度账本防线：** `credit_accounts` 与 `credit_ledger` 仅允许 `agentmeal_system` 写入（`agentmeal_tenant` 仅被授予 `SELECT` 权限且受 `FORCE RLS` 限制）；所有冻结、结算与退还均带部分唯一索引 `(user_id, reference_type, reference_id, type)` 防重放与双花，并发操作受 `SELECT ... FOR UPDATE` 行锁与 `CHECK (frozen_credits <= balance_credits)` 约束保护。
- **统一脱敏与结构化日志：** 所有服务通过 `TraceContext` + `StdoutJsonLogSink` 经 `redact()` 脱敏后输出 JSON 日志至 `stdout`，自动将已知密钥模式（如 `sk-...`、`AIza...`、Bearer Token）及键名包含 `KEY`、`TOKEN`、`SECRET`、`PASSWORD`、`AUTHORIZATION`、`PHONE`、`ADDRESS`、`VERIFICATION_CODE`、`SMTP_PASS`、`OTP` 的字段替换为 `«redacted»`，审计日志中的邮箱经 `maskEmail()` 脱敏输出。
- **最小展示：** 面向用户的错误提示仅说明可读原因与建议操作，绝不把底层堆栈、内部令牌、环境变量或上游供应商密钥倾倒给前端。

## 3. 失败行为（Fail-safe）

| 故障场景 | 系统必须表现出的行为 |
| --- | --- |
| VLM 识别小票超时、接口报错、返回非合规 JSON 或伪造魔数 | 瞬态错误在 Gateway 熔断降级与 Worker 有界退避重试；顶层非法、全量条目不可恢复或魔数非白名单时，标记 `receipt_jobs` 与草稿为 `failed`（写入脱敏 `errorMessage`），不写入任何库存数据，并由 `CreditService.refundOnFailureOrCacheHit()` 全额退还预冻结额度。 |
| 异步小票任务卡死在 `queued` / `processing`（如 Worker 异常崩溃） | `apps/cron cleanup-orphan-objects` 扫描超过 `RECEIPT_JOB_STALE_TIMEOUT_MS`（默认 5 分钟）的僵死任务，幂等标记 `MODEL_TIMEOUT` 失败、发布 SSE `job_failed` 通知并全额退还预冻结额度。 |
| 小票草稿条目命中 `UserProfile.allergens` | 管线 Stage 3 `DraftAllergenFlagOp` 复用 `checkAllergens()` 在草稿阶段为命中条目附加 `allergenWarnings` 预警标记，在人工核对界面显著标红提醒用户确认（不静默删改用户原始购买凭证）。 |
| Agent Tool Call 参数校验失败或命中 `UserProfile.allergens` | Tool 参数经 Zod 校验失败允许最多 1 次自修复，再次失败中止该 Tool；`beforeToolCall` 对含过敏原的提案执行零豁免硬拦截并写 `allergen.blocked` 审计；自然语言回复经 `checkAllergensInReplyText()` 执行分句级规避语境消歧，正向或不确定提及一律追加安全警告并写审计。 |
| 上下文摘要压缩失败、超时或并发冲突 | `worker-async` 的 `FallbackContextSummarizer` 在 Gateway 异常/超时时自动降级为 `DeterministicFallbackSummarizer`；并发乱序到达的压缩事件被 `context_summaries` 乐观锁（`expectedPreviousCoveredUntilMessageId`）安全跳过，绝不覆盖更新的摘要。 |
| API 副本宕机或客户端 SSE 断连 | `worker-agent` 独立继续推理并将有序帧写入 Redis List/PubSub 与 PG 消息表；客户端切换其他健康 API 副本携 `afterSeq` 重连 `/stream` 无缝续接；未产出正文前的显式取消或模型报错全额退还冻结额度。 |
| 用户可用 Token 额度不足或上游供应商故障 | `freezeForChat` / `freezeForVision` 不足时直接拒绝并返回 `402 INSUFFICIENT_CREDITS`；`apps/llm-gateway` 主供应商连续报错触发滑动窗口熔断器（`OPEN`）并无缝切换备用供应商继续服务；本地库存、手动入库、画像与餐史始终 100% 可用。 |
| 管理员禁用某用户账号或会话过期 | 立即在 PG 事务吊销该用户所有活跃会话，通过 Redis `user:sessions:<userId>` 集合索引批量清除其跨副本活跃会话缓存并向其全部活跃对话 Run 发送取消信号，后续请求统一返回 `401` 或 `403`。 |
| 临期 Webhook 目标命中私网/重定向或外网不可达 | 命中 SSRF 规则时直接阻断返回 `SSRF_BLOCKED` 且绝不发出内网请求；外网超时/失败仅将脱敏错误摘要写入 `reminder_settings.last_error` 与审计事件，不影响其他租户巡检。 |
| 启用邮箱验证但未配置发信通道或上游 SMTP/HTTP 异常 | 未配置发信通道时严格 Fail-closed 拒绝发码与注册返回 `503 SERVICE_UNAVAILABLE`；发信超时（`8s`）或失败时立即回滚重发冷却并返回 `503 EMAIL_DELIVERY_FAILED`，绝不静默跳过验证放行注册。 |

## 4. 审计与日志

- **记录内容（`audit_events` / `admin_audit_events` + `llm_usage_ledger` + `credit_ledger` + `StdoutJsonLogSink`）：**
  - 入库草稿创建、管线执行摘要（`intake_draft.pipeline_executed`）、确认、用户人工纠错摘要（`intake_draft.user_corrections`）与取消；
  - `PendingAction` 的创建、批准、拒绝与过期；`UserProfile` 过敏原与忌口变更；过敏原安全拦截事件；
  - 每次 `llm-gateway` 模型调用的唯一 `requestId`、`correlationId`（`runId`/`jobId`）、`traceId`、供应商、模型、是否降级（`fallbackUsed`）、Token 明细、TTFT、总耗时、USD 成本与结算 Credits；
  - 全链路 `traceId` 贯穿 API → Kafka → Worker → LLM Gateway 的结构化脱敏 JSON 日志输出至 `stdout`。
- **留存治理：** `apps/cron cleanup-expired` 按 `AGENTMEAL_AUDIT_RETENTION_DAYS`（默认 `180` 天）裁剪过期审计事件与已吊销会话。

## 5. 安全范围之外（Out of scope）

- **不防御同节点宿主机 Root 越权攻击：** 若攻击者已接管容器宿主机或直接持有 `agentmeal_system` 数据库密码与 `AGENTMEAL_SECRETS_MASTER_KEY`，本应用不试图替代基础设施层的 KMS、网络隔离或节点安全加固。
- **不替代医疗/临床过敏诊断：** 确定性过敏原校验基于用户自行维护的 `UserProfile.allergens` 名称与常见别名匹配，无法识别未标注的复合加工食品隐性成分；高敏人群仍需人工复核食品配料表。
- **不直接裸露后端无加密服务：** `apps/server` 与各内部 Worker / Gateway 自身不内置公网 TLS 终止或 WAF；容器内默认监听 `0.0.0.0` 且仅在私有网络可达，公网暴露必须通过 Nginx HTTPS 或宿主机外围反代/隧道接入，`apps/llm-gateway`、`Postgres`、`Redis`、`Kafka` 与 `MinIO` 端口严禁直接暴露公网。
