# 02. 架构规范

适用 ADR：[0001](../adr/0001-record-architecture-decisions.md)、[0003](../adr/0003-vlm-draft-confirm-ingestion.md)、[0004](../adr/0004-four-layer-context-and-tool-gate.md)、[0005](../adr/0005-adopt-pi-sdk-for-agent-loop-and-model-runtime.md)、[0006](../adr/0006-single-process-tenant-per-directory-multi-user.md)、[0008](../adr/0008-tenant-pool-refcount-conversation-lock-and-graceful-shutdown.md)、[0009](../adr/0009-http-hardening-model-timeouts-and-sse-keepalive.md)、[0013](../adr/0013-atomic-secrets-wal-hot-backup-and-retention-governance.md)、[0017](../adr/0017-first-run-user-onboarding-in-profile.md)、[0018](../adr/0018-client-receipt-precompression-and-multi-image-merge.md)、[0019](../adr/0019-shopping-list-and-receipt-reconciliation.md)、[0020](../adr/0020-expiring-webhook-reminder-and-ssrf-guard.md)、[0021](../adr/0021-unify-single-sqlite-database-and-flat-storage.md)、[0022](../adr/0022-encrypted-secret-tables-with-key-rotation.md)、[0023](../adr/0023-sqlite-schema-integrity-query-pushdown-and-async-hasher.md)、[0024](../adr/0024-consistent-backup-restore-and-receipt-storage-governance.md)、[0025](../adr/0025-remove-user-byok-and-use-admin-shared-provider.md)、[0026](../adr/0026-webhook-gateway-boundary-and-lightweight-reminder-sweep.md)、[0031](../adr/0031-detached-conversation-runs-sse-reattach-and-per-conversation-web-store.md)、[0032](../adr/0032-operator-based-receipt-intake-pipeline.md)。

## 1. 系统分层与数据流

```mermaid
flowchart TB
  subgraph Interface["入口层（apps/）"]
    WEB["apps/web\n响应式 Web 前端（手机 / 桌面浏览器）"]
    SRV["apps/server\n本地 HTTP + SSE API 服务（薄壳）"]
  end

  subgraph Core["核心领域层（packages/）"]
    PROTO["packages/protocol\n共享 Zod Schema、Tool 契约、API 契约与错误码"]
    INV["packages/core/inventory\n库存服务、临期计算与共享食材归一化器"]
    INGEST["packages/core/intake\n三段式 ReceiptPipeline 算子管线与草稿确认入库"]
    CTX["packages/core/context\n四层上下文拼装与滚动压缩引擎"]
    AGENT["packages/core/agent\nTool 业务处理器、确认门禁与运行时契约"]
    REDACT["packages/core/security\n统一脱敏与过敏原安全校验"]
  end

  subgraph Adapters["外部适配器层（packages/adapters）"]
    DB[("SQLite 数据库\n业务状态与审计日志")]
    FS[("本地附件目录\n原始凭证图片")]
    MODEL["Pi Runtime / 模型适配器\npi-agent-core + pi-ai（OpenAI / Gemini / Anthropic 等）"]
  end

  WEB <-->|"HTTP JSON + SSE 流式对话"| SRV
  SRV --> INV
  SRV --> INGEST
  SRV --> AGENT
  INV --> PROTO
  INGEST --> PROTO
  CTX --> PROTO
  AGENT --> CTX
  AGENT --> INV
  AGENT --> REDACT
  INGEST --> REDACT
  INV <-->|"Repository 接口"| DB
  INGEST <-->|"Repository / ImageStore 接口"| DB
  INGEST <-->|"ImageStore 接口"| FS
  INGEST <-->|"VisionIntakeProvider 接口"| MODEL
  AGENT <-->|"AgentRuntime / ContextSummarizer 接口"| MODEL
  AGENT <-->|"Repository 接口"| DB
```

### 核心主路径 A：小票 / App 订单截图入库

