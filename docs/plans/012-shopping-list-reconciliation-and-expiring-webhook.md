# Plan 012: 采购清单自动核销联动与临期 Webhook 轻推送（M10 / v0.4.0）

> **执行者须知：** 严格按步骤顺序执行本计划。每完成一步都必须运行对应的 **Verify** 命令并比对预期结果。一旦触发任何 **STOP 条件**，立即停下并向维护者汇报，不要擅自发挥。全部完成后，在 `plans/README.md` 更新本计划状态。

> **漂移检查（Drift check，执行前必跑）：** `git diff --stat 785c7b9..HEAD -- packages/protocol packages/core packages/adapters apps/server apps/web docs/spec`
> 如果相关文件已发生变化，导致下方「当前状态」不再准确，立即 **STOP**。

## 基本信息

- 里程碑：M10
- 规模：L
- 风险：MEDIUM（涉及出站 HTTP SSRF 安全边界、`secrets.json` 密钥扩展、SQLite 迁移 `0005` 与 `PendingAction` 新动作类型）
- 依赖：ADR 0019（须先经维护者 `Accepted`）、ADR 0020（须先经维护者 `Accepted`）、基线递增至 `0.4.0`
- 规划基准：`785c7b9`, 2026-12-11

## 为什么做这件事

完成本计划后，AgentMeal 将从「拍小票 → 管库存 → 聊推荐 → 确认扣减」升级为完整的饮食全周期闭环：

1. **采购清单与小票核销联动（ADR 0019）：** 用户既可在库存页把缺货/低库存食材一键加入「待买清单」，也可在对话中由 Agent 通过 `shopping_list_propose_add`（走 `PendingAction` 门禁 + 过敏原硬拦截）提议加购；逛完超市拍小票确认入库时，系统在同一次 SQLite 事务内自动匹配并划掉已购待买项，支持一键恢复。
2. **临期食材可选 Webhook 轻推送（ADR 0020）：** 用户可在设置页按需启用每日临期提醒（兼容通用 JSON / 飞书 / 企微 / Bark / ntfy），Webhook URL 与鉴权 Secret 隔离存入租户 `secrets.json` 并受出站 SSRF 硬防护保护；仅在设定时刻存在临期食材时每日静默推送一次，不消耗外部模型配额。

实现覆盖 [01-product.md](../spec/01-product.md)、[02-architecture.md](../spec/02-architecture.md)、[03-security.md](../spec/03-security.md)、[04-delivery.md](../spec/04-delivery.md)、[05-agent-context.md](../spec/05-agent-context.md) 与 [glossary.md](../spec/glossary.md)。

## 当前状态

- 基线版本 `0.3.1`（M0–M9 全部 `DONE`），最新 SQLite 租户迁移为 `0004_intake_draft_images`。
- `packages/protocol` 已定义 `InventoryItem`、`IntakeDraft`、`PendingAction`（含 `inventory_add` / `inventory_adjust` / `inventory_consume` / `meal_log_record` / `meal_adopt` / `profile_update`）与 11 个 `snake_case` Agent Tool。
- `packages/adapters/src/secrets/file-secret-store.ts` 已实现 `FileSecretStore`（POSIX `0600`、原子 `rename`、可选 `AES-256-GCM` 静态加密），目前仅存储模型 Provider 凭据。
- `apps/server/src/app.ts` 与 `apps/server/src/tenant-pool.ts` 已运行 5 分钟后台维护巡检（清理空闲租户、过期会话与超期小票原图）。
- 尚未存在 `shopping_list_items` / `reminder_settings` 表、出站 `WebhookUrlGuard` 与相关前端界面；另 [README.md](../../README.md) 顶部版本徽章仍为 `v0.3.0`，可在收口时同步更新为 `v0.4.0`。

## 范围边界

**范围内（In scope）：**

