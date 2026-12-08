# ADR 0016: 采纳菜品并扣库存采用单事务复合动作 meal_adopt

- 状态：Accepted
- 日期：2026-12-08
- 关联：[docs/spec/03-security.md](../spec/03-security.md)、[docs/spec/05-agent-context.md](../spec/05-agent-context.md)、[ADR 0004](0004-four-layer-context-and-tool-gate.md)

## 背景（Context）

当前用户采纳一道推荐菜品时，Agent 需先后调用 `meal_log_propose_record` 与 `inventory_propose_consume`，产生两张独立 `PendingAction` 卡片并分两次 HTTP 事务提交。这不仅导致每次做菜都要点两次确认，而且无法保证“写入餐史”与“扣减库存”在数据库层同成同败。

## 决策（Decision）

- 在 `packages/protocol` 新增复合提案工具 `meal_propose_adopt` 与对应 `PendingActionType: "meal_adopt"`，单份载荷同时承载本餐 `MealLog` 信息与关联 `InventoryItem` 扣减清单（允许批准前经 `overridePayload` 微调扣减量或跳过单条扣减）。
- 批准 `meal_adopt` 时，`PendingActionService.decide()` 在**单次 SQLite 事务**内原子完成餐史写入、库存扣减（不足自动钳制为 `0` 并置 `consumed`）、更新 `WorkingContext` 候选状态与写入 `AuditEvent`，并保持幂等。
- `meal_adopt` 全程纳入 `beforeToolCall` 与 `PendingActionService` 的零容忍过敏原硬拦截（同时校验菜名、`usedItems` 与 `consumeItems`）。
- 保留既有独立工具 `inventory_propose_consume` 与 `meal_log_propose_record` 向后兼容，继续服务“仅扣库存不记菜”与“外卖/外食仅记餐史”场景及历史数据解析。

## 备选方案（Alternatives）

- **仅在前端把两张独立 `PendingAction` 拼成一张卡片并连续发两次确认请求：** 无法保证单事务原子性（第二个请求失败会留下半完成状态），且模型仍多消耗一轮 Tool Calling。
- **直接删除原有独立工具，全部替换为 `meal_adopt`：** 会破坏在外就餐仅记餐史与单食材核销场景，且破坏既有历史 `pending_actions` 兼容性。

## 后果（Consequences）

- **正面收益：** 核心“采纳菜品 → 记餐史 + 扣库存”路径收敛为单次 Tool Call、单张确认卡与单个原子事务，消除数据半一致风险。
- **代价与约束：** 需同步扩展 `packages/protocol`、`PendingActionService` 原子执行分支、过敏原预拦截名单及前端 `meal_adopt` 卡片渲染。
