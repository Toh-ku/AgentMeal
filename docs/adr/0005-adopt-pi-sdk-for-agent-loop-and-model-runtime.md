# ADR 0005: 直接采用 Pi SDK（`pi-agent-core` + `pi-ai`）驱动 Agent Loop 与多厂商模型适配

- 状态：Accepted
- 日期：2026-12-06
- 关联：[docs/spec/00-baseline.md](../spec/00-baseline.md)、[docs/spec/02-architecture.md](../spec/02-architecture.md)、[docs/spec/05-agent-context.md](../spec/05-agent-context.md)、[docs/references.md](../references.md)

## 背景（Context）

AgentMeal 需要一套轻量化、流式、多厂商无关的 Agent Loop 与 Tool Calling 运行时，用于支撑四层上下文管理（`WorkingContext`、`ContextSummary`、按需 Tool 检索）与写操作确认门禁（`PendingAction`）。从零手写流式 Tool Call 拼接、多轮工具派发、中断（`AbortSignal`）处理以及 OpenAI / Anthropic / Gemini 多厂商协议适配，工程维护成本高且容易出现流式边界 Bug。

开源项目 **Pi**（`earendil-works/pi`，原 `badlogic/pi-mono`，**MIT 许可证**）提供了极简、模块化的 TypeScript SDK：
- `@earendil-works/pi-agent-core`：无框架绑定的有状态 Agent 运行时，原生提供 `Agent` / `agentLoop`、`AgentMessage[]` 扩展消息模型、`transformContext`、`convertToLlm`、`beforeToolCall`、`afterToolCall` 生命周期钩子、`streamFn` 注入与事件流订阅；
- `@earendil-works/pi-ai`：统一多厂商 LLM / 多模态流式抽象层（覆盖 OpenAI、Anthropic、Google Gemini、OpenRouter、Ollama 等协议）。

## 决策（Decision）

- **直接引入 Pi SDK 作为默认运行时：** 采用 `@earendil-works/pi-agent-core` 承担 Agent Loop 调度、Tool 执行编排与流式事件分发；采用 `@earendil-works/pi-ai` 承担多厂商文本流式对话与多模态小票图片识别的底层协议通信。
- **通过适配器隔离依赖边界：** 将 `pi-agent-core` 与 `pi-ai` 封装在 `packages/adapters/pi` 中，实现 `packages/core` 定义的 `AgentRuntime` 与 `ModelProvider` 抽象接口。`packages/core` 仍保持纯领域逻辑，不直接耦合 Pi SDK 具体版本或厂商网络细节。
- **核心能力与 Pi Hook 一一映射：**
  - `transformContext`：挂载 `packages/core/context` 的四层上下文拼装与滚动压缩引擎（L4 窗口裁剪 + `ContextSummary` 合并）；
  - `convertToLlm`：过滤 UI 专用消息（如 `PendingAction` 展示卡片、状态提示），归一化自定义状态并执行统一脱敏；
  - `beforeToolCall` / `afterToolCall`：挂载最大工具轮次限制、Zod 参数二次校验、过敏原确定性拦截与 `AuditEvent` 审计记录；
  - `streamFn`：生产环境接入 `@earendil-works/pi-ai`，E2E 测试环境注入 `packages/fakes` 的确定性 `FakeStreamFn`，使测试直接跑通真实 `pi-agent-core` 循环而不依赖外网。
- **契约桥接：** `packages/protocol` 维持 Zod 作为系统单一契约来源，由 `packages/adapters/pi` 将 Zod Tool Schema 转换为标准 JSON Schema 提供给 `pi-agent-core` 的 `AgentTool` 定义。

## 备选方案（Alternatives）

- **完全自研 Agent Loop 与各厂商 HTTP 适配器：** 掌控度最高，但需自行维护流式增量解析、多轮 Tool Call 状态机与多家大模型 Wire Protocol 差异，拖慢 M1 闭环交付。
- **引入重型全栈 Agent 框架（如 LangChain.js / Mastra 等）：** 抽象层过重、隐式 Prompt 逻辑多，与本项目「极简透明、可控四层上下文、严格依赖边界」原则冲突。
- **在 `packages/core` 直接依赖 `pi-agent-core` 与 `pi-ai`：** 虽减少一层薄封装，但一旦上游包命名或 API 演进（如已发生的 `@mariozechner/pi-*` 迁移至 `@earendil-works/pi-*`），改动会扩散至所有核心领域模块。

## 后果（Consequences）

- **正面收益：** 直接复用经过实战验证的极简 Agent Loop 与多厂商流式/多模态协议层；`transformContext` / `convertToLlm` / `beforeToolCall` 钩子与四层上下文架构及安全门禁高度契合；通过注入 `streamFn` 可离线高速测试真实循环逻辑。
- **代价与约束：** 需在 M1 初始化前核实 `@earendil-works/pi-agent-core` 与 `@earendil-works/pi-ai` 的当前稳定版本、包导出 API、Zod → JSON Schema 互操作及多模态结构化输出兼容性（已登记至 [open-questions.md](../spec/open-questions.md) `Q02`）。
