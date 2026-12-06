# 02. 架构规范

适用 ADR：[0001](../adr/0001-record-architecture-decisions.md)、[0002](../adr/0002-local-first-web-and-ts-monorepo.md)、[0003](../adr/0003-vlm-draft-confirm-ingestion.md)、[0004](../adr/0004-four-layer-context-and-tool-gate.md)、[0005](../adr/0005-adopt-pi-sdk-for-agent-loop-and-model-runtime.md)。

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

1. `apps/web` 上传图片至 `apps/server`（校验 MIME 类型、大小上限与文件内容签名）。
2. `packages/core/intake` 计算原图 SHA-256 哈希检查是否疑似重复上传，经 `ImageStore` 保存本地凭证，并调用 `ModelProvider.extractReceipt()` 解析结构化草稿。
3. VLM 输出经 `packages/protocol` Zod Schema 严格校验与字段标准化（去噪非食品项、补全默认存储位置与预估保质期建议），生成状态为 `pending_review` 的 `IntakeDraft`。解析失败时标记为 `failed` 并允许人工手动录入，绝不静默写库。
4. 用户在 Web 界面勾选、修改数量/名称/保质期后提交确认；`intake` 在单次 SQLite 事务内按**购买批次独立新增** `InventoryItem`（每条保留自身 `purchasedAt`、`expiresAt` 与来源草稿 ID，不做跨批次静默合并，以便按先到期先吃 FEFO 精准追踪临期）、更新草稿状态为 `confirmed` 并写入 `AuditEvent`。

### 核心主路径 B：Agent 对话推荐与上下文闭环

1. `apps/web` 向 `apps/server` 发起 SSE 流式对话请求（携带 `conversationId` 与用户消息）。
2. `packages/core/context` 组装四层上下文（静态红线 + 用户画像/临期/餐史摘要 + 当餐 `WorkingContext` + 历史 `ContextSummary` 与最近窗口消息），详细机制见 [05-agent-context.md](05-agent-context.md)。
3. `packages/core/agent` 通过抽象 `AgentRuntime` 接口委托给 `packages/adapters/pi`（基于 `@earendil-works/pi-agent-core` + `@earendil-works/pi-ai`）驱动受控 Agent Loop：在 `transformContext` / `convertToLlm` 阶段挂载四层上下文与脱敏，在 `beforeToolCall` / `afterToolCall` 阶段执行轮次守卫、过敏原校验与审计；按需执行只读 Tool（查库存、临期、餐史、画像）与会话工作记忆更新 Tool；遇到涉及库存扣减、餐食记录或长期画像变更的提案类 Tool 时，生成 `PendingAction` 并以事件形式推送给前端，不在模型循环中直接落库。
4. 对话回合结束后，若满足压缩阈值，触发 `ContextSummary` 滚动压缩并持久化；用户点击前端待确认卡片的「确认」后，后端校验状态与幂等键并在事务中执行持久化副作用。

## 2. 进程与运行单元