- `packages/protocol`：新增 `ShoppingListItem`、`ReminderSettings`、`ReminderChannel`、`shopping_list_add` `PendingAction`、2 个新 Tool（`shopping_list_get` / `shopping_list_propose_add`）及对应 REST API 契约与错误码（如 `SSRF_BLOCKED` / `WEBHOOK_DELIVERY_FAILED`）。
- `packages/core`：
  - `ShoppingListService` + 名称标准化与小票核销匹配器（纯函数，单测全覆盖）；
  - `IntakeService.confirmDraft()` 同事务自动核销待买清单并返回 `reconciledShoppingItems`；
  - `AgentService` / `tool-handlers` / `PendingActionService` 接入 `shopping_list_get`、`shopping_list_propose_add` 与过敏原硬拦截；
  - `WebhookUrlGuard`（IPv4/IPv6 私网与回环/元数据段拦截纯逻辑）+ `ReminderService`（时区切日判断、每日一次幂等、多渠道载荷渲染、脱敏审计、测试发送）。
- `packages/adapters`：
  - 租户 SQLite 迁移 `0005_shopping_list_and_reminders` + `SqliteShoppingListRepository` + `SqliteReminderSettingsRepository`；
  - 扩展 `FileSecretStore`（向后兼容旧 `secrets.json`）隔离存储租户 `webhookUrl` / `webhookAuthSecret`；
  - `HttpWebhookSender`（`dns.lookup({ all: true })` + `WebhookUrlGuard` + `redirect: "error"` + `8s` 超时）。
- `packages/fakes`：补齐内存 `InMemoryShoppingListRepository`、`InMemoryReminderSettingsRepository` 与确定性 `FakeWebhookSender`。
- `apps/server`：
  - 新增 `/api/v1/shopping-list*` 与 `/api/v1/settings/reminders*` 路由（含测试发送滑窗限流与脱敏）；
  - 将 `ReminderService.runScheduledSweep()` 接入现有 5 分钟后台维护巡检。
- `apps/web`：
  - 「食材库存」视图新增 `冰箱库存 / 待买清单` 子切换、手动加购/勾选/恢复/清理已购，以及库存卡片一键「加入待买清单」；
  - 草稿确认成功 Toast 展示「已同步划掉 N 项待买清单」；
  - `PendingActionCard` 支持 `shopping_list_add` 提案勾选与微调确认；
  - 「饮食画像与设置」视图新增「临期提醒（Webhook）」配置面板（通道选择、时间/提前天数、URL 掩码状态、测试推送与最近状态展示）。
- 规范、术语表、E2E 场景表与测试同步更新。

**范围外（Out of scope）：**

- 不接入商业推送 SDK、SMTP 邮件、Redis/外部消息队列或浏览器 Web Push Service Worker。
- 不在后台定时提醒中调用任何 LLM/VLM 生成菜谱（严格零模型成本）。
- 不做共享家庭多账号共用一份待买清单（留待后续家庭空间 ADR）。

## 常用命令

```bash
# 静态与文档治理检查
pnpm check:docs
pnpm check:deps
pnpm typecheck

# 单元与后端 E2E 测试
pnpm test

# 前端构建与浏览器 Playwright E2E
pnpm build:web
pnpm test:e2e:web

# 全量验收
pnpm verify:all
```

## 实施步骤

### Step 1: 冻结 ADR 0019 / 0020 并同步规范与术语表

待维护者确认批准 ADR 0019 与 ADR 0020 后：
1. 将 [ADR 0019](../adr/0019-shopping-list-and-receipt-reconciliation.md) 与 [ADR 0020](../adr/0020-expiring-webhook-reminder-and-ssrf-guard.md) 状态改为 `Accepted`，同步 [docs/adr/README.md](../adr/README.md)。
2. 将 [00-baseline.md](../spec/00-baseline.md) 基线版本递增至 `0.4.0` 并在「版本历史」登记 M10 与 ADR `0019–0020`。
3. 同步更新 [01-product.md](../spec/01-product.md)、[02-architecture.md](../spec/02-architecture.md)、[03-security.md](../spec/03-security.md)、[05-agent-context.md](../spec/05-agent-context.md)（含顶部「适用 ADR」与新表/端点/Tool/安全边界）及 [glossary.md](../spec/glossary.md)（补入 `ShoppingListItem`、`ReminderSettings`、`WebhookUrlGuard` 术语）。

