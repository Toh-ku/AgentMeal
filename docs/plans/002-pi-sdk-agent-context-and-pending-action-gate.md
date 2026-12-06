# Plan 002: 接入 Pi SDK 与 DeepSeek、落地四层上下文引擎与 PendingAction 确认门禁

> **执行者须知：** 严格按步骤顺序执行本计划。每完成一步都必须运行对应的 **Verify** 命令并比对预期结果。一旦触发任何 **STOP 条件**，立即停下并向维护者汇报，不要擅自发挥。全部完成后，在 [README.md](README.md) 更新本计划状态。

> **漂移检查（Drift check，执行前必跑）：** `git diff --stat 4becba6..HEAD -- docs/spec/ docs/adr/ packages/protocol/`。
> 如果基线规范、已接受 ADR 或 `packages/protocol` 在本计划起草后发生破坏性变更导致下方「当前状态」失效，立即 **STOP**。

## 基本信息

- 里程碑：M1
- 规模：L
- 风险：HIGH（涉及外部 Pi SDK 实际导出签名、DeepSeek 文本与视觉模型兼容以及 Agent 写操作安全边界）
- 依赖：[Plan 001](001-workspace-protocol-sqlite-and-intake-core.md)（已完成）；Step 1 需实测并关闭 [open-questions.md](../spec/open-questions.md) `Q02`
- 规划基准：`4becba6`, 2026-12-06

## 为什么做这件事

完成后，AgentMeal 将打通 **M1 完整后端闭环**——不仅能通过真实的 DeepSeek 视觉模型识别小票/订单截图生成入库草稿，更能通过基于 **Pi SDK**（`@earendil-works/pi-agent-core` + `@earendil-works/pi-ai`）的受控 Agent Loop 与四层上下文引擎（L1 静态红线、L2 画像/临期/近 5 天餐史、L3 当餐 `WorkingContext`、L4 `ContextSummary` + 滑动窗口 + 按需 Tool 检索）给出基于真实冰箱库存的饮食建议；所有库存扣减、餐食记录与长期画像变更都经 `PendingAction` 门禁等待用户显式确认后事务幂等执行。

本计划实现 [05-agent-context.md](../spec/05-agent-context.md)（第 1–6 节）、[02-architecture.md](../spec/02-architecture.md)（核心主路径 B 与对话/餐史/待确认动作端点）、[03-security.md](../spec/03-security.md)（过敏原二次防线与模型输出不可信校验）、[04-delivery.md](../spec/04-delivery.md)（M1 后半段 E2E 与真实冒烟退出标准）以及 [ADR 0004](../adr/0004-four-layer-context-and-tool-gate.md) 与 [ADR 0005](../adr/0005-adopt-pi-sdk-for-agent-loop-and-model-runtime.md)。

## 当前状态

- `feat/m1-plan-001` 分支（`4becba6`）已完成 Plan 001：`packages/protocol` 已定义全部 11 类核心实体与 8 个 Agent Tool Schema；SQLite `0001_initial_schema` 已建好 `meal_logs`、`conversations`、`messages`、`working_contexts`、`context_summaries`、`pending_actions` 等全部 12 张表；库存、画像、小票草稿入库与密钥脱敏已跑通 24 条自动化测试。
- 尚未安装 Pi SDK 依赖（`packages/adapters/src/pi/` 尚未创建），`apps/server` 当前使用 `UnconfiguredVisionProvider` 占位，且尚未实现 `MealLog` / `Conversation` / `WorkingContext` / `ContextSummary` / `PendingAction` 的 Repository、核心服务与 SSE 对话接口。

## 范围边界

**范围内（In scope）：**

- 实测 npm 上 Pi SDK 包（`@earendil-works/pi-agent-core` 与 `@earendil-works/pi-ai`，若上游命名有差异则以实测结果核实）的导出签名、`transformContext`/`convertToLlm`/`beforeToolCall`/`afterToolCall`/`streamFn` 行为、Zod → JSON Schema 桥接方式及 DeepSeek 对话 + 视觉模型配置，附证据更新 [open-questions.md](../spec/open-questions.md) `Q02`；
- 在 `packages/protocol` 补充对话消息、SSE 事件流、`WorkingContext` 局部编辑与 `PendingAction` 决策 API Schema；
- 在 `packages/core` 实现：
  - `MealLogService`、`ConversationService`、`WorkingContextService`、`PendingActionService`（含 `approve`/`reject`/`expired` 状态机与幂等执行）；
  - 四层上下文引擎 `packages/core/src/context/`（`ContextAssembler` Token 预算与裁剪优先级——过敏原/忌口永不裁剪、`ContextCompactor` 滚动摘要触发与失败安全回退、轻量中英文 Token 估算器）；
  - 确定性过敏原校验器 `packages/core/src/security/allergen-guard.ts`；
  - 8 个 Agent Tool 的纯领域处理器与注册表 `packages/core/src/agent/tool-handlers.ts`（Read / SessionWrite / MutateProposal 三级权限，写类 Tool 严禁直接改主表）；
  - `AgentRuntime` 抽象端口（`packages/core` 仍不直接依赖 Pi SDK）；
