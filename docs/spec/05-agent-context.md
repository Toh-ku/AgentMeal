# 05. Agent 编排与上下文管理规范

适用 ADR：[0001](../adr/0001-record-architecture-decisions.md)、[0004](../adr/0004-four-layer-context-and-tool-gate.md)、[0005](../adr/0005-adopt-pi-sdk-for-agent-loop-and-model-runtime.md)、[0011](../adr/0011-llm-context-summarizer-with-deterministic-fallback.md)、[0012](../adr/0012-allergen-text-guard-negation-disambiguation.md)、[0015](../adr/0015-gate-conversational-inventory-mutations-via-pending-actions.md)、[0016](../adr/0016-adopt-atomic-meal-adopt-composite-action.md)、[0019](../adr/0019-shopping-list-and-receipt-reconciliation.md)、[0029](../adr/0029-natural-conversational-persona-and-pacing-in-l1-policy.md)、[0030](../adr/0030-tail-inventory-snapshot-and-tool-scoping-for-low-ttft.md)、[0037](../adr/0037-decompose-stateless-api-async-workers-and-cronjob.md)、[0038](../adr/0038-extract-stateless-llm-gateway-with-usage-ledger.md)。

AgentMeal 的核心不是把用户提问直接透传给大模型的纯问答外壳，而是一个**拥有显式状态、分层记忆、受控工具调用与写前确认门禁的饮食决策 Agent**。在 v1.0.0 云原生架构中，Agent Loop 运行在独立消费节点 `apps/worker-agent`，所有模型调用收口于无状态 `apps/llm-gateway`，长对话压缩经 PostgreSQL `outbox_events` 委托 `apps/worker-async` 异步执行。

## 1. 四层上下文管理架构

每轮对话发送给模型前，`packages/core/context` 按严格预算拼装四层上下文，**严禁将全量库存表或无裁剪对话历史直接塞入 Prompt**。

```mermaid
flowchart LR
  subgraph L1["L1 静态规则与安全红线（固定预算）"]
    P1["角色定位、工具使用规则\n过敏原绝对禁止红线\n禁止编造库存、写前确认规则"]
  end
  subgraph L2["L2 持久化记忆摘要（轻量常驻）"]
    P2A["UserProfile\n过敏原/忌口/口味/人数/厨具/常备调料"]
    P2B["临期提醒 Top-N\n3天内过期或已标记 low 食材"]
    P2C["近期餐史摘要\n近 5 天 MealLog 菜名列表"]
  end
  subgraph L3["L3 当餐工作记忆（会话级结构化状态）"]
    P3["WorkingContext\n餐次、临时人数、耗时上限\n临时排除项、当前候选与已拒绝菜品"]
  end
  subgraph L4["L4 对话窗口 + 滚动摘要 + 按需 Tool 结果"]
    P4A["ContextSummary\n早期轮次结构化压缩摘要"]
    P4B["最近 N 轮原始消息\n含本轮 Tool Call 检索结果"]
  end

  L1 --> ASM["ContextAssembler\nToken 预算校验与脱敏"]
  L2 --> ASM
  L3 --> ASM
  L4 --> ASM
  ASM --> WA["apps/worker-agent\nAgentRuntime.runTurn -> GatewayClient -> llm-gateway"]
```

### 各层内容与默认 Token 预算策略

| 层级 | 来源 | 注入方式 | 默认预算上限（估算） | 裁剪 / 降级策略 |
| --- | --- | --- | --- | --- |
| **L1 静态规则** | 代码内置模板（按 [ADR 0029](../adr/0029-natural-conversational-persona-and-pacing-in-l1-policy.md) 拆分为「沟通风格与对话节奏」和「后台安全与工具规则」两段） | System Prompt 首段 | ~800 tokens | 不可裁剪 |
| **L2 持久化记忆** | `UserProfile` + 临期 Top-10 + 近 5 天 `MealLog` 菜名 | System Prompt 结构化块 | ~1,200 tokens | 超限时优先保留过敏原、忌口、厨具与临期 Top-5，精简常备调料与餐史条数；**过敏原与忌口永不裁剪** |
| **L3 工作记忆** | 当前会话 `WorkingContext` JSON 摘要 | System Prompt 尾部动态块 | ~600 tokens | 超限时仅保留最近 5 条候选/已拒绝记录；当前餐次、耗时上限与临时排除项永不裁剪 |
| **L4 历史与工具结果** | `ContextSummary` + 最近 4 轮（8 条）原始消息 + 尾部动态在库清单快照（[ADR 0030](../adr/0030-tail-inventory-snapshot-and-tool-scoping-for-low-ttft.md)，仅当前轮生效不落历史表，保护前部前缀 KV-Cache）+ 本轮按需 Tool 返回 | Messages 列表 | ~5,400 tokens | 触发异步滚动压缩（见第 4 节）；在库快照默认最多注入 40 条（确定性排序 `expires_at ASC, id ASC`）并标注是否截断；单条 Tool 返回超过上限时由核心层分页/截断并提示筛选条件 |

