# 03. 安全与信任边界

适用 ADR：[0001](../adr/0001-record-architecture-decisions.md)、[0003](../adr/0003-vlm-draft-confirm-ingestion.md)、[0004](../adr/0004-four-layer-context-and-tool-gate.md)、[0006](../adr/0006-single-process-tenant-per-directory-multi-user.md)、[0008](../adr/0008-tenant-pool-refcount-conversation-lock-and-graceful-shutdown.md)、[0009](../adr/0009-http-hardening-model-timeouts-and-sse-keepalive.md)、[0010](../adr/0010-quota-reservation-rollback-and-timezone-reset.md)、[0012](../adr/0012-allergen-text-guard-negation-disambiguation.md)、[0013](../adr/0013-atomic-secrets-wal-hot-backup-and-retention-governance.md)、[0015](../adr/0015-gate-conversational-inventory-mutations-via-pending-actions.md)、[0016](../adr/0016-adopt-atomic-meal-adopt-composite-action.md)、[0017](../adr/0017-first-run-user-onboarding-in-profile.md)、[0018](../adr/0018-client-receipt-precompression-and-multi-image-merge.md)、[0019](../adr/0019-shopping-list-and-receipt-reconciliation.md)、[0020](../adr/0020-expiring-webhook-reminder-and-ssrf-guard.md)、[0021](../adr/0021-unify-single-sqlite-database-and-flat-storage.md)、[0022](../adr/0022-encrypted-secret-tables-with-key-rotation.md)、[0023](../adr/0023-sqlite-schema-integrity-query-pushdown-and-async-hasher.md)、[0024](../adr/0024-consistent-backup-restore-and-receipt-storage-governance.md)、[0025](../adr/0025-remove-user-byok-and-use-admin-shared-provider.md)、[0026](../adr/0026-webhook-gateway-boundary-and-lightweight-reminder-sweep.md)、[0031](../adr/0031-detached-conversation-runs-sse-reattach-and-per-conversation-web-store.md)、[0032](../adr/0032-operator-based-receipt-intake-pipeline.md)、[0033](../adr/0033-receipt-pipeline-observability-feedback-diff-and-offline-eval.md)。

AgentMeal 持有用户本地文件系统中的小票/订单截图（可能含收货地址、手机号、支付尾号等隐私信息）、外部大模型 API Key 以及直接关联饮食安全的过敏原信息，同时允许 Agent 通过 Tool 提出状态变更。因此必须在入口、模型输出、文件系统与外部副作用之间划定不可绕过的硬边界。

## 1. 信任边界

| 边界（从 → 到） | 必须强制执行的规则 |
| --- | --- |
| 浏览器客户端 / Cloudflare Tunnel → `apps/server` | `apps/server` 始终仅监听 `127.0.0.1:3000`，由 `cloudflared` 隧道接入公网并终止 TLS；全站下发 `CSP`、`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: same-origin` 安全头；HTTP 层强制请求体硬上限（默认 JSON `1MB`、小票上传 `11MB`，超限返回 `413`）；对写操作方法校验同源 `Origin`（及 `Sec-Fetch-Site: cross-site` 拦截返回 `403`）；除 `/api/v1/health` 与 `/api/v1/auth/*` 外，所有业务端点强制校验有效会话 Cookie（启用 `AGENTMEAL_TRUST_PROXY=1` 时识别 `X-Forwarded-Proto` 自动加 `Secure` Cookie，并按 `CF-Connecting-IP` 对登录/注册实施滑动窗口防暴力破解限流 `429`）；所有请求体经 Zod 校验；客户端小票预压缩不可信，服务端依然对单次最多 4 张图片逐张校验魔数与总大小 `10MB` 上限。 |
| 租户隔离（用户 A → 用户 B） | 每个已认证请求仅能通过会话中的 `userId`（严格匹配 `^usr_[a-f0-9]{16}$`）经 `createTenantRepositories(sqlite, userId)` 作用域工厂访问数据，禁止业务层直接持有裸 SQLite 连接；15 张租户业务表与 `user_secrets` 密文表强制带 `user_id` 并通过父子复合外键 `(user_id, parent_id)` 与 `WHERE user_id = ? AND id = ?` 复合条件阻断跨租户读写；原图归属由 `receipt_images.user_id` 唯一界定；管理员接口 `/api/v1/admin/*` 强校验 `role === "admin"` 且普通用户无法查看或回读管理员共享 API Key。 |
| `apps/web` → 敏感配置 | 最小权限暴露：前端永远无法回读明文外部模型 API Key 或用户密码哈希，严禁写入 `localStorage`/`sessionStorage`；普通用户不可读写任何模型 Provider 配置与密钥（连掩码也不暴露），仅见 AI 服务就绪状态与剩余共享配额。 |
| 外部 VLM / LLM 返回 → `packages/core` | 外部模型返回（包括小票 JSON、Tool Call 参数、摘要 JSON 与自然语言回复）**一律视为不可信输入**，必须经 Zod Schema 严格校验；VLM 小票识别结果经三段式 `ReceiptPipeline` 条目级校验、强化脱敏与过敏原前置标记（`DraftAllergenFlagOp`）后，仍一律落为 `IntakeDraft` 待人工确认；模型发起的持久写操作只落为 `PendingAction`；顶层解析失败、全量条目不可恢复或触发过敏原红线时走安全降级，绝不自动放行。 |
| `packages/core` → 本地文件系统 / SQLite | 图片存储路径使用服务生成的 UUID 与白名单扩展名（`.jpg`/`.png`/`.webp`），禁止拼接用户输入文件名，执行路径归一化防目录穿越；所有状态变更在 SQLite 事务内完成，使用参数化查询杜绝 SQL 注入。 |
| 小票/订单截图隐私 → 数据库 / 日志 / Prompt | VLM 提取 Prompt 明确指令**丢弃**收货人姓名、手机号、详细地址、支付账号与商户流水号，仅提取食品条目与购买日期；管线 Stage 3 通过 `ReceiptPiiScrubOp` 在 `redactString()` 基础上追加拦截 16–19 位银行卡号/尾号、长订单流水号、中文详细门牌地址模式与会员手机号，确保入库草稿、管线摘要与审计零隐私泄露；业务表不设个人隐私字段；支持在 `IntakeDraft` 确认后一键或按策略自动清理原图文件。 |
| `apps/server` → 用户自定义外部 Webhook | 强制经 `WebhookUrlGuard` 执行保存前与发信前双重 SSRF 校验：默认仅允许 `https://`、禁止内嵌凭证与本地域名、强制解析目标全部 IPv4/IPv6 并拦截回环/私网/链路本地/云元数据段、禁用 3xx 重定向（`redirect: "error"`）、硬超时 `8s`；Webhook URL 与可选鉴权 Secret 强制经主密钥 AES-256-GCM 信封加密存入 `user_secrets` 表，绝不以明文落库/写日志或回传前端；推送正文仅含脱敏临期食材摘要。 |