- 在 `packages/adapters` 补齐 `MealLog` / `Conversation` / `WorkingContext` / `ContextSummary` / `PendingAction` 的 SQLite Repository（及 `packages/fakes` 内存实现与契约测试），并实现 `packages/adapters/src/pi/`：
  - `PiAgentRuntime`（封装 `pi-agent-core`，挂载 `transformContext` / `convertToLlm` / `beforeToolCall` / `afterToolCall` / `streamFn`，支持外部注入 `FakeStreamFn`）；
  - `PiVisionIntakeProvider`（基于 `pi-ai` 调用用户配置的 `visionModel`，默认 DeepSeek `deepseek-flash` OpenAI-compatible 协议，强制 Prompt 过滤非食品与个人隐私）；
  - Zod → JSON Schema 工具参数桥接（并校验 `check:deps` 零违规）；
- 在 `apps/server` 暴露 `/api/v1/meal-logs`、`/api/v1/conversations`、`/api/v1/conversations/:id/messages`（SSE 流式对话）、`/api/v1/conversations/:id/working-context`、`/api/v1/pending-actions/:id/decision`，并将 `UnconfiguredVisionProvider` 替换为基于当前 `SecretStore` 动态构造的 `PiVisionIntakeProvider`；
- 落地单元测试、Repository 契约测试与 5 个自动化 E2E 场景（覆盖 M1 剩余 3 条：`E2E-AGENT-RECOMMEND`、`E2E-PENDING-ACTION-GATE`、`E2E-CONTEXT-MULTI-TURN`，并提前验证 `E2E-ALLERGEN-GUARD` 与 `E2E-CONTEXT-COMPACTION`）；
- 提供真实 DeepSeek API 手工冒烟脚本（不把真实 Key 写入仓库）并完成一次真实环境手工冒烟验证记录。

**范围外（Out of scope）：**

- `apps/web` 前端界面（留待 M2）；
- 局域网 `--lan` 模式口令鉴权（留待 M2）；
- 离线本地 OCR 引擎或除 DeepSeek / OpenAI-compatible 外的专项厂商特性调优。

## 常用命令

```powershell
# 依赖方向检查、全工作区严格类型检查与全量测试（沙箱内可直接执行）
node scripts/check-deps.mjs
node scripts/typecheck-all.mjs
.\node_modules\.bin\vitest run

# 安装新增 pnpm 依赖（Windows 下需按环境约定运行）
pnpm --filter @agent-meal/adapters add <pi-sdk-packages>
```

## 实施步骤

### Step 1: 实测 Pi SDK 包导出与 DeepSeek 配置方案（推进/关闭 `Q02`）

1. 查询并核实 npm 上 Pi SDK 最新稳定版本（优先核实 `@earendil-works/pi-agent-core` / `@earendil-works/pi-ai` 与 `@mariozechner/pi-agent-core` / `@mariozechner/pi-ai` 的当前发布状态与实际导出 API）。
2. 将核实后的包安装到 `packages/adapters`（严禁安装到 `packages/protocol` 或 `packages/core`），并编写最小冒烟脚本验证：
   - `Agent` / `agentLoop` 是否支持自定义 `streamFn`、`transformContext`、`convertToLlm`、`beforeToolCall`、`afterToolCall` 及事件订阅；
   - Zod Schema → JSON Schema 转换传给 `AgentTool.parameters` 后能正确完成参数解析与工具派发；
   - `pi-ai` 如何配置 OpenAI-compatible 自定义 `baseUrl`（`https://api.deepseek.com`）与独立 `chatModel` / `visionModel`（含多模态 `image` content block）。
3. 将实测包名、版本号与导出结论记录到 [open-questions.md](../spec/open-questions.md) `Q02`；若包名与 [ADR 0005](../adr/0005-adopt-pi-sdk-for-agent-loop-and-model-runtime.md) 假设不一致，立即触发 STOP 条件汇报确认。

