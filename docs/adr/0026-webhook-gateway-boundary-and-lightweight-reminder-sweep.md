# ADR 0026: 单库架构下临期 Webhook 凭据网关边界与轻量巡检重构

- 状态：Accepted
- 日期：2026-12-13
- 影响规范：02, 03, 06, 08
- 关联：[docs/spec/00-baseline.md](../spec/00-baseline.md)、[docs/spec/02-architecture.md](../spec/02-architecture.md)、[docs/spec/03-security.md](../spec/03-security.md)、[ADR 0020](0020-expiring-webhook-reminder-and-ssrf-guard.md)、[ADR 0021](0021-unify-single-sqlite-database-and-flat-storage.md)、[ADR 0022](0022-encrypted-secret-tables-with-key-rotation.md)、[ADR 0023](0023-sqlite-schema-integrity-query-pushdown-and-async-hasher.md)

## 背景（Context）

完成单一 SQLite 数据库重构（[ADR 0021](0021-unify-single-sqlite-database-and-flat-storage.md)）、密文表入库（[ADR 0022](0022-encrypted-secret-tables-with-key-rotation.md)）与约束索引加固（[ADR 0023](0023-sqlite-schema-integrity-query-pushdown-and-async-hasher.md)）后，临期食材 Webhook 提醒链路仍残留四处跨代架构遗留问题：

1. **核心层安全边界未彻底闭合：** [03-security.md](../spec/03-security.md) 要求 `packages/core` 不接触原始密钥，但 `ReminderService` 仍直接持有 `WebhookSecretStore` 并读取明文 `webhookUrl` 与 `authSecret` 再转交 `WebhookSender`；且用户清空凭据时仍将空 JSON 加密落盘至 `user_secrets`。
2. **巡检索引与筛选错配：** `reminder_settings` 索引为 `(enabled, remind_hour, next_retry_at)`，但 `listDueReminderUserIds()` 未按 `remind_hour` 过滤且未排除当日已发送或已达 3 次退避上限的用户，导致每次 5 分钟巡检重复捞出已完成的租户。
3. **重型租户实例化与串行阻塞：** 后台巡检与提醒配置路由均调用完整的 `TenantScopeManager.withTenant()`，为单个用户的提醒检查重建全套 11 个仓储及 Agent/VLM 服务；且多租户巡检按用户串行 `await`，单个 8 秒超时目标会阻塞后续租户。
4. **旧分库与文件密钥残余：** `ReminderSettings` 协议实体与仓储仍硬编码已废弃的伪主键 `id = "default"`；`toView()` 重复查询一次仓储；原 `secrets.json` 适配器 `FileSecretStore` 已无任何生产引用。

## 决策（Decision）

- **在 `packages/core` 与 `packages/adapters` 之间引入 `ReminderWebhookGateway` 凭据边界：**
  - `packages/core` 新增 `ReminderWebhookGateway` 端口，仅暴露脱敏摘要（`getSummary()`）、URL 预校验（`validateUrl()`）、凭据增量更新（`updateCredentials()`）与无明文入参发信（`dispatch()`）；`ReminderService` 移除对 `WebhookSecretStore` 与 `WebhookSender` 的直接依赖，不再读取或持有已存明文凭据。
  - `packages/adapters/webhook` 实现 `StoredWebhookGateway`，在适配器层组合 `WebhookSecretStore` 与 `WebhookSender` 完成解密、SSRF 双重校验与发信（不直接依赖同级 `sqlite` 适配器）。
  - `SqliteUserWebhookSecretStore.saveWebhookSecrets()` 在 `webhookUrl` 与 `authSecret` 均为空时直接删除 `user_secrets` 对应行并更新缓存，不落盘空密文信封；同步移除已无生产引用的 `FileSecretStore`。
- **对齐单库巡检索引、前置时区过滤与轻量有界并发执行：**
  - 追加迁移 `0003_reminder_sweep_index`，将 `idx_reminder_settings_due` 调整为 `(enabled, next_retry_at)` 以匹配巡检 SQL 谓词。
  - `SqliteControlRepository.listDueReminderUserIds(nowIso)` 复核各用户 IANA 时区，前置排除未达 `remind_hour`、当日 `last_sent_local_date` 已送达及当日失败已满 `MAX_DAILY_REMINDER_RETRIES`（3 次）的租户。
  - `TenantScopeManager` 复用单例 `HttpWebhookSender` 并提供轻量入口 `withReminderService()`（仅实例化提醒所需的最小仓储与服务，沿用停机排空计数）；提醒配置路由与 5 分钟后台巡检统一改用该入口，多租户巡检以有界并发（上限 `4`）执行。
- **彻底移除伪主键 `id = "default"` 与冗余查询：**
  - `packages/protocol` 中的内部实体 `ReminderSettingsSchema` 及 SQLite/内存仓储移除 `id` 字段，与 `reminder_settings(user_id PRIMARY KEY)` 一致；审计事件 `entityId` 置为 `null`；`ReminderService.toView()` 复用已有查询结果，消除二次 `repo.get()`。

## 备选方案（Alternatives）

- **抽象为多事件通用 Webhook 引擎（新增 `webhooks` 与 `webhook_deliveries` 表）：** 当前产品仅存在「临期食材每日轻提醒」单一推送场景，提前引入通用事件订阅表与重试队列会扩大协议、UI 与运维复杂度；保持单场景轻重构，待未来确有多事件需求时再另立 ADR 演进。
- **在 `HttpWebhookSender` 内直接注入 `SqliteDatabase` 查询 `user_secrets`：** 违反 `AGENTS.md` 与 `scripts/check-deps.mjs` 关于「同级适配器互不依赖」的红线；通过 `StoredWebhookGateway` 依赖抽象端口 `WebhookSecretStore` 并在 `apps/server` 组装根注入，既守住安全边界又保持模块正交。

## 后果（Consequences）

- **正面收益：**
  - `packages/core` 与 `apps/web` 均不再接触已存明文 Webhook 凭据，[03-security.md](../spec/03-security.md) 的密钥访问边界在代码层完全兑现。
  - 5 分钟维护巡检避免对当日已完成或未到点的用户反复建全量租户上下文，有界并发消除了单目标超时对全局巡检的串行拖累。
  - 清除了 `FileSecretStore` 与 `ReminderSettings.id = "default"` 等单库改造遗留债，保持 HTTP API 与前端交互 100% 兼容。
- **代价与约束：**
  - `listDueReminderUserIds()` 需在内存中对少量已启用提醒的用户执行 IANA 时区换算（SQLite 无内置 IANA 时区库），但在当前 2–100 人自托管规模下开销可忽略。
  - 并发度固定为 `4`（单进程小规模适用），后续若扩展至更大规模租户再按需配置化。
