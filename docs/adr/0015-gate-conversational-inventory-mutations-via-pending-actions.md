# ADR 0015: 对话式库存增补与盘点统一纳入 PendingAction 确认门禁

- 状态：Accepted
- 日期：2026-12-08
- 关联：[docs/spec/03-security.md](../spec/03-security.md)、[docs/spec/05-agent-context.md](../spec/05-agent-context.md)、[ADR 0004](0004-four-layer-context-and-tool-gate.md)

## 背景（Context）

当前 Agent 工具仅支持扣减库存（`inventory_propose_consume`），无法承接“菜市场无小票买菜入库”与“口述盘点余量/报损”两类高频场景。在向对话层开放库存新增与盘点能力时，必须明确写操作边界：模型是否允许直接修改库存，还是必须走显式人工确认。

## 决策（Decision）

- 新增两个 `mutate_proposal` 级工具：`inventory_propose_add`（按购买批次新增 `InventoryItem`）与 `inventory_propose_adjust`（校正已有批次余量或状态为 `low` / `consumed` / `discarded`）。
- 同步扩展 `PendingActionType` 为包含 `inventory_add` 与 `inventory_adjust`；模型**严禁直接写入库存表**，必须生成待确认动作并在用户显式 `approve`（支持 `overridePayload` 微调）后，于单次 SQLite 事务内幂等落库并记录 `AuditEvent`。
- `inventory_propose_adjust` 仅允许操作已通过 `inventory_search` 核实的 `itemId`，批准时若目标批次不存在则安全跳过并反馈，绝不静默新建或写负库存。

## 备选方案（Alternatives）

- **允许对话模型直接静音写入或修改库存：** 虽减少一次点击，但违反 [ADR 0004](0004-four-layer-context-and-tool-gate.md) 写前确认红线，模型听错数量或误删食材会直接破坏库存真相源。
- **另建一套独立的“口述入库草稿”状态机：** 与现有 `PendingAction` 的 24h TTL、幂等确认、拒绝与审计能力高度重复，增加协议与维护复杂度。

## 后果（Consequences）

- **正面收益：** 无小票入库与口述盘点天然继承确认门禁、幂等事务与审计闭环，且无需改动 SQLite 表结构（`pending_actions.action_type` 直接兼容）。
- **代价与约束：** 需同步扩展 `packages/protocol`（工具与动作枚举）、`packages/adapters/pi` Schema 映射、`PendingActionService` 与前端确认卡片渲染。
