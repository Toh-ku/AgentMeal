# Plan 011: 落地「就做这道菜」单事务复合动作 meal_adopt 与多卡批量确认

> **执行者须知：** 严格按步骤顺序执行本计划。每完成一步都必须运行对应的 **Verify** 命令并比对预期结果。一旦触发任何 **STOP 条件**，立即停下并向维护者汇报，不要擅自发挥。全部完成后，在 [plans/README.md](README.md) 更新本计划状态。

> **漂移检查（Drift check，执行前必跑）：**
> `git diff --stat b173441..HEAD -- packages/protocol packages/core/src/agent packages/core/src/pending-action packages/core/src/context packages/adapters/src/pi apps/web/src/components/PendingActionCard.tsx apps/web/src/views/ChatView.tsx`

## 基本信息

- 里程碑：M8（v0.3.0 饮食闭环体验升级）
- 规模：M
- 风险：LOW
- 依赖：[ADR 0016](../adr/0016-adopt-atomic-meal-adopt-composite-action.md)、[Plan 010](010-conversational-inventory-proposals-and-quick-depletion.md)
- 规划基准：`b173441`, 2026-12-08

## 为什么做这件事

解决“决定做一道菜要点两次确认（餐史 + 扣库存）且缺少单事务原子性”的交互与一致性短板：

1. 新增复合提案工具 `meal_propose_adopt` 与 `PendingActionType: "meal_adopt"`，在单次 SQLite 事务内原子写入 `MealLog`、按批次扣减关联库存、更新 `WorkingContext` 候选为 `selected` 并写入审计，同时保留原有独立工具向后兼容（[ADR 0016](../adr/0016-adopt-atomic-meal-adopt-composite-action.md)）。
2. `meal_adopt` 全程纳入 `beforeToolCall` 与 `PendingActionService` 零容忍过敏原拦截（含按 `itemId` 反查库存原名校验）。
3. 前端提供「采纳并更新库存」组合确认卡片（支持微调各食材扣减量与勾选跳过单项扣减）、多张待确认卡时的「全部确认」按钮，并升级 L1 烹饪决策与跨单位估算提示。

## 当前状态

基于 `b173441`：
- `AGENT_TOOL_NAMES` 共 10 个工具，`PendingActionTypeSchema` 共 5 种类型，尚未包含 `meal_propose_adopt` / `meal_adopt`。
- `PendingActionCard.tsx` 已支持透传 `overridePayload`，但尚未渲染 `meal_adopt` 组合卡；`ChatView.tsx` 尚未提供多张待确认卡片时的「全部确认」快捷按钮。

## 范围边界

**范围内（In scope）：**
- `meal_propose_adopt` 工具、`meal_adopt` 动作类型、单事务原子执行、过敏原拦截、L1 烹饪策略与跨单位提示。
- `PendingActionCard.tsx` 的 `meal_adopt` 组合微调卡片与 `ChatView.tsx` 的「全部确认（N）」汇总条。
- 同步更新 `docs/spec/04-delivery.md`、`docs/spec/05-agent-context.md`、`README.md` 与 `docs/plans/README.md`。

**范围外（Out of scope）：**
- 独立购物/补货清单表、餐史点赞收藏、拍冰箱实物照与家庭共享空间。

## 实施步骤

### Step 1: 协议契约、单事务 `meal_adopt` 执行、过敏原全覆盖与单元测试

1. `packages/protocol/src/entities.ts` & `tools.ts`：新增 `PendingActionType: "meal_adopt"`、`MealAdoptConsumeItemSchema`、`MealProposeAdoptInputSchema` 及 `AGENT_TOOL_NAMES`（10 → 11）。
2. `packages/adapters/src/pi/zod-json-schema.ts` & `pi-agent-runtime.ts`：补齐 Schema 映射并将 `meal_propose_adopt` 加入 `beforeToolCall` 过敏原硬拦截名单。
3. `packages/core/src/agent/tool-handlers.ts`、`pending-action-service.ts` & `context-assembler.ts`：注册 `meal_propose_adopt`；在单事务中原子完成 `MealLog` 创建、关联库存扣减（按 `itemId` 反查防过敏漏检、缺失批次安全跳过、不足自动钳制归零）与 `WorkingContext` 候选状态标记 `selected`；升级 L1 烹饪决策与跨单位估算提示。
4. 同步更新 `apps/web/src/lib/format.ts` 标签及协议/核心/适配器单测。

**Verify:** `node scripts/check-deps.mjs`、`node scripts/typecheck-all.mjs`、`pnpm exec vitest run packages/protocol/test/ packages/core/test/pending-action.test.ts packages/adapters/test/pi-runtime.test.ts` → 全部退出码 0。

### Step 2: 前端 `meal_adopt` 组合确认卡、多卡「全部确认」、E2E、规范同步与全量验收

1. `apps/web/src/components/PendingActionCard.tsx`：为 `meal_adopt` 呈现统一「采纳并更新库存」卡片（展示菜名/餐次/跨单位换算备注 `unitNote`，支持在 `pending` 态勾选是否扣减单项及微调扣减数量，通过 `overridePayload` 提交）。
2. `apps/web/src/views/ChatView.tsx`：当存在 >= 2 张 `pending` 卡片时，显示轻量「全部确认（N）」按钮按序确认并刷新库存/餐史。
3. 新增 `tests/e2e/meal-adopt.test.ts`（`E2E-MEAL-ADOPT-COMPOSITE`），同步更新 `docs/spec/04-delivery.md`、`docs/spec/05-agent-context.md`、`README.md` 与 `docs/plans/README.md`，跑通全量验收。

**Verify:** `node scripts/check-deps.mjs`、`node scripts/typecheck-all.mjs`、`pnpm exec vitest run`、`node apps/web/node_modules/vite/bin/vite.js build apps/web`、`pnpm exec playwright test` → 全部退出码 0。

## 完成标准（Done criteria）

- [ ] `check-deps` 与全工程 `typecheck-all` 零报错
- [ ] 全量 Vitest（含 `meal-adopt.test.ts`）通过
- [ ] Vite 构建 0 warning 且 Playwright 双浏览器 E2E 全绿
- [ ] `docs/spec/04-delivery.md`、`05-agent-context.md`、`README.md` 与 `docs/plans/README.md` 已同步更新

## STOP 条件

- `meal_adopt` 在任何路径绕过过敏原硬拦截（包含仅传 `itemId` 未传 `itemName` 场景）。
- 破坏既有 `inventory_propose_consume` 或 `meal_log_propose_record` 行为导致既有 E2E 回归失败。