**Verify:** `pnpm check:docs` → 输出 `Docs and governance check passed.`（退出码 0）。

### Step 2: 扩展 `packages/protocol` 共享契约

在 `packages/protocol/src/` 中新增并导出：
- `entities.ts`：`ShoppingListItemSchema`、`ShoppingListStatusSchema`、`ShoppingListSourceSchema`、`ReminderChannelSchema`、`ReminderSettingsSchema`、`PendingActionTypeSchema` 增加 `"shopping_list_add"`。
- `tools.ts`：`ShoppingListGetInput/OutputSchema`、`ShoppingListProposeAddInputSchema` 并加入 `AGENT_TOOL_NAMES`（总计 13 个 `snake_case` Tool）。
- `api.ts`：采购清单 CRUD 请求/响应、`ConfirmIntakeDraftResponseSchema` 增加可选 `reconciledShoppingItems`、临期提醒配置 `GET/PUT`（仅返回掩码与布尔标志，绝不暴露明文 URL/Secret）与测试推送响应 Schema。
- `errors.ts`：补充 `SSRF_BLOCKED`、`WEBHOOK_DELIVERY_FAILED` 错误码。
- 更新 `packages/protocol/test/protocol.test.ts` 覆盖新 Schema 校验与拒绝用例。

**Verify:** `pnpm typecheck` 与 `pnpm test packages/protocol` → 全部通过。

### Step 3: 实现 `packages/core` 核心领域逻辑与 SSRF 护栏

- `packages/core/src/ports/index.ts`：新增 `ShoppingListRepository`、`ReminderSettingsRepository`、`WebhookSender` 端口；扩展 `SecretStore` 增加可选 `getWebhookSecrets()` / `saveWebhookSecrets()`（向后兼容现有实现）。
- `packages/core/src/shopping-list/`：实现 `normalizeIngredientName()`（去空格、常见修饰词、中文生鲜同义词映射）、`matchShoppingItemsForReceipt()` 与 `ShoppingListService`（CRUD、低库存加购、去重合并、清空已购）。
- `packages/core/src/intake/intake-service.ts`：在 `confirmDraft()` 同一事务内调用待买清单匹配核销，记录审计事件并返回 `reconciledShoppingItems`（重复确认幂等）。
- `packages/core/src/agent/tool-handlers.ts` & `packages/core/src/pending-action/pending-action-service.ts`：接入 `shopping_list_get` 与 `shopping_list_propose_add`（受 `beforeToolCall` 过敏原硬拦截保护），确认 `shopping_list_add` 时事务写入待买项并幂等；同步更新 L1 System Prompt 引导说明。
- `packages/core/src/security/webhook-guard.ts`：实现纯逻辑 URL 协议检查、凭证/本地域名拦截与 IPv4/IPv6（含 IPv4-mapped）私有/回环/链路本地/元数据段拦截；补充 `redact.ts` 对 Webhook URL 查询串/Token 脱敏。
- `packages/core/src/reminder/reminder-service.ts`：实现配置读写（保存前先校验 URL 安全性、明文写入 `SecretStore`）、多渠道载荷格式化（`generic_json` / `feishu` / `wecom` / `bark` / `ntfy`）、时区整点与每日一次幂等巡检、无临期跳过与手动测试发送。
- 补齐 `packages/core/test/shopping-list.test.ts`、`packages/core/test/webhook-guard.test.ts`、`packages/core/test/reminder.test.ts` 单元测试。

**Verify:** `pnpm check:deps` 与 `pnpm test packages/core` → 零依赖违规，单测全绿。

### Step 4: 实现 `packages/adapters` 持久化、加密密钥与出站发送器 + `packages/fakes`

