# 02. 架构规范

适用 ADR：[0001](../adr/0001-record-architecture-decisions.md)、[0003](../adr/0003-vlm-draft-confirm-ingestion.md)、[0004](../adr/0004-four-layer-context-and-tool-gate.md)、[0005](../adr/0005-adopt-pi-sdk-for-agent-loop-and-model-runtime.md)、[0006](../adr/0006-single-process-tenant-per-directory-multi-user.md)、[0008](../adr/0008-tenant-pool-refcount-conversation-lock-and-graceful-shutdown.md)、[0009](../adr/0009-http-hardening-model-timeouts-and-sse-keepalive.md)、[0013](../adr/0013-atomic-secrets-wal-hot-backup-and-retention-governance.md)、[0017](../adr/0017-first-run-user-onboarding-in-profile.md)、[0018](../adr/0018-client-receipt-precompression-and-multi-image-merge.md)、[0019](../adr/0019-shopping-list-and-receipt-reconciliation.md)、[0020](../adr/0020-expiring-webhook-reminder-and-ssrf-guard.md)。

## 1. 系统分层与数据流

```mermaid
flowchart TB
  subgraph Interface["入口层（apps/）"]
    WEB["apps/web\n响应式 Web 前端（手机 / 桌面浏览器）"]
    SRV["apps/server\n本地 HTTP + SSE API 服务（薄壳）"]
  end

  subgraph Core["核心领域层（packages/）"]
    PROTO["packages/protocol\n共享 Zod Schema、Tool 契约、API 契约与错误码"]
    INV["packages/core/inventory\n库存服务与临期计算"]
    INGEST["packages/core/intake\n小票草稿解析、去重与确认入库"]
    CTX["packages/core/context\n四层上下文拼装与滚动压缩引擎"]
    AGENT["packages/core/agent\nTool 业务处理器、确认门禁与运行时契约"]
    REDACT["packages/core/security\n统一脱敏与过敏原安全校验"]
  end

  subgraph Adapters["外部适配器层（packages/adapters）"]
    DB[("SQLite 数据库\n业务状态与审计日志")]
    FS[("本地附件目录\n原始凭证图片")]
    MODEL["Pi Runtime / ModelProvider 适配器\npi-agent-core + pi-ai（OpenAI / Gemini / Anthropic 等）"]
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
  INGEST <-->|"VisionProvider 接口"| MODEL
  AGENT <-->|"ChatProvider 接口"| MODEL
  AGENT <-->|"Repository 接口"| DB
```

### 核心主路径 A：小票 / App 订单截图入库

1. `apps/web` 选择单张或分段多张（最多 4 张）小票/订单截图后，优先经浏览器原生 `createImageBitmap` / `<canvas>` 执行本地预压缩（长边上限 `2048px`、JPEG `0.85`，失败透明回退原图），再上传至 `apps/server`（服务端依然执行逐张魔数校验、总大小 `<= 10MB` 与请求体 `11MB` 上限）。
2. `packages/core/intake` 对全部上传原图逐张计算 SHA-256 哈希检查疑似重复上传，经 `ImageStore` 保存并经 `intake_draft_images` 关联表全部绑定到同一草稿，由 `VisionIntakeProvider.extractReceipt()` 将全部图片按序传入同一轮多模态请求联合识别并去除衔接处重复项。
3. VLM 输出经 `packages/protocol` Zod Schema 严格校验与字段标准化（去噪非食品项、补全默认存储位置与预估保质期建议），生成状态为 `pending_review` 的 `IntakeDraft`。解析失败时标记为 `failed` 并允许人工手动录入，绝不静默写库。
4. 用户在 Web 界面勾选、修改数量/名称/保质期后提交确认；`intake` 在单次 SQLite 事务内按**购买批次独立新增** `InventoryItem`（每条保留自身 `purchasedAt`、`expiresAt` 与来源草稿 ID，不做跨批次静默合并，以便按先到期先吃 FEFO 精准追踪临期）、按确定性标准化名称匹配并自动核销当前状态为 `pending` 的 `ShoppingListItem`（标为 `purchased` 并关联 `linkedDraftId`）、更新草稿状态为 `confirmed` 并写入 `AuditEvent`。