**Verify:** `node scripts/check-deps.mjs` 与最小 Pi SDK 离线 `FakeStreamFn` 冒烟测试通过 → 退出码 `0`。

### Step 2: 扩展 `packages/protocol` 对话、SSE 与 `PendingAction` 契约 + 补齐存储适配器

1. 在 `packages/protocol/src/api.ts` 补充：
   - `CreateConversationInputSchema`、`SendMessageInputSchema`、`AgentSseEventSchema`（`text_delta` / `tool_start` / `tool_end` / `working_context_updated` / `pending_action_created` / `done` / `error`）；
   - `CreateMealLogInputSchema`、`DecidePendingActionInputSchema`（`decision: "approve" | "reject"`, 可选微调 `overridePayload`）与 `DecidePendingActionOutputSchema`（含 `alreadyDecided: boolean`）；
   - `ContextCompactionResultSchema`（严格校验压缩输出 JSON）。
2. 在 `packages/core/src/ports/index.ts` 新增 `MealLogRepository`、`ConversationRepository`、`PendingActionRepository`、`AgentRuntime`、`ContextSummarizer` 抽象接口。
3. 在 `packages/adapters/src/sqlite/repositories.ts` 与 `packages/fakes/src/index.ts` 实现上述 3 个 Repository，并扩充 `packages/adapters/test/repository-contract.test.ts` 同时验证 InMemory 与真实 SQLite。

**Verify:** `node scripts/typecheck-all.mjs` 与 `.\node_modules\.bin\vitest run packages/protocol packages/adapters` → 全部通过。

### Step 3: 实现 `packages/core` 四层上下文引擎、过敏原守卫与 `PendingAction` 状态机

1. **过敏原确定性守卫（`packages/core/src/security/allergen-guard.ts`）：** 基于 `UserProfile.allergens` 及内置常见中文别名映射（如「花生/花生米/花生酱」「牛奶/纯牛奶/鲜奶」「虾/鲜虾/虾仁」等），对提案类 Tool 入参与回复文本执行确定性检测，命中返回结构化拦截详情。
2. **四层上下文引擎（`packages/core/src/context/`）：**
   - `token-estimator.ts`：轻量中英文混合估算器（中文字符约 1.5 tokens/字、ASCII 约 0.25 tokens/字符 + 结构开销）；
   - `context-assembler.ts`：按 [05-agent-context.md](../spec/05-agent-context.md) 第 1 节拼装 L1（静态红线）、L2（`UserProfile` + 临期 Top-10 + 近 5 天 `MealLog` 菜名，预算 ~1,200 tokens，**过敏原/忌口永不裁剪**）、L3（`WorkingContext` JSON 摘要，预算 ~600 tokens）、L4（最新 `ContextSummary` + 最近窗口原始消息，预算 ~5,400 tokens）；
   - `context-compactor.ts`：达到 16 条未压缩消息或估算 4,500 tokens 时，保留最近 4 轮（8 条）不动，调用 `ContextSummarizer` 滚动生成符合 `ContextSummarySchema` 的摘要并持久化；失败或 Schema 非法时安全回退，绝不覆盖旧摘要或丢弃 L1/L2/L3。
3. **领域服务与 8 个 Tool 处理器（`packages/core/src/agent/`、`meal-log/`、`conversation/`、`pending-action/`）：**
   - 实现 `MealLogService`、`ConversationService`、`WorkingContextService` 与 `PendingActionService`（单事务执行 `approve`：扣减库存钳制 >= 0、写 `MealLog`、更新 `UserProfile`、写 `AuditEvent`，重复 `approve` 严格幂等；过期或已决策拒绝再次变更）；
   - 实现 8 个 Tool 处理器（`inventory.search`、`inventory.list_expiring`、`meal_log.recent`、`profile.get`、`working_context.patch`、`inventory.propose_consume`、`meal_log.propose_record`、`profile.propose_update`），所有 MutateProposal 经过敏原守卫校验后只写 `pending_actions` 表并返回 `requiresUserConfirmation: true`。

**Verify:** `.\node_modules\.bin\vitest run packages/core` → 上下文预算裁剪、过敏原永不裁剪、压缩失败回退、过敏原拦截与 `PendingAction` 幂等状态机单元测试全部通过。

### Step 4: 实现 `packages/adapters/src/pi/`（Pi SDK Agent Loop + DeepSeek 多模态视觉适配器）