## 2. 密钥与敏感数据

- **存储位置与强制信封加密：** 管理员共享模型配置与用户临期提醒 Webhook 凭据持久化至单一 `agentmeal.db` 的专用密文表 `system_secrets`（仅管理员共享模型配置）与 `user_secrets`（仅用户可选的 Webhook 凭据）；写入前**必须**经外部环境变量 `AGENTMEAL_SECRETS_MASTER_KEY`（32 字节 Hex/Base64）执行 `AES-256-GCM` 静态信封加密（随机 12 字节 IV、认证标签、绑定表名与主体 ID 的 AAD 及 `key_id` 指纹，支持经 `AGENTMEAL_SECRETS_PREVIOUS_MASTER_KEYS` 平滑轮换主密钥）。**未配置有效主密钥时严禁写入或明文降级保存（Fail-closed）**，仅允许通过 `AGENTMEAL_MODEL_API_KEY` 提供只读环境变量回退；**严禁在数据库列、热备包、Git 仓库或前端 `localStorage` 中存放任何明文密钥**。
- **访问范围：** 仅 `apps/server` 组装根与 `packages/adapters` 中的 `PiAgentRuntime` / `PiVisionIntakeProvider` / `PiContextSummarizer` / `StoredWebhookGateway` / `WebhookSender` 可在受控短周期内存缓存中解密使用密钥；`packages/core` 通过 `ReminderWebhookGateway` 抽象端口仅接触脱敏配置状态，`packages/core` 与 `apps/web` 均不接触已存原始密钥；用户清空全部 Webhook 凭据时直接删除 `user_secrets` 对应行，不落盘空密文信封（见 [ADR 0026](../adr/0026-webhook-gateway-boundary-and-lightweight-reminder-sweep.md)）。
- **账号凭证安全：** 用户密码使用异步 `crypto.scrypt`（在线程池执行防阻塞主线程）+ 16 字节随机盐派生存储，`crypto.timingSafeEqual` 校验，并在用户不存在时对内置哑哈希执行等成本校验以消除用户名枚举时序侧信道；会话 Token 仅向浏览器下发 `HttpOnly` Cookie，服务端 `sessions` 表仅存其 `SHA-256` 哈希（数据库泄露亦无法直接冒用活跃会话）。
- **统一脱敏：** 日志、审计记录、错误响应、测试夹具与模型 Prompt 必须经过 `packages/core/security/redact` 统一脱敏函数，将已知密钥模式（如 `sk-...`、`AIza...`、Bearer Token）及键名包含 `KEY`、`TOKEN`、`SECRET`、`PASSWORD`、`AUTHORIZATION`、`PHONE`、`ADDRESS` 的字段值替换为 `«redacted»`。
- **最小展示：** 面向用户的错误提示仅说明可读原因与建议操作（如「模型接口鉴权失败，请检查 API Key 配置」），绝不把底层堆栈、环境变量或原始请求头倾倒给前端。

## 3. 失败行为（Fail-safe）

