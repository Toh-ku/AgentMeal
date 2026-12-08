# Plan 010: 落地对话式库存加菜/盘点提案与库存页一键快速核销

> **执行者须知：** 严格按步骤顺序执行本计划。每完成一步都必须运行对应的 **Verify** 命令并比对预期结果。一旦触发任何 **STOP 条件**，立即停下并向维护者汇报，不要擅自发挥。全部完成后，在 [plans/README.md](README.md) 更新本计划状态。

> **漂移检查（Drift check，执行前必跑）：**
> `git diff --stat 550ac0b..HEAD -- packages/protocol packages/core/src/agent packages/core/src/pending-action packages/core/src/context packages/adapters/src/pi apps/web/src/components/PendingActionCard.tsx apps/web/src/views/InventoryView.tsx`

## 基本信息

- 里程碑：M8（v0.3.0 饮食闭环体验升级）
- 规模：M
- 风险：LOW
- 依赖：[ADR 0015](../adr/0015-gate-conversational-inventory-mutations-via-pending-actions.md)、[Plan 009](009-p1-llm-summarizer-allergen-disambiguation-and-ops-governance.md)
- 规划基准：`550ac0b`, 2026-12-08

## 为什么做这件事

解决“无小票场景入库难”与“第 3–5 天日常消耗导致库存失真”两大留存痛点：

1. 对话中支持口述加菜（`inventory_propose_add`）与口述盘点/标低/报损（`inventory_propose_adjust`），严格遵守 [ADR 0015](../adr/0015-gate-conversational-inventory-mutations-via-pending-actions.md) 走 `PendingAction` 写前确认门禁，批准前可微调明细并在单次 SQLite 事务内幂等落库。
2. 库存页活跃食材提供零弹窗一步直达的 `-1`、`用完`、`扔了` 快捷核销与 5 秒撤销恢复 Toast，让日常维护冰箱库存几乎零摩擦。

## 当前状态

基于 `550ac0b`：
- `packages/protocol/src/entities.ts` 中 `PendingActionTypeSchema` 仅有 `inventory_consume`、`meal_log_record`、`profile_update`。
- `packages/protocol/src/tools.ts` 中 `AGENT_TOOL_NAMES` 共 8 个工具，缺少 `inventory_propose_add` 与 `inventory_propose_adjust`。
- `apps/web/src/views/InventoryView.tsx` 仅有「标为用完 / 编辑 / 删除」，缺少 `-1`、`扔了` 与 5 秒撤销恢复 Toast；`PendingActionCard.tsx` 尚未支持提交 `overridePayload` 微调。

## 范围边界

**范围内（In scope）：**
- 新增 `inventory_propose_add` / `inventory_propose_adjust` 工具、`inventory_add` / `inventory_adjust` 待确认动作类型及全链路前后端实现。
- 库存页一键 `-1` / `用完` / `扔了` 及 5 秒轻撤销。
- 同步更新 `docs/spec/04-delivery.md`、`docs/spec/05-agent-context.md` 与 `docs/plans/README.md`。

**范围外（Out of scope）：**
- 组合动作 `meal_adopt`（[ADR 0016](../adr/0016-adopt-atomic-meal-adopt-composite-action.md)）与多卡「全部确认」，留待 Plan 011 实施。

## 实施步骤

### Step 1: 协议契约、核心执行引擎、Pi Schema 映射与单元测试

1. `packages/protocol/src/entities.ts` & `tools.ts`：新增 `PendingActionType`（`inventory_add`、`inventory_adjust`）与 `InventoryProposeAddInputSchema` / `InventoryProposeAdjustInputSchema`（`AGENT_TOOL_NAMES` 8 → 10）。
2. `packages/adapters/src/pi/zod-json-schema.ts`：补齐新工具的 Zod 与 JSON Schema 映射。
3. `packages/core/src/agent/tool-handlers.ts` & `packages/core/src/pending-action/pending-action-service.ts` & `packages/core/src/context/context-assembler.ts`：注册两个 `mutate_proposal` 工具，在单事务中实现 `inventory_add`（按批次建条并由 `estimatedShelfLifeDays` 推算 `expiresAt`）与 `inventory_adjust`（校量/改状态/跳过已删批次），更新 L1 引导规则。
4. 同步补齐 `apps/web/src/lib/format.ts` 标签及 `packages/protocol` / `packages/core` / `packages/adapters` 单测。

**Verify:** `node scripts/check-deps.mjs`、`node scripts/typecheck-all.mjs`、`pnpm exec vitest run packages/protocol/test/ packages/core/test/pending-action.test.ts packages/adapters/test/pi-runtime.test.ts` → 全部退出码 0。

### Step 2: 前端交互（确认卡微调 + 库存一键核销/撤销）、E2E、规范同步与全量验收

1. `apps/web/src/components/PendingActionCard.tsx` & `apps/web/src/views/ChatView.tsx`：透传 `overridePayload`，为 `inventory_add` 与 `inventory_adjust` 卡片提供清晰列表展示与确认前数量/位置微调。
2. `apps/web/src/views/InventoryView.tsx`：为活跃卡片新增 `-1`、`用完`、`扔了` 快捷按钮及 5 秒「撤销」恢复 Toast。
3. 新增 `tests/e2e/conversational-inventory.test.ts`（`E2E-CONVERSATIONAL-INVENTORY-ADD-ADJUST`），同步更新 `docs/spec/04-delivery.md`、`docs/spec/05-agent-context.md` 与 `docs/plans/README.md`。

**Verify:** `node scripts/check-deps.mjs`、`node scripts/typecheck-all.mjs`、`pnpm exec vitest run`、`node apps/web/node_modules/vite/bin/vite.js build apps/web`、`pnpm exec playwright test` → 全部退出码 0。

## 完成标准（Done criteria）

- [x] `check-deps` 与全工程 `typecheck-all` 零报错
- [x] 全量 Vitest（含 `conversational-inventory.test.ts`）通过
- [x] Vite 构建 0 warning 且 Playwright 双浏览器 E2E 全绿
- [x] `docs/spec/04-delivery.md`、`05-agent-context.md` 与 `docs/plans/README.md` 已同步更新

## STOP 条件

- 新增工具破坏既有 8 个工具或导致 Playwright 回归失败且两轮内无法修复。
- 发现 `inventory_adjust` 可能在目标批次不存在时抛出未处理异常或写入负库存。