> 上述 Token 估算阈值基于典型 8k–16k 有效关注窗口设计，本地零依赖四分桶 Token 估算器（汉字 `1.2`、全角标点 `1.0`、数字/JSON 结构符 `0.5`、其他 ASCII `0.28`）在 M2 校准并验证，默认压缩阈值（16 条消息 / 4,500 tokens）保持不变（见 [open-questions.md](open-questions.md) `Q03`）。

## 2. 工作记忆（WorkingContext）结构与收敛机制

多轮对话中用户常逐步收窄条件，为防止临时约束淹没在长文本或被压缩丢失，系统为每个 `Conversation` 持久化一份结构化 `WorkingContext`：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `mealSlot` | `breakfast \| lunch \| dinner \| snack \| unspecified` | 目标餐次 |
| `servings` | `number \| null` | 当餐临时人数（为空时回退到 `UserProfile.defaultServings`） |
| `maxPrepMinutes` | `number \| null` | 当餐可接受耗时上限（分钟） |
| `cravings` | `string[]` | 当餐想吃的方向（如「清淡」「带汤」「下饭」） |
| `exclusions` | `string[]` | 当餐临时排除的食材、口味或做法（如「不要辣」「不想开油锅」） |
| `prioritizeIngredients` | `string[]` | 本餐明确想优先消耗的食材名称或 ID |
| `candidates` | `Array<{ id, title, usedItemIds, missingItems, estMinutes, status }>` | 当前会话内已提出并跟踪的候选菜品（`proposed` / `rejected` / `selected`） |

前端对话页顶部以可交互标签形式展示生效中的 `WorkingContext`，用户可随时点击清除某个过时约束，立即生效于下一轮上下文拼装。

## 3. Tool 契约清单与权限分级

所有 Tool 的入参、出参均在 `packages/protocol` 中以 Zod Schema 定义。Tool 严格分为三级：**只读查询（Read）**、**会话态更新（SessionWrite）**、**持久化变更提案（MutateProposal）**。

| Tool 名称 | 权限级别 | 用途 | 核心输入 | 副作用与确认要求 |
| --- | --- | --- | --- | --- |
| `inventory_search` | Read | 按关键词、分类、存储位置、状态分页查询真实库存 | `{ query?, category?, location?, status?, limit? }` | 无副作用，直接执行 |
| `inventory_list_expiring` | Read | 查询指定天数内临期或已过期食材 | `{ withinDays: number, includeExpired?: boolean }` | 无副作用，直接执行 |
| `meal_log_recent` | Read | 查询近 N 天餐食记录（含菜名、食材、反馈） | `{ days: number, limit?: number }` | 无副作用，直接执行 |
| `profile_get` | Read | 读取完整用户画像（含全部常备调料与厨具） | `{}` | 无副作用，直接执行 |
| `shopping_list_get` | Read | 查询当前用户的采购待买清单（默认 `pending`） | `{ status?, limit? }` | 无副作用，直接执行 |
| `working_context_patch` | SessionWrite | 增量更新当前会话的当餐约束与候选菜品状态 | `{ mealSlot?, maxPrepMinutes?, addExclusions?, removeExclusions?, upsertCandidates?, ... }` | 仅修改当前会话 `WorkingContext`，可直接在 UI 撤销，无需二次弹窗 |
| `shopping_list_propose_add` | MutateProposal | 对话中缺少配料或低库存需补货时，提议批量加入采购待买清单 | `{ items: Array<{ name, category?, quantity?, unit?, notes? }>, reason? }` | **不直接写清单**；生成 `shopping_list_add` `PendingAction`，受过敏原硬拦截保护，确认后去重入表 |
| `inventory_propose_add` | MutateProposal | 用户口述无小票买菜或冷启动批量补录食材时，提议按批次新增库存 | `{ items: Array<{ name, category?, quantity, unit, location?, estimatedShelfLifeDays?, expiresAt?, notes? }>, reason? }` | **不直接写库存**；生成 `inventory_add` `PendingAction`，支持确认前微调后单事务入库 |
| `inventory_propose_adjust` | MutateProposal | 用户盘点剩余量、标为偏少/用完或报损丢弃时，针对已核实 `itemId` 提议调整库存 | `{ items: Array<{ itemId, itemName?, setQuantity?, status?, notes?, reason }>, summary? }` | **不直接写库存**；生成 `inventory_adjust` `PendingAction`，目标不存在时安全跳过 |
| `inventory_propose_consume` | MutateProposal | 在用户决定做某道菜后，提议扣减对应食材数量或标记已用完 | `{ items: Array<{ itemId, deltaQty?, markConsumed?, reason }>, mealTitle? }` | **不直接写库存**；生成 `PendingAction`，待用户点确认后事务扣减 |
| `meal_log_propose_record` | MutateProposal | 提议记录一顿餐食（适用于外卖/外出就餐仅记餐史） | `{ mealDate, mealSlot, title, usedItems, notes? }` | **不直接写餐史**；生成 `PendingAction`，待用户确认 |
| `meal_propose_adopt` | MutateProposal | 用户采纳某道现做菜品时优先调用，一次生成「记录餐史 + 关联扣减库存」组合确认动作 | `{ mealDate, mealSlot, title, usedItems, consumeItems, notes? }` | **不直接写库**；生成 `meal_adopt` `PendingAction`，确认后于单次 PostgreSQL 事务原子写入餐史并扣减库存，受过敏原硬拦截保护 |
| `profile_propose_update` | MutateProposal | 当用户在对话中表达长期偏好变更（如「我对花生过敏」「新买了电高压锅」），提议更新长期画像 | `{ patch: Partial<UserProfile>, reason: string }` | **不直接改画像**；生成 `PendingAction`，待用户确认 |