- `packages/adapters/src/sqlite/migrations.ts`：新增迁移 `0005_shopping_list_and_reminders`（`shopping_list_items` 与 `reminder_settings` 表及索引）。
- `packages/adapters/src/sqlite/`：实现 `SqliteShoppingListRepository` 与 `SqliteReminderSettingsRepository`，纳入 `packages/adapters/test/repository-contract.test.ts` 契约测试。
- `packages/adapters/src/secrets/file-secret-store.ts`：向后兼容扩展 `secrets.json` 结构，持久化 `webhookUrl` / `webhookAuthSecret`（复用原子写与 `AES-256-GCM` 静态加密），补充 `file-secret-store.test.ts` 加密往返单测。
- `packages/adapters/src/webhook/http-webhook-sender.ts`：实现 `HttpWebhookSender`（`dns.lookup(..., { all: true })` → `assertSafeWebhookIps()` → `fetch(..., { redirect: "error", signal: timeout })`），确保 DNS 解析指向私网或 3xx 跳转一律 Fail-safe 阻断。
- `packages/fakes/src/`：实现内存仓储与可观测 `FakeWebhookSender`（支持模拟成功、超时、SSRF 拦截与捕获出站载荷）。

**Verify:** `pnpm check:deps`、`pnpm typecheck` 与 `pnpm test packages/adapters packages/fakes` → 全部通过。

### Step 5: 接入 `apps/server` 路由与定时巡检

- `apps/server/src/tenant-pool.ts`：为每个 `TenantRuntime` 组装 `shoppingListService`、`reminderService` 与租户专属 `webhookSecretStore`（共享 Key 绝不混用用户 Webhook 密钥），并将 `shoppingListRepo` 注入 `IntakeService` / `PendingActionService` / `AgentService`。
- `apps/server/src/app.ts`：
  - 注册 `/api/v1/shopping-list`（`GET` / `POST`）、`/api/v1/shopping-list/:id`（`PATCH` / `DELETE`）、`/api/v1/shopping-list/clear-purchased`（`POST`）；
  - 注册 `/api/v1/settings/reminders`（`GET` / `PUT`）与 `/api/v1/settings/reminders/test`（`POST`，附加独立滑窗防刷限流）；
  - 在 5 分钟维护巡检（及测试可触发的 `runMaintenanceSweep()` 入口）遍历活跃/已启用提醒的租户并执行 `reminderService.checkAndSendScheduledReminder()`（租户异常隔离，不阻塞巡检）。

**Verify:** `pnpm test tests/e2e/shopping-list.test.ts tests/e2e/expiring-webhook.test.ts` → 后端 E2E 全部通过。

### Step 6: 实现 `apps/web` 前端闭环交互与浏览器 E2E

- `apps/web/src/lib/api.ts`：补充采购清单与临期提醒 API 客户端方法。
- `apps/web/src/views/InventoryView.tsx`：新增「冰箱库存 / 待买清单」轻量子切换，支持手工新增、勾选已买/撤销恢复、删除、清理已购；在库存卡片（尤其 `low` / `consumed`）增加「加入待买清单」按钮；小票草稿确认后若返回 `reconciledShoppingItems`，展示「已入库并同步划掉 N 项待买清单」提示。
- `apps/web/src/components/PendingActionCard.tsx`：支持渲染、勾选、微调与确认 `shopping_list_add` 待确认动作卡片。
- `apps/web/src/views/ProfileSettingsView.tsx`：新增「临期提醒（Webhook）」配置区块（启用开关、通道选择、提前天数、每日提醒整点、时区、Webhook URL / 可选鉴权 Secret 写入且仅显掩码、测试推送按钮与最近一次送达状态）。
- 新增 Playwright 浏览器 E2E：`tests/e2e/web-shopping-and-reminders.spec.ts`。

**Verify:** `pnpm build:web` 与 `pnpm test:e2e:web` → 构建成功且全部 Playwright 场景通过。

### Step 7: 更新交付规范、README 与全量验收