1. `apps/web` 选择单张或分段多张（最多 4 张）小票/订单截图后经客户端预压缩上传至 `apps/server`，服务端校验魔数、体积与共享 `vision` 配额。
2. `packages/core/intake` 通过位于 `packages/core/src/intake/pipeline/` 的三段式可插拔算子管线引擎（`ReceiptPipeline` + `ReceiptOperator`、`ReceiptPipelineRunner`）驱动入库解析：
   - **Stage 1（前置门禁与去重）：** 同批图片自去重、零原生依赖图片头尺寸质量校验与有序 SHA-256 缓存命中复用（命中时零 VLM 调用，服务端退回本次共享视觉配额）；
   - **Stage 2（抽取与条目级容错）：** 委托 `VisionIntakeProvider.extractReceipt()` 执行带退避重试的联合识别与条目级校验/局部抢救（单条脏数据隔离记数，不整单报废；仅顶层非法或全量不可恢复时落 `failed`）；
   - **Stage 3（确定性后置清洗与富化）：** 纯函数算子链依次执行小票敏感信息强化脱敏、非食品确定性拦截、食材标准名归一化（复用抽离自 `ShoppingListService` 的共享模块 `packages/core/src/inventory/ingredient-normalizer.ts`）、规格与单位交叉换算、多图重叠条目去重、保质期与存储位置先验补全及草稿阶段过敏原预警，最终生成 `pending_review` 的 `IntakeDraft`（附带脱敏 `ReceiptPipelineSummary`）。
3. 用户在 Web 界面核对微调后确认；`intake` 在单次事务内按批次新增 `InventoryItem`、自动核销匹配的 `ShoppingListItem`、计算用户纠错 Diff（`DraftCorrectionDiff`）并写入审计。完整流程、算子契约与离线评测见 [07-vlm-receipt-intake.md](07-vlm-receipt-intake.md)。

### 核心主路径 B：Agent 对话推荐与上下文闭环

1. `apps/web` 向 `apps/server` 发起 SSE 流式对话请求（携带 `conversationId` 与用户消息）。
2. `packages/core/context` 组装四层上下文（静态红线 + 用户画像/临期/餐史摘要 + 当餐 `WorkingContext` + 历史 `ContextSummary`、最近窗口消息与尾部动态在库清单快照），详细机制见 [05-agent-context.md](05-agent-context.md)。
3. `packages/core/agent` 通过抽象 `AgentRuntime` 接口委托给 `packages/adapters/pi`（基于 `@earendil-works/pi-agent-core` + `@earendil-works/pi-ai`）驱动受控 Agent Loop：在 `transformContext` / `convertToLlm` 阶段挂载四层上下文与脱敏，在 `beforeToolCall` / `afterToolCall` 阶段执行轮次守卫、过敏原校验与审计；按需执行只读 Tool（查库存、临期、餐史、画像、待买清单）与会话工作记忆更新 Tool；遇到涉及库存增减/盘点、餐食记录、采纳扣减、待买清单加购或长期画像变更的提案类 Tool 时，生成 `PendingAction` 并以事件形式推送给前端，不在模型循环中直接落库。
4. 对话回合结束后，若满足压缩阈值，触发 `ContextSummary` 滚动压缩并持久化；用户点击前端待确认卡片的「确认」后，后端校验状态与幂等键并在事务中执行持久化副作用。

### 多用户自托管架构（单进程 + 单库 SQLite 作用域隔离 + 扁平附件目录）

系统统一采用单进程多用户自托管形态，在请求入口层执行会话认证、限流、配额守卫与 `createTenantRepositories(sqlite, userId)` 作用域路由；按 [ADR 0021](../adr/0021-unify-single-sqlite-database-and-flat-storage.md)–[0024](../adr/0024-consistent-backup-restore-and-receipt-storage-governance.md)，所有控制面表、租户业务表与强制静态加密的密文密钥表统一收口至单一 `<DATA_DIR>/agentmeal.db`，移除旧版按用户分目录的多库与 `TenantRuntimePool`：

```mermaid
flowchart LR
  USER["手机 / 桌面浏览器（PWA）"] -->|"HTTPS 自有域名"| CF["Cloudflare Tunnel\nTLS 终止 + 边缘防护"]
  CF -->|"HTTP 127.0.0.1:3000"| SRV["apps/server（单进程）\n认证 / 限流 / 配额 / Admin API / 作用域路由"]
  SRV --> DB[("agentmeal.db（唯一 SQLite WAL）\n控制面 5 表 + 租户业务 15 表\n+ 密文密钥 2 表 + schema_migrations")]
  SRV --> FS[("receipts/yyyy-mm/\n扁平化小票原图")]
  SRV --> LOG[("logs/server.log*\n脱敏轮转日志")]
```