### 核心主路径 B：Agent 对话推荐与上下文闭环

1. `apps/web` 向 `apps/server` 发起 SSE 流式对话请求（携带 `conversationId` 与用户消息）。
2. `packages/core/context` 组装四层上下文（静态红线 + 用户画像/临期/餐史摘要 + 当餐 `WorkingContext` + 历史 `ContextSummary` 与最近窗口消息），详细机制见 [05-agent-context.md](05-agent-context.md)。
3. `packages/core/agent` 通过抽象 `AgentRuntime` 接口委托给 `packages/adapters/pi`（基于 `@earendil-works/pi-agent-core` + `@earendil-works/pi-ai`）驱动受控 Agent Loop：在 `transformContext` / `convertToLlm` 阶段挂载四层上下文与脱敏，在 `beforeToolCall` / `afterToolCall` 阶段执行轮次守卫、过敏原校验与审计；按需执行只读 Tool（查库存、临期、餐史、画像）与会话工作记忆更新 Tool；遇到涉及库存扣减、餐食记录或长期画像变更的提案类 Tool 时，生成 `PendingAction` 并以事件形式推送给前端，不在模型循环中直接落库。
4. 对话回合结束后，若满足压缩阈值，触发 `ContextSummary` 滚动压缩并持久化；用户点击前端待确认卡片的「确认」后，后端校验状态与幂等键并在事务中执行持久化副作用。

### 多用户自托管架构（单进程 + 物理分目录租户隔离）

系统统一采用单进程多用户自托管形态（移除 v0.1.0 单机免登录与 `--lan` 模式），在请求入口层执行会话认证、限流、配额守卫与 `TenantRuntimePool` 租户路由，**核心领域层与每用户的 12 张业务表完全复用 v1 实现**：

```mermaid
flowchart LR
  USER["手机 / 桌面浏览器（PWA）"] -->|"HTTPS 自有域名"| CF["Cloudflare Tunnel\nTLS 终止 + 边缘防护"]
  CF -->|"HTTP 127.0.0.1:3000"| SRV["apps/server（单进程）\n认证 / 限流 / 配额 / Admin API"]
  SRV --> CTRL[("control.db\nusers / sessions / invite_codes\nquota_usage_daily / admin_audit")]
  SRV --> SHARED["共享密钥文件\nDATA_DIR/secrets.json"]
  SRV --> POOL["TenantRuntimePool\nLRU 缓存 + 空闲回收"]
  POOL -->|"userId=usr_a"| UA[("users/usr_a/\nagentmeal.db + receipts/ + secrets.json")]
  POOL -->|"userId=usr_b"| UB[("users/usr_b/\nagentmeal.db + receipts/ + secrets.json")]
```

- **模型凭据与配额解析顺序：** 租户发起对话或小票识别前，优先读取 `<DATA_DIR>/users/<userId>/secrets.json`（若用户配置了个人 BYOK Key，直接走个人 Key 且不扣共享配额）；否则在完成本地前置校验（会话锁、图片大小/魔数与有效 Key）后，先经 `control.db` 按配置时区（默认 `Asia/Shanghai`）原子预留当日 `chat` 或 `vision` 配额；若上游模型失败/超时且未产出有效结果则自动补偿回滚。
- **租户池引用计数与优雅停机：** `TenantRuntimePool` 为每笔在途请求签发租约（`inFlight` 引用计数），被 LRU 挤出、空闲回收或管理员禁用时延迟关闭活跃 SQLite 连接，待在途请求归零后释放；`apps/server` 收到 `SIGINT` / `SIGTERM` 后拒绝新业务请求（`503 SERVICE_UNAVAILABLE`）、中止活跃 SSE 并排空在途租约后再安全关库，同时由后台定时器每 5 分钟清理空闲租户、过期会话、（按可选 `AGENTMEAL_RECEIPT_RETENTION_DAYS`）超期已确认/已取消小票原图，并为启用临期推送的租户执行每日一次幂等的本地临期 Webhook 巡检（不调用外部模型）。
- **首位管理员初始化：** 通过环境变量（`AGENTMEAL_ADMIN_USERNAME` / `AGENTMEAL_ADMIN_PASSWORD`）或初始化命令创建首位管理员账号，管理员登录即可使用全部饮食功能并进入管理后台签发邀请码。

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
  core/                   # 核心领域服务、小票入库流、四层上下文引擎、Tool 业务处理器、脱敏器
  adapters/               # SQLite Repository、本地 ImageStore、Pi Runtime + ModelProvider（pi-agent-core / pi-ai）
  fakes/                  # 内存 Repository、确定性 FakeStreamFn / FakeModelProvider 与脱敏测试夹具
