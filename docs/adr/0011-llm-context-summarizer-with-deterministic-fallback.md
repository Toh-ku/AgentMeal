# ADR 0011: 启用 LLM 滚动摘要压缩器并保留确定性降级路径

- 状态：Accepted
- 日期：2026-12-07
- 关联：[docs/spec/05-agent-context.md](../spec/05-agent-context.md)、[ADR 0004](0004-four-layer-context-and-tool-gate.md)、[ADR 0005](0005-adopt-pi-sdk-for-agent-loop-and-model-runtime.md)

## 背景（Context）

[ADR 0004](0004-four-layer-context-and-tool-gate.md) 与 [05-agent-context.md](../spec/05-agent-context.md) 定义了四层上下文管理架构，其中 L4 依赖结构化滚动摘要（`ContextSummary`）在不丢弃用户关键偏好与决策的前提下压缩长对话历史。

然而当前生产组装代码 `apps/server/src/tenant-pool.ts` 在构造 `ContextCompactor` 时默认注入的仍是 `DeterministicFallbackSummarizer`（纯规则关键词提取与文本截断），尚未接入真实 LLM 摘要器。短对话期间感知不明显，但在超过 16 条消息或估算 Token 越界后的长会话中，用户中途表达的细微口味取舍、否决菜品原因与未决问题无法被准确提炼，导致 Agent 出现“聊久了就忘事”的体验退化。

## 决策（Decision）

- **在适配器层实现 `PiContextSummarizer`：**
  - 在 `packages/adapters/src/pi/` 新增 `PiContextSummarizer`，实现 `packages/core` 既有的 `ContextSummarizer` 抽象接口，遵守核心层不依赖模型 SDK 的架构红线。
  - 输入为「上一版 `ContextSummary` + 本次待压缩旧消息（经 `redactString` 脱敏）+ 当前 `WorkingContext`」，指令模型输出严格匹配 `ContextCompactionResultSchema` 的 JSON（`confirmedDecisions`、`rejectedOptions`、`mentionedFacts`、`openQuestions`），支持 `response_format: { type: "json_object" }` 与 `temperature <= 0.2`。
- **组合式降级（LLM 优先 + 确定性保底）：**
  - 生产环境 `TenantRuntimePool` 默认装配 `FallbackAwareSummarizer(piContextSummarizer, deterministicFallbackSummarizer)`：优先调用 `PiContextSummarizer`（施加独立硬超时，默认 `25_000 ms`）；若当前租户未配置可用 API Key、模型调用超时/报错或返回非合规 JSON，自动降级为 `DeterministicFallbackSummarizer` 或保留上一版有效 `ContextSummary`，绝不中断主对话回复。
- **不阻塞首字体验且不二次扣减用户聊天配额：**
  - 滚动摘要仅在单回合助手回复落库后触发；可先完成 `done` 事件推送或在后台受控异步执行（受同会话互斥锁或独立串行压缩队列保护，避免并发覆盖摘要）。
  - 压缩作为系统内部上下文维护开销，不额外扣减用户每日聊天配额，但记录脱敏 `AuditEvent`（含摘要来源 `llm` / `deterministic_fallback` 与耗时），便于管理员评估模型开销。

## 备选方案（Alternatives）

- **长期保留纯规则 `DeterministicFallbackSummarizer`：** 零模型成本且稳定，但对自然语言表达（如隐含忌口、多轮比选后的折中决定）提炼能力太弱，长对话体验显著落后于消费级 Agent。
- **放弃滚动摘要，直接把全量历史塞给大上下文窗口模型：** Token 成本随轮次线性膨胀，违反 [00-baseline.md](../spec/00-baseline.md) 的四层上下文铁律，且会加剧共享 Key 的账单风险。
- **引入向量数据库（RAG）做全历史语义召回：** 对单人家庭饮食会话属于过度设计，且碎片化召回难以完整保留“先提议→再否决→最后改主意”的时序因果关系；结构化滚动摘要更贴合饮食决策场景。

## 后果（Consequences）

- **正面收益：**
  - 真正兑现四层上下文架构在长对话中的记忆质量，显著降低多轮规划一周食谱时的重复沟通成本。
  - 在断网、欠费、模型故障与离线 E2E 测试环境下保持 100% 确定性安全降级。
- **代价与约束：**
  - 每次触发压缩会增加一次低成本 LLM 调用（约每 8–16 条消息触发 1 次），需在管理员审计与文档中透明说明共享 Key 的小幅额外消耗。
  - 需补充适配器单测与模拟解析失败降级的回归测试。
