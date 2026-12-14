# ADR 0019: 采购清单与小票入库自动核销联动

- 状态：Accepted
- 日期：2026-12-11
- 影响规范：01, 02, 03, 05, 07
- 关联：[docs/spec/00-baseline.md](../spec/00-baseline.md)、[docs/spec/01-product.md](../spec/01-product.md)、[docs/spec/02-architecture.md](../spec/02-architecture.md)、[docs/spec/03-security.md](../spec/03-security.md)、[docs/spec/05-agent-context.md](../spec/05-agent-context.md)、[ADR 0003](0003-vlm-draft-confirm-ingestion.md)、[ADR 0004](0004-four-layer-context-and-tool-gate.md)、[ADR 0015](0015-gate-conversational-inventory-mutations-via-pending-actions.md)

## 背景（Context）

截至基线 `0.3.1`（M0–M9），AgentMeal 已打通「拍小票入库 → 查库存推荐 → 确认扣减记餐史」闭环，但在实际做饭前后的「采购规划与回流」上仍存在两处断层：

1. **缺料与常备低库存无处承接：** 用户在对话中敲定想做的菜但缺少 1–2 样配料，或在库存页发现鸡蛋、牛奶已标记 `low` / `consumed` 时，只能手动切到手机备忘录记下要买什么，脱离了饮食上下文。
2. **买完拍小票与待买清单割裂：** 即使用户在别处记了待买清单，逛完超市拍小票入库后仍需手工逐项划掉已买食材，维护成本高导致清单很快荒废。

同时，采购清单属于用户持久化状态，若允许 Agent 在对话中提出加购建议，必须严格沿用现有的 `PendingAction` 写操作确认门禁与核心层过敏原确定性拦截红线，不得静默写入或绕过安全边界。

## 决策（Decision）

- **在租户 SQLite 库新增采购清单持久化模型（`ShoppingListItem`）：**
  - 通过租户迁移 `0005_shopping_list_and_reminders` 新增 `shopping_list_items` 表，每条记录包含 `id`、`name`、`normalized_name`、`category`、`quantity`（可空）、`unit`（可空）、`status`（`pending` / `purchased` / `cancelled`）、`source`（`manual` / `agent_proposal` / `low_stock`）、`notes`、`linked_draft_id`、`created_at`、`updated_at`、`purchased_at`。
  - 遵循多用户物理隔离原则（见 [ADR 0006](0006-single-process-tenant-per-directory-multi-user.md)），清单完全隔离在各用户专属 `agentmeal.db` 内，互不可见。
- **对话加购统一纳入 `PendingAction` 门禁与过敏原硬拦截：**
  - 在 `packages/protocol` 与 `packages/core/agent` 新增只读 Tool `shopping_list_get`（查询当前 `pending` 待买清单，供推荐与避免重复加购）和提案类 Tool `shopping_list_propose_add`（生成 `actionType = "shopping_list_add"` 的 `PendingAction`）。
  - `shopping_list_propose_add` **严禁直接写库**；用户批准前可在前端卡片勾选、微调数量或删除单项；若提案包含命中 `UserProfile.allergens` 的食材，由 `beforeToolCall` 确定性拦截并写入 `allergen.blocked` 审计事件。
  - 若拟加入清单的 `normalizedName` 在当前 `pending` 列表中已存在，批准执行时默认按幂等/去重策略合并备注或更新目标数量，避免清单出现大量重复项。
- **小票草稿确认入库时单事务自动核销待买项：**
  - 在 `IntakeService.confirmDraft()`（`POST /api/v1/intake-drafts/:id/confirm`）写入 `InventoryItem` 的**同一次 SQLite 事务**内，使用标准化名称匹配器（去空白、去常见修饰词如「新鲜/有机/散装/国产」、规范常见同义词如「西红柿↔番茄」「土豆↔马铃薯」）查找状态为 `pending` 的 `ShoppingListItem`。
  - 命中的待买项自动更新为 `status = "purchased"`、写入 `purchasedAt` 与 `linkedDraftId = draft.id`，并在确认响应中返回 `reconciledShoppingItems` 列表；重复确认同一草稿保持严格幂等，且用户可在清单页一键将误核销项恢复为 `pending`。
  - 仅核销本次草稿中用户**实际勾选入库**（`selected === true`）的食材，未勾选或非食品项绝不触发核销。
- **低摩擦的 REST API 与前端内嵌交互：**
  - 提供 `GET / POST / PATCH / DELETE /api/v1/shopping-list` 与 `POST /api/v1/shopping-list/clear-purchased`；前端在「食材库存」视图顶部通过轻量子切换（`冰箱库存 / 待买清单`）承接，不膨胀主导航栏，并在 `low` / `consumed` 库存卡片提供一键「加入待买清单」入口。

## 备选方案（Alternatives）

- **在 `InventoryItem` 上新增 `wanted` 状态混存待买清单：** 会把「已持有的购买批次」与「尚未购买的意向项」混在同一张表，污染库存检索、临期计算与批次追踪语义，容易引发 Agent 误把待买食材当成冰箱现货推荐。
- **在对话中允许 Agent 直接调用 `SessionWrite` 写入待买清单（不经过 `PendingAction`）：** 虽少一次点击，但违背 `AGENTS.md` 与 `ADR 0004` 的「持久化写操作必经用户确认」红线，且容易在模型误解语境时静默塞入不需要甚至含过敏原的采购项。
- **由 LLM 在确认小票时再做一次语义匹配核销清单：** 会引入额外模型费用、延迟与不确定性，且在离线/无配额场景下失效；核心层确定性名称归一化匹配零延迟、可单测、可回退，且支持用户手动一键恢复。

## 后果（Consequences）

- **正面收益：**
  - 完整打通「发现缺料 / 低库存 → 待买清单 → 买菜拍小票确认入库 → 自动划掉待买项」饮食全周期闭环。
  - 全程复用 `PendingAction` 门禁、过敏原硬拦截与 SQLite 单事务原子性，不引入新架构层或外部依赖。
- **代价与约束：**
  - 确定性同义词/修饰词归一化覆盖常见中文生鲜表述，对极个别生僻别名可能漏匹配（用户仍可在待买清单手动勾选）；匹配规则作为纯函数沉淀在 `packages/core`，后续可持续补充单测覆盖。
  - 需同步更新 `packages/protocol`、`packages/core`、`packages/adapters`、`packages/fakes`、`apps/server`、`apps/web` 与 E2E 测试套件。