```

依赖方向铁律：

- `packages/protocol` 不依赖仓库内任何其他包，仅允许极简运行时校验库（如 `zod`）。
- `packages/core` 只依赖 `packages/protocol` 与自身定义的抽象接口（Repository、ModelProvider、Clock、ImageStore），**禁止**导入任何 HTTP 框架、React、SQLite 驱动或特定厂商模型 SDK。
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
| `POST /api/v1/intake-drafts/from-image` | 上传单张或多张（最多 4 张）小票/订单截图，调用 VLM 合并生成单份入库草稿 | 兼容 `file` 与多张 `files`；逐张校验魔数与总大小 `<= 10MB`；检测任一张 SHA-256 重复并提示；按 1 次 `vision` 配额计费 |
| `GET /api/v1/intake-drafts/:id` | 获取草稿详情与解析明细 | 返回原始识别字段、置信度与标准化建议 |
| `POST /api/v1/intake-drafts/:id/confirm` | 提交用户勾选/修改后的草稿并确认入库 | 单事务写入库存并标记 `confirmed`，幂等 |
| `GET / POST / PATCH / DELETE /api/v1/inventory` | 食材库存列表、筛选、手动新增、编辑与核销 | 支持按存储位置、状态与临期天数过滤 |
| `GET / POST / PATCH / DELETE /api/v1/shopping-list`、`POST /api/v1/shopping-list/clear-purchased` | 采购待买清单管理、勾选/恢复与清理已购项 | 租户隔离；支持与小票确认入库单事务自动核销联动 |
| `GET / PUT /api/v1/settings/reminders`、`POST /api/v1/settings/reminders/test` | 配置当前用户的临期 Webhook 轻推送并触发测试发送 | Webhook URL/Secret 存租户 `secrets.json` 永不明文回传；强制 SSRF 校验与测试防刷限流 |
| `GET / PUT /api/v1/profile` | 读取与更新用户画像（过敏原、忌口、厨具、常备调料与首次新手引导状态） | 过敏原变更与首次引导完成写入审计事件；支持通过 `completeOnboarding` 幂等完成或重置引导 |
| `GET / POST / DELETE /api/v1/meal-logs` | 查询、手动补录或撤销近期餐食记录 | 供近期去重与历史复盘 |
| `GET / POST /api/v1/conversations`、`PATCH / DELETE /api/v1/conversations/:id` | 创建、列出（支持过滤归档）、重命名、归档/取消归档与删除对话会话 | 自动初始化空 `WorkingContext`；首轮发送消息后按对话内容自动回写默认标题；删除时级联清理消息、工作记忆、摘要与待确认动作 |
| `POST /api/v1/conversations/:id/messages` | 发送用户消息并建立 SSE 流返回推理、Tool 事件与回答 | 同会话并发发送快速返回 `409 CONVERSATION_BUSY`；严格串行写队列 + 每 20s `: ping` 保活；同步返回新生成的 `PendingAction` 列表 |
| `PATCH /api/v1/conversations/:id/working-context` | 用户在 UI 上手动清除或编辑当前当餐约束标签 | 立即生效于下一轮上下文拼装 |
| `POST /api/v1/pending-actions/:id/decision` | 用户批准（`approve`）或拒绝（`reject`）待确认动作 | 批准时支持附带微调参数；单事务执行并幂等 |
| `GET / PUT /api/v1/settings/provider` | 配置个人可选 BYOK 模型 Provider（`chatModel` / `visionModel` 独立配置，默认 DeepSeek） | 永不回传明文 API Key；同时返回当前处于「个人 Key」还是「系统共享配额（今日剩余 X/Y）」 |
| `GET /api/v1/privacy/receipts`、`POST /api/v1/privacy/receipts/purge` | 查看当前用户未清理原图体积并一键/按天数清理已确认原图 | 保护 `pending_review` 草稿，保留库存与审计元数据 |
| `GET /api/v1/auth/status`、`POST /api/v1/auth/register`、`POST /api/v1/auth/login`、`POST /api/v1/auth/logout` | 认证状态查询（含当前用户信息与角色）、邀请码注册、账密登录与退出登出 | 注册需有效 `InviteCode`；登录/注册带滑窗限流（`429`）；签发 `HttpOnly` 会话 Cookie |
| `GET /api/v1/admin/overview`、`GET / POST / DELETE /api/v1/admin/invites` | 管理员查看全局概览、生成/吊销邀请码 | 强制校验 `role === "admin"` |
| `GET / PATCH /api/v1/admin/users`、`GET / PUT /api/v1/admin/settings/shared-provider` | 管理员查看用户列表与磁盘占用、启停账号、调整单人每日配额与配置共享模型 Key | 共享 Key 仅写入 `<DATA_DIR>/secrets.json`，普通用户完全不可见 |

## 5. 存储与状态

默认数据目录位于主机目录（如 `~/.agent-meal/`，可通过环境变量 `AGENTMEAL_DATA_DIR` 覆盖，方便持久化挂载与测试隔离）。

| 路径 / 存储介质 | 存放内容 | 生命周期与权限 |
| --- | --- | --- |
| `<DATA_DIR>/control.db` | 控制面表：`users`、`sessions`、`invite_codes`、`quota_usage_daily`、`admin_audit_events` | 版本化单向 SQL 迁移；密码仅存 `scrypt` 盐哈希，会话仅存 `SHA-256` 哈希 |
| `<DATA_DIR>/users/<userId>/agentmeal.db` | 该用户独占的 14 张业务主表：`inventory_items`、`receipt_images`、`intake_drafts`、`intake_draft_items`、`intake_draft_images`、`user_profiles`、`meal_logs`、`conversations`、`messages`、`working_contexts`、`context_summaries`、`pending_actions`、`shopping_list_items`、`reminder_settings`、`audit_events` | Node 22+ 内置 `node:sqlite`（WAL + 外键）；由 `TenantRuntimePool` 按 LRU 懒加载并空闲关闭 |
| `<DATA_DIR>/users/<userId>/receipts/<yyyy-mm>/<id>.<ext>` | 该用户上传的小票/订单截图原图 | 仅服务端按归一化白名单路径读写；支持一键或按天数清理已确认原图而不影响库存 |
| `<DATA_DIR>/secrets.json` 与 `<DATA_DIR>/users/<userId>/secrets.json` | 管理员共享模型 API Key / 用户个人 BYOK Key 与可选临期 Webhook URL/Secret | 独立于 SQLite 与普通配置（POSIX `0600`），采用临时文件 + `fsync` + 原子 `rename` 写入，支持可选 `AGENTMEAL_SECRETS_MASTER_KEY`（AES-256-GCM 静态加密），严禁写入数据库或前端存储 |
| `<DATA_DIR>/logs/server.log*` | 脱敏 JSONL 运行日志 | 统一经 `redact()` 写入，单文件 10MB、最多保留 5 份轮转 |

## 6. 性能、成本与资源约束

- **本地操作延迟：** 库存查询、草稿保存与动作确认等本地 SQLite 操作 P95 延迟 <= 100ms。
- **流式首字体验：** 对话接口必须支持 SSE 流式输出，前端实时展示「正在查询库存 / 临期食材」等 Tool 状态反馈，避免长时间白屏等待。
- **外部模型调用节流与预算：**
  - 仅在用户主动上传小票图片、发送对话消息或触发上下文摘要压缩时调用外部模型 API；禁止后台静默轮询调用大模型。
  - 单次对话回合限制最多执行 **6 轮 Tool Calling**，超出则安全收敛并返回已获信息摘要，防止死循环与费用失控。
  - 严格控制单次请求的上下文 Token 预算（见 [05-agent-context.md](05-agent-context.md)）。
- **离线与异常恢复：** 无外网或模型 API 不可用时，库存浏览、手动增删改、画像编辑与餐史查看仍可完全正常使用；进行中的对话流中断不破坏已保存的历史消息与库存一致性。