- **模型凭据与配额解析顺序（按 [ADR 0025](../adr/0025-remove-user-byok-and-use-admin-shared-provider.md) 统一共享源）：** 全系统移除普通用户个人 BYOK 配置；所有用户发起对话、小票识别或摘要压缩时，在完成本地前置校验（会话锁、图片大小/魔数与有效共享 Key）后，统一从管理员配置的 `system_secrets`（或只读环境变量 `AGENTMEAL_MODEL_API_KEY` 回退）读取模型凭据，并按配置时区（默认 `Asia/Shanghai`）原子预留当日 `chat` 或 `vision` 配额；上游模型失败/超时且未产出有效结果时自动补偿回滚。`user_secrets` 仅存放各用户可选的临期提醒 Webhook 凭据。
- **单库连接生命周期、优雅停机与维护巡检：** 全进程持有单一 `SqliteDatabase` 实例（开启 `WAL`、`foreign_keys = ON`、`synchronous = NORMAL`、`temp_store = MEMORY`、`journal_size_limit`、`auto_vacuum = INCREMENTAL`），启动时一次性执行全库迁移；`apps/server` 收到 `SIGINT` / `SIGTERM` 后拒绝新业务请求（`503 SERVICE_UNAVAILABLE`）、中止活跃 SSE、排空在途请求并执行 `PRAGMA optimize` 与 `PRAGMA wal_checkpoint(TRUNCATE)` 后安全关库。后台 5 分钟维护巡检通过单条索引 SQL 清理过期会话、翻转过期 `pending_actions`、按需执行小票留存与孤儿原图清理、审计表留存裁剪与 `incremental_vacuum`，并对到达提醒时间、当日未发送且未处退避期的用户通过轻量 `withReminderService()` 入口以有界并发（上限 `4`）执行每日一次幂等的临期 Webhook 巡检（不调用外部模型，见 [ADR 0026](../adr/0026-webhook-gateway-boundary-and-lightweight-reminder-sweep.md)）。
- **首位管理员初始化：** 通过环境变量（`AGENTMEAL_ADMIN_USERNAME` / `AGENTMEAL_ADMIN_PASSWORD`）或首次网页引导表单（`POST /api/v1/auth/bootstrap`）创建首位管理员账号，管理员登录即可使用全部饮食功能并进入管理后台签发邀请码。

## 2. 进程与运行单元

| 进程 / 组件 | 职责 | 约束说明 |
| --- | --- | --- |
| `apps/server`（本地 Node.js 服务） | 托管 `/api/v1/*` HTTP + SSE 接口；生产/一键运行模式下同时托管 `apps/web` 构建后的静态资源 | 单进程运行；薄壳层，不编写核心业务规则；默认监听 `127.0.0.1:3000`（容器化部署可通过 `HOST=0.0.0.0` 配合宿主机 `127.0.0.1:3000` 映射） |
| `apps/web`（浏览器端 SPA） | 对话界面、Tool 过程/待确认卡片交互、小票上传与草稿核对、库存与画像管理 | 无直接数据库访问；严禁缓存或回读明文外部 API Key |
| SQLite（嵌入式进程内数据库） | 存储全部结构化状态（库存、草稿、画像、餐史、会话、上下文、待确认动作与审计） | 启用 WAL 模式与外键约束；由 `apps/server` 唯一持有写连接 |

## 3. 模块结构与依赖规则

```text
apps/
  server/                 # HTTP + SSE 路由、上传校验、鉴权中间件与依赖组装（Composition Root）
  web/                    # React + Vite + Tailwind 响应式前端（移动端与桌面端自适应）
packages/
  protocol/               # 共享 Zod Schema、TypeScript 类型、Tool 契约、API 契约与错误码
  core/                   # 核心领域服务、三段式小票算子管线（intake/pipeline/）、共享食材归一化器（inventory/ingredient-normalizer.ts）、四层上下文引擎、Tool 业务处理器、脱敏器
  adapters/               # SQLite Repository、本地 ImageStore、Pi Runtime（AgentRuntime / VisionIntakeProvider / ContextSummarizer）
  fakes/                  # 内存 Repository、确定性 FakeStreamFn / FakeVisionIntakeProvider 与脱敏测试夹具
```

依赖方向铁律：

- `packages/protocol` 不依赖仓库内任何其他包，仅允许极简运行时校验库（如 `zod`）。
- `packages/core` 只依赖 `packages/protocol` 与自身定义的抽象接口（Repository、AgentRuntime、VisionIntakeProvider、ContextSummarizer、Clock、ImageStore），**禁止**导入任何 HTTP 框架、React、SQLite 驱动、原生图像二进制库（如 Sharp/OpenCV）或特定厂商模型 SDK；`packages/core/src/intake/pipeline/` 全部算子与图片头解析器均保持纯 TypeScript 零原生依赖。
- `packages/adapters` 依赖 `packages/protocol` 与 `packages/core` 的抽象接口；同级适配器之间（如 SQLite 与 OpenAI 适配器）互不依赖。
- `apps/web` 仅依赖 `packages/protocol`（类型与前端校验），通过 HTTP/SSE 与 `apps/server` 通信。
- 仅 `apps/server` 作为组装根（Composition Root）负责将具体 `adapters` 注入 `core`。