| 进程 / 组件 | 职责 | 约束说明 |
| --- | --- | --- |
| `apps/server`（本地 Node.js 服务） | 托管 `/api/v1/*` HTTP + SSE 接口；生产/一键运行模式下同时托管 `apps/web` 构建后的静态资源 | 单进程运行；薄壳层，不编写核心业务规则；默认监听 `127.0.0.1:3000` |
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
| `POST /api/v1/intake-drafts/from-image` | 上传小票/订单截图，调用 VLM 生成入库草稿 | 校验图片类型与大小（<= 10MB）；检测 SHA-256 重复并提示 |
| `GET /api/v1/intake-drafts/:id` | 获取草稿详情与解析明细 | 返回原始识别字段、置信度与标准化建议 |
| `POST /api/v1/intake-drafts/:id/confirm` | 提交用户勾选/修改后的草稿并确认入库 | 单事务写入库存并标记 `confirmed`，幂等 |
| `GET / POST / PATCH / DELETE /api/v1/inventory` | 食材库存列表、筛选、手动新增、编辑与核销 | 支持按存储位置、状态与临期天数过滤 |
| `GET / PUT /api/v1/profile` | 读取与更新用户画像（过敏原、忌口、厨具、常备调料等） | 过敏原变更写入审计事件 |
| `GET / POST / DELETE /api/v1/meal-logs` | 查询、手动补录或撤销近期餐食记录 | 供近期去重与历史复盘 |
| `POST /api/v1/conversations` | 创建或列出对话会话 | 自动初始化空 `WorkingContext` |
| `POST /api/v1/conversations/:id/messages` | 发送用户消息并建立 SSE 流返回推理、Tool 事件与回答 | 同步返回新生成的 `PendingAction` 列表 |
| `PATCH /api/v1/conversations/:id/working-context` | 用户在 UI 上手动清除或编辑当前当餐约束标签 | 立即生效于下一轮上下文拼装 |
| `POST /api/v1/pending-actions/:id/decision` | 用户批准（`approve`）或拒绝（`reject`）待确认动作 | 批准时支持附带微调参数；单事务执行并幂等 |
| `GET / PUT /api/v1/settings/provider` | 配置与连通性检测模型 Provider（支持对话模型 `chatModel` 与视觉模型 `visionModel` 独立配置，v1 默认优先适配 DeepSeek OpenAI-compatible 协议） | 永不向前端回传明文 API Key，仅返回脱敏掩码；默认视觉模型复用主 Provider 凭据，亦允许单独覆盖 |

## 5. 存储与状态

默认数据目录位于用户本地目录（如 `~/.agent-meal/`，可通过环境变量 `AGENTMEAL_DATA_DIR` 覆盖，方便测试隔离）。

| 路径 / 存储介质 | 存放内容 | 生命周期与权限 |
| --- | --- | --- |
| `<DATA_DIR>/agentmeal.db`（SQLite） | 业务主表：`inventory_items`、`receipt_images`、`intake_drafts`、`intake_draft_items`、`user_profiles`、`meal_logs`、`conversations`、`messages`、`working_contexts`、`context_summaries`、`pending_actions`、`audit_events` | 版本化单向 SQL 迁移脚本管理 Schema；启动前自动检查迁移；单文件可整库备份 |
| `<DATA_DIR>/receipts/<yyyy-mm>/<id>.<ext>` | 用户上传的小票/订单截图原图 | 仅服务端按归一化白名单路径读写；支持用户手动清理旧图而不影响已入库食材 |
| 密钥存储（环境变量 / 独立受限文件） | 模型 API Key、局域网访问口令哈希 | 独立于业务数据库与普通配置，详述见 [03-security.md](03-security.md) |
| `<DATA_DIR>/logs/server.log` | 轮转运行日志（脱敏） | 统一经过脱敏器写入，按大小/天数自动轮转，可安全清理 |

> SQLite 具体 Node.js 驱动选型（`better-sqlite3` 或 Node 22 内置 `node:sqlite`）及 Drizzle ORM 使用方式尚需在 Windows/macOS 目标环境验证，标记为 `**(待验证)**`，见 [open-questions.md](open-questions.md) `Q01`。

## 6. 性能、成本与资源约束

- **本地操作延迟：** 库存查询、草稿保存与动作确认等本地 SQLite 操作 P95 延迟 <= 100ms。
- **流式首字体验：** 对话接口必须支持 SSE 流式输出，前端实时展示「正在查询库存 / 临期食材」等 Tool 状态反馈，避免长时间白屏等待。
- **外部模型调用节流与预算：**
  - 仅在用户主动上传小票图片、发送对话消息或触发上下文摘要压缩时调用外部模型 API；禁止后台静默轮询调用大模型。
  - 单次对话回合限制最多执行 **6 轮 Tool Calling**，超出则安全收敛并返回已获信息摘要，防止死循环与费用失控。
  - 严格控制单次请求的上下文 Token 预算（见 [05-agent-context.md](05-agent-context.md)）。
- **离线与异常恢复：** 无外网或模型 API 不可用时，库存浏览、手动增删改、画像编辑与餐史查看仍可完全正常使用；进行中的对话流中断不破坏已保存的历史消息与库存一致性。