| 故障场景 | 系统必须表现出的行为 |
| --- | --- |
| VLM 识别小票超时、接口报错或返回非合规 JSON | 对瞬态错误执行有界退避重试；返回结构支持条目级局部容错（隔离彻底损坏条目记入 `droppedItemCount`），当超时、顶层结构非法或全部条目不可恢复时，将 `IntakeDraft` 标记为 `failed` 并记录脱敏错误摘要，不写入任何库存数据，回滚视觉配额并提示重试或转手动录入。 |
| 小票草稿条目命中 `UserProfile.allergens` | 管线 Stage 3 `DraftAllergenFlagOp` 复用 `checkAllergens()` 在草稿阶段为命中条目附加 `allergenWarnings` 预警标记，在人工核对界面显著标红提醒用户确认（不静默删改用户原始购买凭证）。 |
| Agent Tool Call 参数校验失败或连续失败 | 将结构化校验错误回传模型尝试最多 1 次自修复；仍失败则中止该 Tool，告知用户未能完成查询/提案，绝不跳过校验强行执行。 |
| 推荐菜品或待确认动作命中 `UserProfile.allergens` | 工具层（`beforeToolCall`）执行零豁免确定性拦截（拒绝创建对应 `PendingAction` 并写 `allergen.blocked` 审计）；纯文本回复层执行分句 + 规避语境消歧（对「不含/避开/过敏」等明确安全规避提及避免误报，其余不确定或正向提及一律 Fail-safe 追加显著警告并写 `allergen.text_warning` 审计）。 |
| 上下文摘要压缩失败或返回非法结构 | 保留上一版有效 `ContextSummary`，退化为按 Token 预算保留最近窗口原始消息，绝不覆盖旧摘要或丢弃 L1/L2/L3 约束。 |
| `apps/server` 在流式对话或确认动作途中异常退出 | SQLite 事务保证原子性，未提交事务自动回滚；草稿与 `PendingAction` 状态在重启后仍保持一致；重启后前端重发确认请求受幂等键保护不重复扣减库存。 |
| 外部模型网络断开、超时、配额耗尽或超出用户每日共享配额 | 对话与视觉调用均受服务端硬超时保护（默认 `90s` / `60s`，超时返回 `MODEL_TIMEOUT` / `VLM_TIMEOUT`）；未产出有效结果的上游失败或无正文显式取消均自动回滚本次预留的共享配额；单用户同时进行的后台对话 Run 受并发上限（默认 `3`）约束，超限返回 `429 RATE_LIMITED`；超配额时清晰引导等待按配置时区次日重置或联系管理员上调额度；本地库存、手动入库、画像与餐史保持 100% 可用。 |
| 管理员禁用某用户账号或会话过期 | 立即吊销该用户所有活跃会话并失效其密钥缓存，后续请求统一返回 `401 UNAUTHORIZED` 或 `403 FORBIDDEN`，其业务数据在单库中按 `user_id` 隔离保留待管理员按需导出或清理。 |
| 临期 Webhook 目标命中私网/重定向或外网不可达 | 命中 SSRF 规则时直接阻断返回 `SSRF_BLOCKED` 且绝不发出内网请求；外网超时/失败仅将脱敏错误摘要写入 `reminder_settings.last_error` 与审计事件，不影响当日主服务与其他租户巡检。 |

## 4. 审计与日志

- **记录内容（`audit_events` 表 + 脱敏日志文件）：**
  - 入库草稿创建、管线执行摘要（`intake_draft.pipeline_executed`，仅含脱敏 `ReceiptPipelineSummary` 耗时与计数，不含原图字节或敏感原文）、确认（记录来源草稿 ID 与影响库存条目 ID 列表）、用户人工纠错摘要（`intake_draft.user_corrections`，仅含脱敏 `DraftCorrectionDiff` 编辑率与字段修正计数）与取消；
  - `PendingAction` 的创建、批准、拒绝与过期（记录触发会话 ID、Tool 名称与变更前后摘要）；
  - `UserProfile` 过敏原与忌口变更；
  - 过敏原安全拦截事件与模型 Provider 失败降级事件；
  - 外部模型调用元数据（Provider 名、模型名、耗时、估算 Token 消耗与成功/错误码，**不含**明文密钥与隐私原文）。
- **保留与脱敏：** 日志文件按单文件 10MB、最多保留 5 份轮转；所有日志与 `audit_events.payload_json` 写入前强制经过统一脱敏器。

## 5. 安全范围之外（Out of scope）

- **不防御同机同权限本地攻击者：** 若攻击者已获得当前操作系统用户的完全权限，其可直接读取本地文件与环境变量，本应用不试图替代操作系统级磁盘加密或账户隔离。
- **不替代医疗/临床过敏诊断：** 确定性过敏原校验基于用户自行维护的 `UserProfile.allergens` 名称与常见别名匹配，无法识别未标注的复合加工食品隐性成分（如酱料微量坚果）；高敏人群仍需人工复核食品配料表。
- **不直接裸露公网端口：** `apps/server` 自身不内置公网 TLS 终止、WAF 或 DDoS 防护；多用户公网访问必须经由 Cloudflare Tunnel（`cloudflared`）或前置 HTTPS 反向代理接入，裸机部署默认仅监听 `127.0.0.1`，Docker Compose 部署默认仅映射宿主机 `127.0.0.1:3000`（容器内经 `HOST=0.0.0.0` 承接桥接流量）。