> **命名兼容约束：** 所有 Tool 名称统一使用 `snake_case`（严格满足 `^[a-zA-Z0-9_-]+$`），兼容 DeepSeek、OpenAI、Anthropic 与 Gemini 等全部主流函数调用协议。

### 组合动作体验约定

当用户明确表示「就做番茄滑蛋吧」时，Agent 优先单次调用 `meal_propose_adopt` 生成一张统一的 `meal_adopt`（「采纳并更新库存」）组合确认卡片，用户可取消勾选单项或微调扣减数量后一键确认，在单次 PostgreSQL 事务内原子写入餐史与扣减库存；若同回合产生多张独立待确认卡片，前端亦提供「全部确认」收口按钮。

## 4. 异步上下文滚动压缩（Outbox + Optimistic Lock）

当满足任一条件时在回合结束后触发异步压缩：
- 当前未压缩原始消息达到 **16 条（约 8 轮对话）**；或
- L4 历史消息估算 Token 数超过预算阈值（默认 **4,500 tokens**）。

异步编排与一致性规则：
1. **事务内投递 Outbox：** `AgentService` 落库本轮消息时，若检测到达到阈值，在**同一 PostgreSQL 事务**内向 `outbox_events` 写入一条 `context.compaction_requested` 事件（携带 `conversationId`、`workingContext` 与 `expectedPreviousCoveredUntilMessageId`），绝不在请求主链路内阻塞等待摘要模型。
2. **中继与执行：** `apps/worker-async` 通过 `FOR UPDATE SKIP LOCKED` 拉取 `outbox_events` 投递至 Kafka `outbox.events`，并在消费侧运行 `ContextCompactor`（保留最近 **4 轮（8 条）** 完整原始消息不动，滚动合并压缩更早消息为 `ContextSummary`）。
3. **LLM 优先与零额度扣费：** `worker-async` 默认经 `FallbackContextSummarizer` 调用 `GatewayContextSummarizer`（指向 `apps/llm-gateway` `POST /internal/v1/summarize`，受独立硬超时保护，输出经 `ContextCompactionResultSchema` 严格校验）。`llm-gateway` 在 `llm_usage_ledger` 中记录本次压缩的 Token 与成本遥测，但 **`credits_charged` 固定为 `0`**，系统不向用户扣减额度。若 Gateway 不可用或返回非法结构，自动降级为 `DeterministicFallbackSummarizer`；**绝不丢弃 L1、L2（过敏原/忌口）与 L3（`WorkingContext`）**。
4. **乐观锁防并发覆盖：** `PgConversationRepository.saveContextSummary(summary, { expectedPreviousCoveredUntilMessageId })` 在事务中执行 `SELECT id FROM conversations WHERE id = $1 FOR UPDATE`，校验当前最新 `covered_until_message_id IS NOT DISTINCT FROM $expected` 且借助 `UNIQUE (conversation_id, covered_until_message_id)` 约束；若已有更新版本的摘要提交，安全返回 `{ saved: false }` 并跳过落库，杜绝乱序消息覆盖新摘要。

## 5. 分布式 Agent 执行循环与护栏（Worker + Pi SDK + Gateway）

Agent Loop 由运行在 `apps/worker-agent` 中的 `PiAgentRuntime`（封装 `@earendil-works/pi-agent-core`）驱动，底层通过 `createGatewayStreamFn` 调用 `apps/llm-gateway` `/internal/v1/chat/stream`（携带 `X-Correlation-Id: <runId>` 将多轮工具调用串联归因，单次 HTTP 请求保留独立 `X-Request-Id`）。核心领域逻辑通过 Pi 原生生命周期钩子注入：

