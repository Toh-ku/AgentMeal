# 术语表（Glossary）

代码标识符、数据表字段、接口名称、UI 文案、文档与提交信息统一使用本表术语。命名任何新概念之前，先查本页；新增核心概念时，在同一次提交中补入本表。

| 术语 | 代码标识符 | 精确含义 | 禁止使用的别名 |
| --- | --- | --- | --- |
| **AgentMeal** | `agent-meal` | 本产品本身：云原生分布式食材管理与饮食决策 Agent 应用 | MealBot、饭盒助手 |
| **食材库存条目** | `InventoryItem` | 用户当前持有的某一次购买批次的食材记录，包含标准名、分类、数量、单位、存储位置、购买日期、预估保质期、来源草稿 ID 与状态（`active` / `low` / `consumed` / `discarded`）；不同批次独立建条以便精准追踪临期 | 商品、SKU、原料卡、菜品 |
| **原始凭证** | `ReceiptImage` | 用户通过预签名直传 MinIO 的小票照片或 App 订单截图原图及元数据（含 SHA-256 去重哈希、来源类型、对象键 `objectKey`） | 附件、账单、照片文件、localPath |
| **异步小票识别任务** | `ReceiptJob` | 提交小票对象键列表后落库 `receipt_jobs`（`queued` / `processing` / `succeeded` / `failed`）并经 Kafka 异步执行的后台识图任务，通过 SSE 推送算子实时进度 | 识图同步请求、OCR 作业 |
| **入库草稿** | `IntakeDraft` | 原始凭证经 `ReceiptPipeline` 解析生成的待确认结构化食材清单，状态为 `pending_review` / `confirmed` / `cancelled` / `failed`；确认后才写入正式库存 | 订单、小票记录、暂存库存 |
| **草稿明细项** | `IntakeDraftItem` | `IntakeDraft` 中的单条待确认食材（含识别原文、标准化名称、数量、单位、推测存储位置与预估保质期、置信度与是否勾选入库） | 识别行、商品行 |
| **用户画像** | `UserProfile` | 跨会话持久化的长期偏好、家庭约束与首次引导状态：过敏原（硬约束）、忌口、口味偏好、默认人数、厨具清单、常备调料、默认耗时偏好与首次引导完成时间（`onboardingCompletedAt`） | 用户配置、偏好表、设置项 |
| **常备调料** | `PantryStaple` | 归属 `UserProfile` 的高频基础调味品/主食（如盐、生抽、食用油、大米），默认视为手头可用，无需每次小票追踪精确克数 | 默认库存、虚拟食材 |
| **餐食记录** | `MealLog` | 用户采纳并确认的一餐历史记录（日期、餐次、菜名、实际消耗的食材引用、事后简短评价），用于近期去重与口味参考 | 推荐记录、点菜记录、菜单日志 |
| **会话** | `Conversation` | 一次围绕饮食决策的多轮交互容器，归属消息序列、当前工作记忆与历史摘要快照 | 聊天、窗口、Thread |
| **工作记忆** | `WorkingContext` | 绑定单个 `Conversation` 的结构化当餐意图状态（目标餐次、临时人数、耗时上限、临时忌口/想吃方向、已提出的候选菜品与用户已排除项） | 短期记忆、临时偏好、Session State |
| **上下文摘要** | `ContextSummary` | 当会话轮次或估算 Token 超过阈值时，经 Outbox 异步生成的结构化滚动摘要（受 `covered_until_message_id` 乐观锁保护），用于替代原始旧消息注入模型上下文 | 聊天总结、压缩日志 |
| **待确认动作** | `PendingAction` | Agent 通过提案类 Tool 发起的持久化写操作请求（`inventory_add` / `inventory_adjust` / `inventory_consume` / `meal_log_record` / `meal_adopt` / `profile_update` / `shopping_list_add`），状态为 `pending` / `approved` / `rejected` / `expired` | 工具调用、草稿操作、自动任务 |
| **模型运行时与网关端口** | `AgentRuntime` / `VisionIntakeProvider` / `ContextSummarizer` / `LlmGateway` | 屏蔽厂商差异的统一 Agent Loop、视觉识别与摘要接口；生产环境经独立无状态 `apps/llm-gateway` 服务统一实现多厂商路由、熔断降级与 Token 限流 | LLM 客户端、AI SDK、直连厂商 |
| **审计事件** | `AuditEvent` | 记录关键状态变更、确认/拒绝操作、过敏原拦截与失败降级的脱敏审计条目 | 操作记录、调试日志 |
| **PostgreSQL 双角色连接池** | `PgPools` | 封装 `agentmeal_system`（`systemPool`，`BYPASSRLS`）与 `agentmeal_tenant`（`tenantPool`，`NOBYPASSRLS` + `FORCE RLS`）的异步数据库池抽象，配合 `PgTransactionManager` 传播 `app.current_user_id` | `SqliteDatabase`、单库连接、裸 DB 句柄 |
| **租户作用域仓储集合** | `TenantRepositories` | 通过 `createPgTenantRepositories(txManager, userId)` 为单次请求或 Worker 任务构造并绑定固定 `userId`（自动包裹 `SET LOCAL app.current_user_id`）的异步仓储集合 | 用户容器、子服务、裸 DB 句柄 |
| **用户账号** | `UserAccount` | 系统认证主体（`id`、`username`、`email`、`emailVerifiedAt`、`role`、`status`），支持用户名或已绑定邮箱加密码登录 | 成员、租户实体 |
| **邮箱验证挑战仓储与发信端口** | `EmailVerificationStore` / `EmailSender` | 位于 `packages/core` 的注册前 6 位数字验证码状态管理与可插拔邮件发送端口；生产环境由 Redis 原子 Lua 仓储与 `packages/adapters/src/email/`（SMTP / Resend）实现 | 短信服务、激活表、第三方 SDK 直连 |
| **用户角色** | `UserRole` | 账号权限枚举：`admin`（管理员，可使用全部饮食功能并访问轻运维后台、调额与吊销用户）与 `user`（普通终端用户） | 权限组、等级 |
| **账号 Token 额度账户** | `CreditAccount` | 归属单个用户的 Token 积分账户（`balanceCredits`、`frozenCredits`、`totalGrantedCredits`、`totalConsumedCredits`），支持任务发起前预冻结与完成后按真实成本结算或失败全额退还 | 每日配额、套餐、计费档位 |
| **额度流水条目** | `CreditLedgerEntry` | `credit_ledger` 中的不可变额度变动记录（`initial_grant` / `freeze` / `settle` / `refund` / `admin_adjust`），按业务单据幂等去重 | 扣费日志、余额明细 |
| **LLM 用量账本** | `LlmUsageLedger` | `apps/llm-gateway` 记录的每次模型调用明细（`requestId`、`correlationId`、`traceId`、`provider`、`model`、`fallbackUsed`、Token 计数、`ttftMs`、`costUsd`、`creditsCharged`） | 模型统计、调用日志 |
| **事务发件箱事件** | `OutboxEvent` | 在业务事务内原子落盘至 `outbox_events` 并由 `apps/worker-async` 经 `FOR UPDATE SKIP LOCKED` 异步投递至 Kafka 的领域事件（如 `context.compaction_requested`、`reminder.expiring_due`） | 内存定时器、异步回调 |
| **采购清单项** | `ShoppingListItem` | 用户计划购买的单条食材记录（含标准化名称、数量、单位、来源、关联核销草稿 ID 与状态 `pending` / `purchased` / `cancelled`），小票确认入库时按标准化名自动核销 | 购物车、补货草稿、想买项 |
| **临期提醒配置** | `ReminderSettings` | 绑定单个租户的临期主动提醒非敏感元数据（启停开关、通道类型、提前天数、提醒整点、时区、退避状态与最近送达状态）；对应 Webhook URL/Secret 经强制信封加密存放于 `user_secrets` 表 | 推送任务、告警规则 |
| **Webhook 出站安全守卫** | `WebhookUrlGuard` | 对用户配置的外部 Webhook 目标执行 HTTPS 校验、本地域名拦截、DNS 全量 IPv4/IPv6 私网拦截与禁用重定向的 SSRF 防护组件 | URL 过滤器、代理网关 |
| **密文密钥信封** | `EncryptedSecretEnvelope` | 使用 `AGENTMEAL_SECRETS_MASTER_KEY` 经 `AES-256-GCM` + 随机 IV + AAD 派生的密文存储结构（含 `key_id`、`format`、`iv`、`tag`、`ciphertext`），仅存密文于 `user_secrets` 表并支持主密钥平滑轮换 | 明文密钥行、密钥配置 JSON |
| **后台对话回合** | `ConversationRun` | 与单条客户端 HTTP/SSE 连接解耦的分布式会话推理任务（Kafka `conversation.commands` 驱动 `worker-agent`，Redis `run:events:<runId>` 缓冲与 Pub/Sub 跨 API 副本播报），支持切走/宕机后按 `afterSeq` 续流及显式取消 | SSE 任务、流连接、进程内内存 Map |
| **小票算子管线** | `ReceiptPipeline` | 位于 `packages/core/src/intake/pipeline/` 的三段式可插拔小票入库数据处理引擎（Stage 1 前置门禁与去重、Stage 2 抽取与条目级容错、Stage 3 确定性后置清洗与富化），由 `ReceiptPipelineRunner` 按阶段编排执行并输出 `pending_review` 草稿 | 小票脚本、识别函数、后处理钩子 |
| **小票管线算子** | `ReceiptOperator` | `ReceiptPipeline` 中具备统一输入输出契约的单个纯函数或异步步骤单元（声明 `name`、`stage`、`version` 与 `execute()`），可独立单测、替换与采集耗时及过滤/合并计数 | 过滤器、清洗插件、规则函数 |
| **小票管线运行摘要** | `ReceiptPipelineSummary` | 每次 `ReceiptPipelineRunner` 执行完毕生成的脱敏可观测报告（含管线版本、总耗时、缓存命中、丢弃异常条目数与逐算子 `OperatorTrace`），持久化于草稿并写入 `intake_draft.pipeline_executed` 审计 | 识别日志、执行详情、Debug 信息 |
| **草稿用户纠错差异** | `DraftCorrectionDiff` | 在 `confirmDraft()` 事务内比对管线原始生成条目与用户最终确认条目得出的结构化纠错指标（含 `editRate`、取消/重新勾选数与按字段维度的修正计数），脱敏写入 `intake_draft.user_corrections` 审计 | 人工改动记录、标注 Diff、用户反馈表 |
