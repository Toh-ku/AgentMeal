# ADR 0027: 视觉小票识别采用跨厂商通用低思考策略、精简提示词与 16384 输出上限

- 状态：Accepted
- 日期：2026-12-15
- 影响规范：07
- 关联：[docs/spec/00-baseline.md](../spec/00-baseline.md)、[docs/spec/07-vlm-receipt-intake.md](../spec/07-vlm-receipt-intake.md)、[ADR 0003](0003-vlm-draft-confirm-ingestion.md)、[ADR 0005](0005-adopt-pi-sdk-for-agent-loop-and-model-runtime.md)、[ADR 0009](0009-http-hardening-model-timeouts-and-sse-keepalive.md)

## 背景（Context）

此前 `PiVisionIntakeProvider` 仅对 `model.provider === "deepseek"` 硬编码传入 `thinking: { type: "enabled" }` 与 `reasoning_effort: "low"`，并将视觉识别的输出上限固定为 `maxTokens: 8192`。

当管理员在运行中将共享模型切换为 `openai_compatible` 通道下默认开启思考的多模态模型（如 `step-5`）时，普通文字对话正常，但小票识别触发 `视觉模型返回空文本 (stopReason=length, blocks=thinking)`：模型在思考阶段耗尽了全部 `8192` 输出 Token，尚未生成正文 JSON 即被截断。随着多厂商主流多模态模型普遍内置思考能力，继续针对单个厂商或模型名写特判无法适应后续模型切换，需要一套不依赖具体厂商的通用收敛方案。

## 决策（Decision）

- **移除单厂商硬编码，统一使用跨厂商通用低思考协议能力：** 移除 `PiVisionIntakeProvider` 中仅针对 `deepseek` 的私有字段分支；所有视觉小票识别请求统一通过 Pi SDK（`pi-ai`）的跨厂商协议能力与标准低思考参数（原生协议经 SDK `reasoning` 低档配置，`openai-completions` 统一传递标准 `reasoning_effort: "low"`）控制思考强度。
- **在系统 Prompt 中加入通用精简思考约束：** 在 `RECEIPT_EXTRACTION_SYSTEM_PROMPT` 中明确指示模型将小票识别视为直接图文提取任务，保持极简思考并直接输出严格合法 JSON，不展开冗长推理或逐项反复验算，作为对所有模型生效的通用软约束。
- **将视觉识别最大输出 Token 上限提升至 `16384`：** 将 `PiVisionIntakeProvider` 与 `resolvePiModelConfig(..., "vision")` 中的默认 `maxTokens` 上限从 `8192` 调整为 `16384`，为多图合并长小票及默认思考模型预留充足的思考与 JSON 输出空间。
- **不引入 400 / 超时自动降级重试：** 保持单次 VLM 调用语义，不针对上游 400 参数拒绝或超时/截断追加自动重试链路；失败仍严格沿用既有 Fail-safe 路径（落 `failed` 草稿、记录脱敏 `errorSummary` 并自动回滚本次共享视觉配额）。

## 备选方案（Alternatives）

- **继续按厂商或模型名追加私有参数特判：** 每次切换新模型（如 StepFun、Qwen、GLM、Kimi 等）都可能再次触发同类截断，维护成本高且违背可插拔 VLM 设计原则（[ADR 0003](0003-vlm-draft-confirm-ingestion.md)）。
- **在适配器层增加 400 参数剥离重试或截断二次重试：** 会增加单次请求状态分支与延迟不确定性；当前优先保持单次调用简单可控，暂不引入自动重试降级。
- **在管理后台新增「视觉思考模式」配置项：** 会扩大协议、密文配置与管理端表单改动面；先以零 UI 侵入的通用默认策略落地，后续若确有强需求再另立 ADR 演进。

## 后果（Consequences）

- **正面收益：**
  - 消除视觉适配器中的单厂商硬编码，切换任意支持标准协议的推理多模态模型时均能获得一致的低思考控制与 `16384` 输出预算。
  - 改动收敛在 `packages/adapters/pi` 与 [07-vlm-receipt-intake.md](../spec/07-vlm-receipt-intake.md)，不改动 HTTP 协议、数据库结构与前端表单。
- **代价与约束：**
  - 若极少数严格校验字段或限制 `max_tokens < 16384` 的 `openai_compatible` 网关拒绝 `reasoning_effort` 或 `16384` 上限并返回 400，系统不会自动降级重试，会直接标记草稿失败并回滚视觉配额，需通过更换兼容网关或单独指定 `visionModel` 解决。
  - 若上游模型既忽略标准低思考参数又无视 Prompt 约束，在 `16384` 预算下仍可能触达 `60s` 视觉硬超时，届时需调大 `AGENTMEAL_VISION_TIMEOUT_MS` 或拆分轻量视觉模型。