## 4. 核心接口与协议

- **面向谁：** `apps/web` 浏览器客户端（v1 不开放无鉴权第三方公网调用）。
- **传输与格式：** HTTP/1.1 + JSON；Agent 对话流采用 Server-Sent Events（SSE，`text/event-stream`）；凭证图片上传采用 `multipart/form-data`。
- **版本与兼容策略：** 统一前缀 `/api/v1/`；错误响应统一遵循 `{ error: { code, message, retryable, details? } }` 契约。
- **幂等性要求：** `POST /api/v1/intake-drafts/:id/confirm` 与 `POST /api/v1/pending-actions/:id/decision` 必须保证幂等——重复确认已完成的草稿或动作直接返回原结果，不重复增减库存。

关键端点摘要：

| 端点 | 用途 | 关键约束 |
| --- | --- | --- |
| `POST /api/v1/intake-drafts/from-image` | 上传单张或多张小票/订单截图，调用 VLM 合并生成单份入库草稿 | 详见 [07-vlm-receipt-intake.md](07-vlm-receipt-intake.md) |
| `GET /api/v1/intake-drafts/:id` | 获取草稿详情与解析明细 | 返回原始识别字段、置信度与标准化建议 |
| `POST /api/v1/intake-drafts/:id/confirm` | 提交用户勾选/修改后的草稿并确认入库 | 单事务写入库存并核销采购清单，幂等 |
| `GET / POST / PATCH / DELETE /api/v1/inventory` | 食材库存列表、筛选、手动新增、编辑与核销 | 支持按存储位置、状态与临期天数过滤 |
| `GET / POST / PATCH / DELETE /api/v1/shopping-list`、`POST /api/v1/shopping-list/clear-purchased` | 采购待买清单管理、勾选/恢复与清理已购项 | 租户隔离；支持与小票确认入库单事务自动核销联动 |
| `GET / PUT /api/v1/settings/reminders`、`POST /api/v1/settings/reminders/test` | 配置当前用户的临期 Webhook 轻推送并触发测试发送 | 凭据加密存 `user_secrets`、强制 SSRF 校验与限流；详见 [06-webhook-reminders.md](06-webhook-reminders.md) |
| `GET / PUT /api/v1/profile` | 读取与更新用户画像（过敏原、忌口、厨具、常备调料与首次新手引导状态） | 过敏原变更与首次引导完成写入审计事件；支持通过 `completeOnboarding` 幂等完成或重置引导 |
| `GET / POST / DELETE /api/v1/meal-logs` | 查询、手动补录或撤销近期餐食记录 | 供近期去重与历史复盘 |
| `GET / POST /api/v1/conversations`、`GET / PATCH / DELETE /api/v1/conversations/:id` | 创建、列出（含 `activeConversationIds` 与归档过滤）、获取详情（含 `activeRun` 快照）、重命名、归档/取消归档与删除对话会话 | 自动初始化空 `WorkingContext`；首轮发送消息后按对话内容自动回写默认标题；存在活跃后台 Run 的会话禁止删除（返回 `409 CONVERSATION_BUSY`）；删除空闲会话时级联清理消息、工作记忆、摘要与待确认动作 |
| `POST /api/v1/conversations/:id/messages`、`GET /api/v1/conversations/:id/stream`、`POST /api/v1/conversations/:id/cancel` | 启动后台解耦对话回合（`ConversationRun`）并建立 SSE 订阅流、按 `afterSeq` 断线续流与显式取消 | 同会话并发发送返回 `409 CONVERSATION_BUSY`；单用户活跃 Run 并发上限默认 3（超限 `429 RATE_LIMITED`）；客户端断连不中止推理；每帧附带单调序号 `id: <seq>` 与每 20s `: ping` 保活；显式取消时有正文经安全复核落库、无正文不写助手消息并回滚配额 |
| `PATCH /api/v1/conversations/:id/working-context` | 用户在 UI 上手动清除或编辑当前当餐约束标签 | 立即生效于下一轮上下文拼装 |
| `POST /api/v1/pending-actions/:id/decision` | 用户批准（`approve`）或拒绝（`reject`）待确认动作 | 批准时支持附带微调参数；单事务执行并幂等 |
| `GET /api/v1/settings/provider` | 只读查询当前用户的 AI 服务就绪状态与每日配额用量（不提供普通用户修改模型/Key 入口） | 永不暴露管理员模型配置、URL 或 API Key；仅返回 `shared_quota` / `unconfigured` 及当日剩余配额 |
| `GET /api/v1/privacy/receipts`、`POST /api/v1/privacy/receipts/purge` | 查看当前用户未清理原图体积并一键/按天数清理已确认原图 | 保护 `pending_review` 草稿，保留库存与审计元数据 |
| `GET /api/v1/auth/status`、`POST /api/v1/auth/register`、`POST /api/v1/auth/login`、`POST /api/v1/auth/logout` | 认证状态查询（含当前用户信息与角色）、邀请码注册、账密登录与退出登出 | 注册需有效 `InviteCode`；登录/注册带滑窗限流（`429`）；签发 `HttpOnly` 会话 Cookie |
| `GET /api/v1/admin/overview`、`GET / POST / DELETE /api/v1/admin/invites` | 管理员查看全局概览、生成/吊销邀请码 | 强制校验 `role === "admin"` |
| `GET / PATCH /api/v1/admin/users`、`GET / PUT /api/v1/admin/settings/shared-provider` | 管理员查看用户列表与磁盘占用、启停账号、调整单人每日配额与配置共享模型 Key | 共享 Key 强制经主密钥信封加密写入 `system_secrets` 表，普通用户完全不可见；磁盘占用直接经 SQL 聚合计算 |