1. 实现 `packages/adapters/src/pi/zod-json-schema.ts`：将 `packages/protocol` 的 8 个 Tool Zod Schema 转换为标准 JSON Schema。
2. 实现 `packages/adapters/src/pi/pi-agent-runtime.ts`（封装 `pi-agent-core`）：
   - 将 `packages/core/context` 接入 `transformContext`；
   - 在 `convertToLlm` 中过滤 UI 专用消息、序列化自定义上下文并执行 `redact()`；
   - 在 `beforeToolCall` 中强制执行 **最多 6 轮 Tool 调用守卫**、Zod 二次参数校验（失败返回结构化自修复提示，单 Tool 最多重试 1 次）与过敏原前置拦截；
   - 在 `afterToolCall` 中写入脱敏 `AuditEvent` 并截断超长 Tool 结果；
   - 默认通过 `pi-ai` 构造 `streamFn`（支持 DeepSeek OpenAI-compatible 协议与独立 `chatModel`），并允许测试注入确定性 `FakeStreamFn`。
3. 实现 `packages/adapters/src/pi/pi-vision-provider.ts`（封装 `pi-ai`）：
   - 读取独立 `visionModel`（默认 `deepseek-flash`）与可选覆盖 `visionProvider`/`visionBaseUrl`/`visionApiKey`；
   - 构造显式忽略姓名/手机号/地址/支付号、仅提取食品与购买日期的提取 Prompt，返回解析后的 `unknown` JSON 交给 `IntakeService` 做 Zod 校验。
4. 在 `packages/fakes` 新增确定性 `FakePiStreamFn`（支持脚本化多轮 Tool Call、流式文本块、故意触发过敏原或超轮次调用、触发摘要压缩）。

**Verify:** `node scripts/check-deps.mjs`、`node scripts/typecheck-all.mjs` 与 `.\node_modules\.bin\vitest run packages/adapters` → 依赖方向零违规且真实 `pi-agent-core` + `FakePiStreamFn` 契约测试通过。

### Step 5: 扩展 `apps/server` 对话 SSE 与决策路由 + 落地 5 个 E2E 测试

1. 在 `apps/server/src/app.ts` 新增并挂载：
   - `GET / POST / DELETE /api/v1/meal-logs`
   - `GET / POST /api/v1/conversations` 与 `GET /api/v1/conversations/:id`
   - `POST /api/v1/conversations/:id/messages`（Hono `streamSSE`，实时推送 `tool_start`/`tool_end`/`text_delta`/`working_context_updated`/`pending_action_created`/`done`/`error` 事件，且持久化消息与触发压缩）
   - `PATCH /api/v1/conversations/:id/working-context`
   - `POST /api/v1/pending-actions/:id/decision`
2. 在 `apps/server/src/app.ts` 默认装配 `PiAgentRuntime` 与 `PiVisionIntakeProvider`（仍支持测试通过 `options` 注入 `FakeStreamFn` / `FakeVisionIntakeProvider`）。
3. 落地并运行自动化 E2E 测试（真实 `apps/server` + 真实 `pi-agent-core` 循环 + 真实临时 SQLite）：
   - `tests/e2e/agent-recommend.test.ts`（`E2E-AGENT-RECOMMEND`）
   - `tests/e2e/pending-action-gate.test.ts`（`E2E-PENDING-ACTION-GATE`）
   - `tests/e2e/context-multi-turn.test.ts`（`E2E-CONTEXT-MULTI-TURN`）
   - `tests/e2e/context-compaction.test.ts`（`E2E-CONTEXT-COMPACTION`）
   - `tests/e2e/allergen-guard.test.ts`（`E2E-ALLERGEN-GUARD`）

**Verify:** `node scripts/check-deps.mjs`、`node scripts/typecheck-all.mjs` 与 `.\node_modules\.bin\vitest run` → 全部静态检查、单测、契约测试与全部 9 条后端 E2E 场景 100% 通过。

### Step 6: 真实 DeepSeek API 手工冒烟清单与文档收尾

1. 新增不提交任何密钥的本地冒烟脚本 `scripts/smoke-deepseek.mjs`（从环境变量 `AGENTMEAL_MODEL_API_KEY` 读取 DeepSeek Key，可选传入脱敏小票测试图路径），验证一次真实的：
   - DeepSeek `chatModel` 多轮 Tool Call 推荐 + `PendingAction` 生成；
   - DeepSeek `visionModel`（`deepseek-flash`）图片结构化提取 JSON 校验。
2. 更新 [04-delivery.md](../spec/04-delivery.md) E2E 场景表路径与 [open-questions.md](../spec/open-questions.md) `Q02` 状态；若无真实 Key 现场运行冒烟，将本计划在 [README.md](README.md) 标记为 `DONE (manual run pending)` 并如实写明待手工验证清单。

