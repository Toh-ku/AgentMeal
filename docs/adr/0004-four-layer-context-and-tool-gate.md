# ADR 0004: 采用四层上下文管理架构与写操作确认门禁（PendingAction）

- 状态：Accepted
- 日期：2026-12-06
- 关联：[docs/spec/02-architecture.md](../spec/02-architecture.md)、[docs/spec/03-security.md](../spec/03-security.md)、[docs/spec/05-agent-context.md](../spec/05-agent-context.md)

## 背景（Context）

「今天吃什么」并非单轮一次性问答，而是一个依赖持续状态的决策过程：
- 用户冰箱食材数量可能很多，不能无脑把整张库存表塞进 Prompt；
- 用户存在跨会话不变的硬约束（过敏原、忌口、厨具、常备调料）以及每餐动态变化的软约束（耗时、人数、不想吃辣、已否决候选）；
- 多轮追问容易超出上下文窗口或导致模型遗忘早期约束；
- 用户采纳推荐后需要闭环更新库存、餐史与画像，但大模型存在幻觉或误解意图风险，不能放任模型静默篡改持久化数据。

## 决策（Decision）

- **四层上下文架构（`packages/core/context`）：**
  - **L1 静态规则与红线：** 固定系统指令、过敏原红线、禁编库存规则；
  - **L2 持久化记忆摘要：** 轻量注入 `UserProfile`（过敏原/忌口永不裁剪）、临期 Top-N 食材与近 5 天 `MealLog` 菜名；
  - **L3 会话级工作记忆（`WorkingContext`）：** 独立持久化的结构化对象，维护当餐餐次、人数、耗时、排除项与候选状态，并在前端展示为可清除标签；
  - **L4 对话窗口 + 滚动压缩 + 按需 Tool 拉取：** 仅保留最近窗口原始消息，早期轮次按结构化 `ContextSummary` 滚动压缩；全量库存检索、完整餐史等由 Agent 通过只读 Tool 按需获取。
- **Tool 权限分级与写操作门禁：**
  - 只读类 Tool（`inventory.search`、`inventory.list_expiring`、`meal_log.recent`、`profile.get`）直接执行；
  - 会话态 Tool（`working_context.patch`）直接更新当前会话临时约束并可随时在 UI 清除；
  - 持久化变更类 Tool（`inventory.propose_consume`、`meal_log.propose_record`、`profile.propose_update`）**禁止直接修改主表**，统一创建 `PendingAction` 返回前端卡片，仅在用户显式批准后由核心层事务幂等执行。
- **过敏原确定性二次防线：** 核心层对提案类动作与结果执行确定性过敏原校验，不单纯依赖模型自觉遵守 Prompt。

## 备选方案（Alternatives）

- **全量数据注入 System Prompt（无 Tool / 无分层）：** 实现最简单，但库存与餐史增长后 Token 成本飙升、注意力分散，且无法实现库存扣减与状态闭环，沦为一次性问答系统。
- **允许 Agent 通过 Tool 直接修改库存与画像（无需确认）：** 交互更自动，但模型一旦误判「用户只是随口问问番茄炒蛋」为「已经做了」，就会静默扣错库存或污染过敏原配置，违反本仓库「安全失败」不可妥协红线。
- **仅靠对话文本窗口，不建显式 `WorkingContext` 与 `ContextSummary`：** 超过 10 轮后模型极易遗忘「今晚只有 15 分钟」「刚才否决过宫保鸡丁」等关键约束，且用户无法直观查看或撤销某条上下文。

## 后果（Consequences）

- **正面收益：** 上下文 Token 可控、关键约束不丢、推荐基于真实数据、库存与记忆形成安全可逆的闭环；核心引擎与状态机完全可脱离大模型做确定性单元测试与 E2E 测试。
- **代价与约束：** 相比纯聊天接口增加了 `WorkingContext`、`ContextSummary` 与 `PendingAction` 三类状态表与前端交互卡片，需要配套严格的幂等与状态机测试。