## 5. 存储与状态

默认数据目录位于主机目录（如 `~/.agent-meal/`，可通过环境变量 `AGENTMEAL_DATA_DIR` 覆盖，方便持久化挂载与测试隔离）。

| 路径 / 存储介质 | 存放内容 | 生命周期与权限 |
| --- | --- | --- |
| `<DATA_DIR>/agentmeal.db` | 唯一 SQLite 数据库（共 23 张表）：控制面 5 表（`users`、`sessions`、`invite_codes`、`quota_usage_daily`、`admin_audit_events`）、租户业务 15 表（`inventory_items`、`receipt_images`、`intake_drafts`、`intake_draft_items`、`intake_draft_images`、`user_profiles`、`meal_logs`、`conversations`、`messages`、`working_contexts`、`context_summaries`、`pending_actions`、`shopping_list_items`、`reminder_settings`、`audit_events`，全部带 `user_id` 与复合外键）、密文密钥 2 表（`system_secrets`、`user_secrets`）及统一迁移表 `schema_migrations` | Node 22+ 内置 `node:sqlite`（WAL + 外键 + `synchronous=NORMAL` + `auto_vacuum=INCREMENTAL`）；启动统一迁移，全进程单实例共享；支持单次 `VACUUM INTO` 一致热备与配套 `restore` 恢复 |
| `<DATA_DIR>/receipts/<yyyy-mm>/<id>.<ext>` | 扁平化按年月分桶的小票/订单截图原图 | 仅服务端按归一化白名单路径读写，归属由 `receipt_images.user_id` 控制；支持单用户未清理体积配额（默认 `200MB`）、手动/按天清理及 24h 宽限期孤儿原图补偿清理；热备按库清单同步归档 |
| `<DATA_DIR>/logs/server.log*` | 脱敏 JSONL 运行日志 | 统一经 `redact()` 写入，单文件 10MB、最多保留 5 份轮转 |

## 6. 性能、成本与资源约束

- **本地操作延迟：** 库存查询、草稿保存与动作确认等本地 SQLite 操作 P95 延迟 <= 100ms。
- **流式首字体验：** 对话接口必须支持 SSE 流式输出，前端实时展示「正在查询库存 / 临期食材」等 Tool 状态反馈，避免长时间白屏等待。
- **外部模型调用节流与预算：**
  - 仅在用户主动上传小票图片、发送对话消息或触发上下文摘要压缩时调用外部模型 API；禁止后台静默轮询调用大模型。
  - 单次对话回合限制最多执行 **6 轮 Tool Calling**，超出则安全收敛并返回已获信息摘要，防止死循环与费用失控。
  - 严格控制单次请求的上下文 Token 预算（见 [05-agent-context.md](05-agent-context.md)）。
- **离线与异常恢复：** 无外网或模型 API 不可用时，库存浏览、手动增删改、画像编辑与餐史查看仍可完全正常使用；进行中的对话流中断不破坏已保存的历史消息与库存一致性。