| Pi SDK / Worker 节点 | AgentMeal 挂载职责 |
| --- | --- |
| Redis 分布式锁 & 取消订阅 | `apps/worker-agent` 消费 `conversation.commands` 时先获取 `conv-lock:<userId>:<conversationId>`（30s TTL，每 10s 续约），检查 `GET run:cancel:<runId>` 并订阅 `conv:cancel:<conversationId>`；流式帧同步写入 Kafka `conversation.events`、Redis List `run:events:<runId>` 与 Pub/Sub `conv:events:<runId>` |
| `AgentMessage[]` 扩展消息 | 同时承载标准对话消息与应用自定义消息（如 `PendingAction` 卡片事件、`ContextSummary` 摘要锚点、状态提示） |
| `transformContext(messages, signal)` | 调用 `packages/core/context` 执行四层上下文预算校验、已落库 `ContextSummary` 裁切与近期窗口组装 |
| `convertToLlm(messages)` | 过滤 UI 专用消息、将自定义状态块归一化为标准 LLM `Message[]` 并经过统一脱敏函数 |
| `AgentTool`（Zod → JSON Schema 桥接） | 注册表驱动执行第 3 节定义的 Read / SessionWrite / MutateProposal 三级工具 |
| `beforeToolCall` | 执行单回合最大工具轮次守卫、Zod 入参二次校验与过敏原确定性预拦截；违规时阻断执行或返回结构化错误 |
| `afterToolCall` | 写入脱敏 `AuditEvent`、对工具结果执行长度截断/分页保护；必要时触发 `terminate` 收敛 |
| `streamFn` | 生产环境经 `createGatewayStreamFn` 接入 `apps/llm-gateway`；容器集成测试通过 `apps/llm-gateway` 连接协议级 `MockLlmServer` 验证完整 `pi-agent-core` 循环 |

核心护栏规则（独立于底层 SDK 必须恒成立）：

1. **最大工具轮次与优先并行策略：** 单次用户消息触发的推理循环最多执行 **6 次 Tool 轮次**（支持并鼓励单轮并行调用多个互不依赖的 Tool）。达到上限仍未结束时，在 `beforeToolCall` 拦截后续调用并注入收敛指令，要求模型基于已获取数据直接回复。
2. **输入输出严格校验：** 模型生成的 Tool 参数在 `beforeToolCall` / 工具入口经 `packages/protocol` Zod Schema 校验；若参数非法，向模型返回结构化校验错误供其自修复（单 Tool 最多重试 1 次），再次失败则终止该 Tool 并安全提示用户。
3. **禁止编造库存与去模板化推荐原则：** L2 与尾部动态在库快照已实时注入画像、临期、近 5 天餐史及在库食材清单（含精确 `itemId`）。若尾部快照未截断，模型应直接据此核对与推荐，**无需重复调用**只读 Tool；面向用户回复采用自然口语，同时必须实事求是区分家里现有库存、常备调料与缺少/可替代项，严禁编造库存。
4. **过敏原确定性二次防线：** 当 `UserProfile.allergens` 非空时，核心层在 `beforeToolCall` 对即将生成的 `PendingAction`（`inventory_propose_consume`、`meal_log_propose_record`、`meal_propose_adopt` 与 `shopping_list_propose_add`）执行零豁免确定性关键词/食材别名硬拦截；对最终自然语言回复执行分句级规避语境消歧（`checkAllergensInReplyText`），避免对「已为您避开花生油」类安全说明误报警告，同时对所有正向或不确定提及坚持 Fail-safe 追加安全警告并写入 `AuditEvent`。

## 6. PendingAction 生命周期

```mermaid
stateDiagram-v2
  [*] --> pending: Agent 调用 MutateProposal Tool
  pending --> approved: 用户点击确认（可附带微调）
  pending --> rejected: 用户点击取消/忽略
  pending --> expired: 超过有效期（默认 24 小时）或关联库存已失效
  approved --> [*]: PG 事务执行副作用 + 写入 AuditEvent
  rejected --> [*]: 将拒绝结果反馈至 WorkingContext
  expired --> [*]
```

- 同一 `PendingAction` 仅允许从 `pending` 跃迁一次；重复提交 `approve` 时按幂等语义返回首次执行结果。
- 批准 `inventory_propose_consume` 时，若对应食材当前余额小于拟扣减量，后端在事务中将数量下限钳制为 `0` 并将状态更新为 `consumed`（绝不出现负数库存），同时在结果中明确告知用户实际扣减值。
