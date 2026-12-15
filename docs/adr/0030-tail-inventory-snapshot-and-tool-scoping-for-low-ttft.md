# ADR 0030: 尾部动态在库清单注入与工具收敛优先并行策略

- 状态：Accepted
- 日期：2026-12-15
- 影响规范：05
- 关联：[docs/spec/00-baseline.md](../spec/00-baseline.md)、[docs/spec/05-agent-context.md](../spec/05-agent-context.md)、[ADR 0004](0004-four-layer-context-and-tool-gate.md)、[ADR 0005](0005-adopt-pi-sdk-for-agent-loop-and-model-runtime.md)、[ADR 0029](0029-natural-conversational-persona-and-pacing-in-l1-policy.md)

## 背景（Context）

实测在开启默认思考的对话模型（如 `step-5`）下，单次对话首字延迟（TTFT）可达 30–40 秒。毫秒级审计日志分析表明，本地执行耗时不足 20ms，99% 以上耗时来自单次用户提问触发了 4–5 轮串行 LLM 工具往返：

1. **实体 ID 跨轮遗忘（Entity ID Forgetting）：** `toPiHistoryMessages()` 为遵守协议配对与控制体积跳过历史 `role: "tool"` 消息，导致上一轮查到的食材 `itemId` 在下一轮丢失，模型为调用 `meal_propose_adopt` 被迫重新执行 `inventory_search`。
2. **冗余工具调用（Redundant Tool Calls）：** L2 虽已注入画像、临期与近 5 天餐史，但缺少当前在库食材清单，且 L1 与工具描述仍强调「推荐前必须先调用 `inventory_search` / `inventory_list_expiring`」，诱导模型同轮重复检索并重查 `profile_get`、`meal_log_recent`。
3. **串行拆轮次：** 模型常将无依赖工具（如 `working_context_patch` 与 `meal_propose_adopt`）拆成多轮串行，叠加思考模型单轮 5–14 秒思考耗时后延迟成倍放大。

同时，若将易变的当前在库清单直接写入 System Prompt 前部的 L2，每次确认扣减/入库都会导致 L2 之后的 L3 与 L4 历史消息前缀 KV-Cache 失效。

## 决策（Decision）

- **保持 L1 / L2 / L3 原有层级不变，在最新用户消息前追加「尾部动态在库清单」块：**
  - `L3 WorkingContext` 维持在 System Prompt 原位置不动；
  - 每次拼装上下文时，仅将当前活跃在库食材的精简快照（固定确定性排序 `expires_at ASC, id ASC`，每条仅含 `itemId`、名称、数量与单位、存储位置与剩余天数，不含毫秒级 `updatedAt`，默认上限 40 条并标注是否截断）作为尾部动态状态块注入在最新一轮用户消息之前，既避免污染 `Tools + L1 + L2 + L3 + L4 历史` 的前缀 KV-Cache，又让模型跨轮随时持有最新库存与精确 `itemId`。
- **收敛冗余读工具调用边界，并引导「优先并行」调用：**
  - 修订 `L1_STATIC_POLICY` 与相关读工具描述：明确说明画像、临期、近期餐史与未截断的当前在库清单已实时注入，**无需重复调用** `profile_get`、`meal_log_recent`、`inventory_list_expiring` 或无条件 `inventory_search`；仅当尾部在库清单标记「已截断」或需按特殊条件筛选时再按需检索。
  - 在 L1 中明确引导：同一轮需要调用多个无依赖工具（例如同时更新工作记忆与发起采纳提案）时，**优先在同一轮并行调用**，避免无意义的串行多轮往返（不作为强制拦截条件）。
- **暂不引入服务端按名称兜底解析 `itemId`：** 尾部动态在库清单已为常规家庭冰箱（5–30 项）提供完整精确 `itemId`，现阶段不增加按名称模糊匹配补齐 `itemId` 的逻辑，保持库存扣减严格按精确 `itemId` 执行，避免同名多批次误扣。

## 备选方案（Alternatives）

- **将当前在库清单直接塞入 L2 System Prompt：** 实现略简单，但每次库存扣减或入库后都会使 L2 之后的 L3 与全部 L4 对话历史前缀 KV-Cache 失效；尾部追加注入在几乎不增加复杂度的前提下保留了前缀缓存命中率。
- **把历史 `role: "tool"` 原始 JSON 完整回灌到对话历史：** 需持久化原始 `tool_call` 配对结构且会引入已过时的旧库存快照，同时快速膨胀 L4 上下文。
- **在提案工具中增加服务端按名称自动匹配 `itemId`（确定性实体解析）：** 当尾部动态清单已直接提供完整精确 `itemId` 时收益极小，且同名不同购买批次（FEFO）存在误扣风险；待未来出现超大库存频繁截断场景时再按需评估。

## 后果（Consequences）

- **正面收益：**
  - 常规推荐与采纳场景的工具往返轮次可从 4–5 轮压降至 1–2 轮，显著降低思考模型与普通模型的首字延迟（TTFT）与总耗时。
  - 彻底消除跨轮丢失 `itemId` 导致的二次查库，同时避免因库存变化频繁击穿 `Tools + L1 + L2 + L3 + L4` 前缀 KV-Cache。
- **代价与约束：**
  - 每轮请求尾部新增约 200–450 tokens 的精简在库快照（仅在当前轮生效，不写入数据库历史消息表，不累积膨胀）。
  - 需同步核对 `ContextAssembler` 与 `AgentService` 的上下文组装契约及对应单测/E2E 测试（如 `E2E-AGENT-RECOMMEND` 仍需验证工具按需调用与真实库存核实逻辑）。
