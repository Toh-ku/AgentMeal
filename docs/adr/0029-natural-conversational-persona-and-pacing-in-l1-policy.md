# ADR 0029: 核心 L1 提示词分离「沟通风格与节奏」与「后台安全规则」

- 状态：Accepted
- 日期：2026-12-15
- 影响规范：05
- 关联：[docs/spec/00-baseline.md](../spec/00-baseline.md)、[docs/spec/05-agent-context.md](../spec/05-agent-context.md)、[ADR 0004](0004-four-layer-context-and-tool-gate.md)、[ADR 0015](0015-gate-conversational-inventory-mutations-via-pending-actions.md)、[ADR 0016](0016-adopt-atomic-meal-adopt-composite-action.md)、[ADR 0028](0028-streamdown-markdown-and-collapsible-tool-activity-ui.md)

## 背景（Context）

当前 `packages/core/src/context/context-assembler.ts` 中的 `L1_STATIC_POLICY` 通篇由工程化的系统约束条款构成，混杂了大量内部工具名与系统术语（如 `inventory_search`、`*_propose_*`、`WorkingContext`、`待确认动作卡片`），并硬性要求回复区分「现有库存食材 / 常备调料 / 缺少或可替代食材」，缺少对「对话人设、语气与回复节奏」的明确约束。

实际使用中，模型受此引导易进入「向测试员汇报工具执行报告」的语态：在正文中主动播报“我调用了某某工具”“已更新工作记忆”“已生成待确认动作卡片”，并对简单的「今晚吃什么」一次性倾倒机械三栏清单与冗长菜谱，导致对话显得刻板、AI 味重。

## 决策（Decision）

- **将 `L1_STATIC_POLICY` 明确拆分为「沟通风格与对话节奏」与「后台安全与工具规则」两段：** 保持过敏原红线、禁止编造库存、写操作确认门禁（`PendingAction`）、优先组合采纳（`meal_adopt`）与采购清单联动等全部安全与业务规则零妥协、零放宽。
- **建立自然生活化的饮食助手人设与去工程腔红线：** 明确要求使用自然、简洁、接地气的中文口吻与用户交流；**禁止**在面向用户的正文中提及内部工具名、字段名、「L2 画像」「工作记忆」「待确认动作卡片」等系统术语，也禁止复述「我刚调用工具查询了库存」等幕后过程（触发确认卡片时仅用自然口语提示用户在下方确认即可）。
- **去机械模板、先结论后展开：** 取消「每道菜必列三栏台账」的机械格式约束，改为在自然语言推荐中顺带说明「家里现有什么（优先消耗临期）、缺哪样可省或可替换」；用户未追问详细做法前保持精炼（先给 1–3 个贴合当下的简明建议），追问后再展开具体步骤，少用客服套话。

## 备选方案（Alternatives）

- **仅在前端折叠工具轨迹，不调整 `L1_STATIC_POLICY`：** 模型仍会在正文中自行复述工具调用与机械三栏清单，无法根除语言层面的 AI 味与刻板感。
- **通过提高 `temperature` 或切换特定模型解决：** 属于玄学调参且高度依赖具体模型文风，无法在切换共享模型后稳定复现；从 L1 系统提示词源头定义清晰风格边界更稳定、跨模型通用。

## 后果（Consequences）

- **正面收益：**
  - 显著消除回复中的「客服套话」「工具执行播报」与「填表式模板」，让对话节奏更接近懂做饭的私人助手。
  - 与 [ADR 0028](0028-streamdown-markdown-and-collapsible-tool-activity-ui.md) 前端渲染升级形成闭环，改动收敛在 `packages/core/src/context/context-assembler.ts` 与 [05-agent-context.md](../spec/05-agent-context.md)，零契约破坏。
- **代价与约束：**
  - 需核对 `packages/core/test/context-assembler.test.ts` 中对 `L1_STATIC_POLICY` 关键词的断言，确保安全红线校验测试同步覆盖且继续通过。
  - 不同大模型对风格指令的遵循度存在差异，后续需结合真实多模型（如 `step-5`、DeepSeek 等）对话体感持续微调措辞。