- 更新 [04-delivery.md](../spec/04-delivery.md) E2E 场景表，登记新增的 4 个 M10 E2E 场景 ID 及测试路径。
- 更新 [README.md](../../README.md) 版本徽章与核心能力说明至 `v0.4.0`（M0–M10）。
- 更新 [docs/plans/README.md](README.md) 中 `M10` 与 `Plan 012` 状态为 `DONE`。
- 运行全量验收 `pnpm verify:all`。

**Verify:** `pnpm verify:all` → `check:docs`、`check:deps`、`typecheck`、`vitest`、`build:web` 与 `playwright` 全部退出码 0。

## 测试计划

拟新增 4 个 E2E 场景（同步登记至 `docs/spec/04-delivery.md`）及核心单测：

| 场景 ID | 验证内容 | 测试文件 |
| --- | --- | --- |
| `E2E-SHOPPING-LIST-RECONCILE` | 手动及对话 `shopping_list_propose_add` 确认加入待买清单（含过敏原食材提案被确定性拦截）→ 上传小票确认入库（同义词「番茄」核销清单「西红柿」）→ 待买项原子标为 `purchased` 并关联 `linkedDraftId`，重复确认幂等，支持恢复 `pending` | `tests/e2e/shopping-list.test.ts` |
| `E2E-EXPIRING-WEBHOOK-REMINDER` | 配置临期 Webhook 并触发测试发送与定时巡检 → 存在临期食材时送达脱敏摘要并写审计，同日二次巡检幂等不重复发送，无临期时不发送；`GET` 响应、SQLite 与日志均不泄露明文 Webhook URL/Secret | `tests/e2e/expiring-webhook.test.ts` |
| `E2E-WEBHOOK-SSRF-BLOCK` | 尝试保存或发送指向 `http://`、`127.0.0.1`、`10.x`、`192.168.x`、`169.254.169.254`、`[::1]`、DNS 解析为私网 IP 或 3xx 重定向的 Webhook URL → 全部 Fail-safe 阻断返回 `SSRF_BLOCKED` 且不发出实际内网请求 | `tests/e2e/expiring-webhook.test.ts` |
| `E2E-WEB-SHOPPING-AND-REMINDERS` | 浏览器端从对话确认加购卡片 + 库存页一键加购 → 上传小票确认后自动划掉待买项并提示 → 设置页保存临期 Webhook（掩码展示）并触发测试推送 | `tests/e2e/web-shopping-and-reminders.spec.ts` |

单元测试：`packages/core/test/shopping-list.test.ts`、`packages/core/test/webhook-guard.test.ts`、`packages/core/test/reminder.test.ts`、`packages/adapters/test/file-secret-store.test.ts`、`packages/adapters/test/repository-contract.test.ts`。

## 完成标准（Done criteria）

- [ ] 仓库静态检查与本计划涉及的全部单元、后端 E2E 与 Playwright 测试均实际运行并通过（`pnpm verify:all`）
- [ ] `ADR 0019`、`ADR 0020`、`docs/spec/00–05`、`docs/spec/glossary.md` 与 `packages/protocol` 同步更新且 `pnpm check:docs` 通过
- [ ] `docs/spec/04-delivery.md` 已登记新增的 4 个 E2E 场景并全部落地
- [ ] `docs/plans/README.md` 已将 `M10` 与 `Plan 012` 标记为 `DONE`

## STOP 条件

- ADR 0019 或 ADR 0020 尚未获维护者明确批准，不得提前修改已冻结的 `0.3.1` 基线或进入代码实现。
- 发现 `docs/spec/` 中记录的某项事实与实际情况不符（先记录到 `docs/spec/open-questions.md` 并停下汇报）。
- 出站 SSRF 防护在 Node 22 `fetch` 环境下无法可靠阻止重定向或 DNS 私网解析时，立即停止并回报，严禁降级跳过防护。
- 同一项检查在尝试修复两次后依然失败。

## 维护备注（Maintenance notes）

- 执行前须先确认维护者是否接受 ADR 0019 与 ADR 0020 的全部默认边界（尤其是 Webhook 默认仅允许 HTTPS 且禁止局域网私网 IP 的安全取舍）。