**Verify:** `node scripts/check-deps.mjs`、`node scripts/typecheck-all.mjs` 与 `.\node_modules\.bin\vitest run` → 全部通过；若提供 DeepSeek Key 则执行 `node scripts/smoke-deepseek.mjs` 并记录真实脱敏输出。

## 测试计划

- **单元测试：**
  - `packages/core/test/context-assembler.test.ts`（四层预算、过敏原/忌口永不裁剪、临期 Top-N 注入）
  - `packages/core/test/context-compactor.test.ts`（16 条 / 4,500 tokens 触发阈值、结构化摘要更新、压缩失败安全回退）
  - `packages/core/test/allergen-guard.test.ts`（精确匹配、常见别名匹配、无过敏原放行）
  - `packages/core/test/pending-action.test.ts`（`approve` 事务执行与幂等、`reject` 反馈至 `WorkingContext`、`expired` 拦截）
  - `packages/adapters/test/pi-runtime.test.ts`（6 轮 Tool 上限截断、Zod 校验失败 1 次自修复、UI 消息过滤与脱敏）
- **契约测试：**
  - `packages/adapters/test/repository-contract.test.ts`（扩充 `MealLog`、`Conversation`/`WorkingContext`/`ContextSummary`、`PendingAction` 双重契约测试）
- **E2E 测试（对应 [04-delivery.md](../spec/04-delivery.md)）：**
  - `tests/e2e/agent-recommend.test.ts`（`E2E-AGENT-RECOMMEND`）
  - `tests/e2e/pending-action-gate.test.ts`（`E2E-PENDING-ACTION-GATE`）
  - `tests/e2e/context-multi-turn.test.ts`（`E2E-CONTEXT-MULTI-TURN`）
  - `tests/e2e/context-compaction.test.ts`（`E2E-CONTEXT-COMPACTION`）
  - `tests/e2e/allergen-guard.test.ts`（`E2E-ALLERGEN-GUARD`）

## 完成标准（Done criteria）

- [x] `node scripts/check-deps.mjs`、`node scripts/typecheck-all.mjs` 与 `.\node_modules\.bin\vitest run` 全部实际运行并通过
- [x] `Q02` 已附 Pi SDK 实测包版本、导出签名与 DeepSeek 适配结论更新到 [open-questions.md](../spec/open-questions.md)
- [x] [04-delivery.md](../spec/04-delivery.md) 中对应 5 条 E2E 场景已更新为真实测试文件路径
- [x] 已完成真实 DeepSeek 手工冒烟（`deepseek-flash` 最低思考档位小票识别入库 + `deepseek-chat` Pi SDK 多轮 Tool Call 推荐端到端通过）
- [x] 已在 [README.md](README.md) 更新本计划状态为 `DONE`

## STOP 条件

- npm 实际发布的 Pi SDK 包名、许可证或核心生命周期钩子（`transformContext`/`convertToLlm`/`beforeToolCall`/`afterToolCall`/`streamFn`）与 [ADR 0005](../adr/0005-adopt-pi-sdk-for-agent-loop-and-model-runtime.md) 存在重大不兼容（须先停下汇报并按需更新 ADR）。
- DeepSeek 官方 OpenAI-compatible 接口在 `pi-ai` 下无法支持多轮 Tool Calling 或视觉模型图片块传输，需要调整适配策略。
- 发现任何允许 Agent 绕过 `PendingAction` 直接写正式库存、餐史或画像的路径。
- 同一项检查在尝试修复两次后依然失败。

## 维护备注（Maintenance notes）

- 执行 Step 1 前先切新特性分支（如 `feat/m1-plan-002`），严禁直接在 `main` 提交。
- **执行结论（2026-12-06）：**
  - 已在 `packages/adapters` 引入 `@earendil-works/pi-agent-core@1.8.0` 与 `@earendil-works/pi-ai@1.8.0`（MIT），完整跑通真实 `Agent` 循环 + 离线 `createFakePiStreamFn` 全链路；
  - 全部 9 条后端 E2E（含 M1 全部场景与 M2 提前落地的 `E2E-CONTEXT-COMPACTION`、`E2E-ALLERGEN-GUARD`）自动化通过；
  - 已完成真实 DeepSeek 端到端冒烟验证并关闭 `Q02`：确认 `deepseek-chat` 需 `snake_case` 工具名、`deepseek-flash` 视觉提取采用最低思考档位 `thinking: { type: "enabled" }` + `reasoning_effort: "low"` + `response_format: { type: "json_object" }`（`maxTokens: 8192`）；M1 退出标准已全部达成。
