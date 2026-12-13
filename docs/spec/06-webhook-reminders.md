# 06. 临期食材 Webhook 推送规范

适用 ADR：[0001](../adr/0001-record-architecture-decisions.md)、[0020](../adr/0020-expiring-webhook-reminder-and-ssrf-guard.md)、[0021](../adr/0021-unify-single-sqlite-database-and-flat-storage.md)、[0022](../adr/0022-encrypted-secret-tables-with-key-rotation.md)、[0023](../adr/0023-sqlite-schema-integrity-query-pushdown-and-async-hasher.md)、[0026](../adr/0026-webhook-gateway-boundary-and-lightweight-reminder-sweep.md)。

AgentMeal 将 Webhook 严格定位为**可选的出站轻推送通道**，用于在用户不主动打开网页时，每日一次推送冰箱临期食材极简摘要。本规范定义其架构边界、数据与接口契约、通道格式、调度状态机及安全护栏。

## 1. 设计原则与范围边界

- **零外部队列与零后台模型消耗：** 复用 `apps/server` 单进程 5 分钟维护巡检循环，直接查询 SQLite 库存拼装纯文本或结构化摘要；后台巡检**严禁调用任何 LLM / VLM API**，不消耗共享模型配额。
- **无临期不打扰与每日一次幂等：** 仅在用户目标时区达到设定整点、当日尚未成功发送且存在至少 1 项临期或已过期食材时触发推送；同日重复巡检严格幂等。
- **凭据最小暴露（Fail-closed）：** Webhook URL（本身常携带机器人 Token）与可选 Bearer 密钥视同高敏密钥，必须经 `AGENTMEAL_SECRETS_MASTER_KEY` 加密落入独立密文表 `user_secrets`，`packages/core` 与 `apps/web` 不接触已存明文；缺失主密钥时安全拒绝写入。
- **强制出站 SSRF 防护：** 在保存配置前与实际发信前执行双重 URL 语法及全量 DNS 解析校验，阻断私网/回环/云元数据段及 3xx 重定向。
- **当前范围非目标：** 暂不提供入站 Webhook 接收器、多事件订阅编排或单用户多推送目标管理。

## 2. 分层架构与数据流

```mermaid
flowchart LR
  WEB["apps/web\nProfileSettingsView\n只写表单 + 掩码回显"]
  API["apps/server\n/api/v1/settings/reminders*\n+ 5 分钟维护巡检（4 路有界并发）"]
  SCOPE["TenantScopeManager\nwithReminderService()\n单例 HttpWebhookSender"]
  CORE["packages/core\nReminderService\n仅持有脱敏摘要，不碰明文密钥"]
  GW["packages/adapters/webhook\nStoredWebhookGateway\n组合 SecretStore + Sender"]
  SEC[("SQLite user_secrets\nAES-256-GCM + 租户 AAD\n60s 内存缓存")]
  CFG[("SQLite reminder_settings\n& inventory_items / audit_events")]
  HTTP["HttpWebhookSender\nDNS 全量 SSRF 校验 + 禁用 3xx\n8s 硬超时"]
  EXT["外部 HTTPS 推送目标\n飞书 / 企微 / Bark / ntfy / 通用 JSON"]

  WEB <-->|"HTTP JSON（无明文回传）"| API
  API --> SCOPE
  SCOPE --> CORE
  CORE <-->|"ReminderSettingsRepository\nInventoryService / Audit"| CFG
  CORE <-->|"ReminderWebhookGateway"| GW
  GW <-->|"WebhookSecretStore"| SEC
  GW -->|"WebhookSender"| HTTP
  HTTP -->|"HTTPS POST"| EXT
```

- **同级适配器解耦：** `packages/adapters/webhook`（`StoredWebhookGateway`、`HttpWebhookSender`）仅依赖 `@agent-meal/core` 抽象端口（`WebhookSecretStore`、`WebhookSender`、`ReminderWebhookGateway`），不直接导入 `packages/adapters/sqlite`，具体实例在 `apps/server` 组装根注入。

## 3. 数据模型与协议契约

### 3.1 SQLite 表结构（单一 `agentmeal.db`）

| 表名 | 主键与隔离 | 关键列与约束 | 说明 |
| --- | --- | --- | --- |
| `reminder_settings` | `user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE` | `enabled` (`0\|1`)、`channel` (`generic_json\|feishu\|wecom\|bark\|ntfy`)、`within_days` (`1–14`)、`remind_hour` (`0–23`)、`timezone`（合法 IANA）、`last_sent_local_date`（10 位 `YYYY-MM-DD`）、`last_attempt_at`、`last_status` (`never\|sent\|failed\|skipped_empty`)、`last_error`、`next_retry_at`、`daily_fail_count` (`>= 0`)、`updated_at` | 仅存非敏感元数据与投递状态；索引 `idx_reminder_settings_due(enabled, next_retry_at)`（迁移 `0003_reminder_sweep_index`） |
| `user_secrets` | `user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE` | `key_id`、`format` (`v1:aes-256-gcm`)、`iv`、`tag`、`ciphertext`、`updated_at` | 存放 `{ webhookUrl, authSecret, updatedAt }` 密文信封；AAD 绑定 `user_secrets:<userId>`；两字段均清空时直接 `DELETE` 该行 |

### 3.2 协议模型（`packages/protocol`）

- **`ReminderSettings`**（内部仓储实体）：不包含已废弃的伪主键 `id`，直接对应单用户一行配置。
- **`ReminderSettingsView`**（API 响应视图）：返回 `enabled`、`channel`、`withinDays`、`remindHour`、`timezone`、`webhookUrlConfigured`、`webhookUrlMasked`（如 `https://open.feishu.cn/…`）、`authSecretConfigured`、`lastSentLocalDate`、`lastAttemptAt`、`lastStatus`、`lastError`、`updatedAt`。
- **`UpdateReminderSettingsInput`**：全部字段可选；支持 `webhookUrl` / `clearWebhookUrl` 与 `authSecret` / `clearAuthSecret` 增量更新；留空不覆盖已有凭据。

## 4. HTTP 接口与限流规则

所有端点均须携带有效会话 Cookie，写操作须通过同源校验，路由经 `tenantScope.withReminderService()` 执行。

| 端点 | 用途 | 关键行为与约束 |
| --- | --- | --- |
| `GET /api/v1/settings/reminders` | 查询当前用户临期提醒配置与最近送达状态 | 未配置过时返回默认值（`enabled: false`、`channel: "generic_json"`、`withinDays: 3`、`remindHour: 18`、`timezone: "Asia/Shanghai"`、`updatedAt: null`）；绝不回传明文 URL 或密钥 |
| `PUT /api/v1/settings/reminders` | 更新提醒配置与凭据 | 先校验 IANA 时区与新 URL（含 DNS SSRF）；若 `enabled=true` 且无有效 URL 返回 `400 VALIDATION_ERROR`；在单次 SQLite 事务内同步保存 `reminder_settings`、更新/删除 `user_secrets` 并写 `reminder.settings_updated` 审计；成功更新时自动清空历史失败退避（`nextRetryAt=null, dailyFailCount=0`） |
| `POST /api/v1/settings/reminders/test` | 立即发送测试推送验证通道连通性 | 滑窗限流（默认单用户 `5 次 / 60s`，超限 `429`）；未配置 URL 返回 `400`；发信前再次校验 SSRF；记录 `reminder.test_sent` 或 `reminder.test_failed` 审计；上游返回非 2xx 或超时时返回 `502 WEBHOOK_DELIVERY_FAILED` |

## 5. 推送通道与消息格式规范

出站请求统一使用 `POST`、`User-Agent: AgentMeal-Reminder/0.4`；若配置了可选 `authSecret`，附加请求头 `Authorization: Bearer <authSecret>`。

### 5.1 支持的 5 种通道格式

| `channel` | `Content-Type` | 请求体 / 附加头格式 |
| --- | --- | --- |
| `feishu` | `application/json` | `{"msg_type":"text","content":{"text":"<title>\n<body>"}}` |
| `wecom` | `application/json` | `{"msgtype":"text","text":{"content":"<title>\n<body>"}}` |
| `bark` | `application/json` | `{"title":"<title>","body":"<body>","group":"AgentMeal"}` |
| `ntfy` | `text/plain; charset=utf-8` | 正文为 `<body>`，附加头 `X-Title: <title>`、`X-Tags: fork_and_knife` |
| `generic_json` | `application/json` | `{"event":"agentmeal.expiring_reminder","isTest":<bool>,"title":"<title>","message":"<body>","items":[...]}` |

### 5.2 消息摘要与最小化载荷

- 单次查询 `withinDays` 天内临期及已过期食材（`includeExpired: true`），最多取 **10 项**（`limit: 10`）。
- 每项仅包含 `name`、`quantity`、`unit`、`daysRemaining`、`isExpired`；文案标注「已过期 N 天 / 今天到期 / 剩 N 天」。
- 测试发送且当前无临期食材时，发送标题为「AgentMeal 临期提醒通道测试成功」的连通性回执；定时巡检无临期食材时直接跳过并标记 `skipped_empty`。
- **隐私红线：** 推送正文与 JSON 载荷绝不包含小票原图、用户手机号/地址、过敏原详情或任何系统密钥。

## 6. 定时巡检、幂等与失败退避

### 6.1 巡检筛选与执行链路

1. `apps/server` 每 **5 分钟**执行维护巡检，调用 `SqliteControlRepository.listDueReminderUserIds(nowIso)`：
   - SQL 利用 `idx_reminder_settings_due(enabled, next_retry_at)` 筛出 `users.status = 'active'`、`rs.enabled = 1` 且 `(rs.next_retry_at IS NULL OR rs.next_retry_at <= nowIso)` 的租户；
   - 随即按各租户 IANA 时区前置过滤掉：本地小时 `< remind_hour`、当日 `last_sent_local_date === localDate`、以及当日失败次数 `>= 3` 的租户。
2. 对命中租户以 **4 路有界并发**调用 `tenantScope.withReminderService(userId, s => s.runScheduledCheck())`；遇优雅停机（`draining || closed`）立即停止派发新任务并等待在途请求排空。
3. 单租户异常被隔离捕获并记录脱敏日志 `REMINDER_SWEEP_ERROR`，绝不影响其余租户或主维护循环。

### 6.2 状态转换与退避规则

| 条件 / 结果 | `action` | 持久化状态更新 |
| --- | --- | --- |
| 未开启或未配置 URL | `disabled` / `no_webhook` | 不写库 |
| 未到 `remindHour` / 当日已发送 / 处退避期或达 3 次上限 | `before_hour` / `already_sent_today` / `backoff` | 不写库 |
| 临期列表为空 | `skipped_empty` | 仅当 `lastStatus !== "skipped_empty"` 时更新 `lastStatus` |
| 发送成功（HTTP 2xx） | `sent` | `lastSentLocalDate = localDate`、`lastStatus = "sent"`、`lastError = null`、`nextRetryAt = null`、`dailyFailCount = 0`；写 `reminder.sent` 审计 |
| SSRF 拦截或上游失败/超时 | `failed` | `dailyFailCount += 1`；第 1 次失败设 `nextRetryAt = +15 分钟`，第 2 次失败设 `nextRetryAt = +60 分钟`，第 3 次失败设 `nextRetryAt = null`（当日不再重试，次本地日自动归零）；写 `webhook.ssrf_blocked` 或 `reminder.failed` 审计 |

- **防并发覆写（No Lost Update）：** 投递完成后统一经 `recordDeliveryOutcome()` 执行局部列 `UPDATE`，绝不覆盖异步发信期间用户并发修改的 `enabled`、`channel`、`withinDays`、`remindHour`、`timezone` 等配置项。

## 7. 安全边界与 SSRF 防护清单

| 防护层 | 强制规则 |
| --- | --- |
| 协议与 URL 语法（`validateWebhookUrlSyntax`） | 生产环境仅允许 `https://`；禁止 `username:password@` 内嵌凭证；禁止 `localhost`、`localhost.localdomain`、`ip6-localhost`、`ip6-loopback`、`metadata`、`metadata.google.internal` 及 `.localhost` / `.local` / `.internal` / `.home.arpa` / `.lan` 后缀 |
| 全量 DNS 解析与 IP 拦截（`HttpWebhookSender` + `isPrivateOrReservedIp`） | 保存前与发信前均执行 `dns.lookup(host, { all: true })`（防 DNS Rebinding）；对解析出的**全部** IPv4 与 IPv6（含 `::ffff:x.x.x.x` IPv4-mapped 与 `::/96`）执行拦截，封禁 `0.0.0.0/8`、`10.0.0.0/8`、`100.64.0.0/10`、`127.0.0.0/8`、`169.254.0.0/16`、`172.16.0.0/12`、`192.168.0.0/16`、`192.0.0.0/24`、`192.0.2.0/24`、`198.18.0.0/15`、`198.51.100.0/24`、`203.0.113.0/24`、`224.0.0.0/4`、`240.0.0.0/4`、`::`、`::1`、`fc00::/7`、`fe80::/10`、`fec0::/10`、`ff00::/8`、`2001:db8::/32`、`64:ff9b::/96` |
| HTTP 传输与重定向阻断 | 强制 `redirect: "error"` 并额外拦截 3xx 状态码返回 `SSRF_BLOCKED`；硬超时 `8,000ms`；主动 `response.body?.cancel()` 丢弃响应体防无界内存占用 |
| 错误与审计脱敏 | 所有错误摘要与审计载荷经 `redact()` / `redactString()` 处理并截断至 `450` 字符内；审计事件包含 `reminder.settings_updated`、`reminder.test_sent`、`reminder.test_failed`、`reminder.sent`、`reminder.failed`、`webhook.ssrf_blocked` |

## 8. 测试与验收覆盖

| 测试层级 | 覆盖范围 | 测试文件 |
| --- | --- | --- |
| 核心逻辑单测 | URL/IPv4/IPv6 SSRF 拦截、5 通道格式化、按时区触发、同日幂等、指数退避、并发无 Lost Update、清空凭据零泄露 | `packages/core/test/webhook-guard.test.ts`、`packages/core/test/reminder.test.ts` |
| 适配器与仓储单测 | DNS 重绑定拦截、3xx 阻断、`StoredWebhookGateway` 掩码边界、`user_secrets` 加密/轮换/清空删行、`listDueReminderUserIds` 过滤与退避 | `packages/adapters/test/http-webhook-sender.test.ts`、`packages/adapters/test/sqlite-secret-store.test.ts`、`packages/adapters/test/control-db.test.ts`、`packages/adapters/test/repository-contract.test.ts` |
| 后端与浏览器 E2E | `E2E-EXPIRING-WEBHOOK-REMINDER`、`E2E-WEBHOOK-SSRF-BLOCK`、`E2E-SQLITE-HARDENING-AND-TX-INTEGRITY`、`E2E-ENCRYPTED-SECRETS-AND-ROTATION`、`E2E-WEB-SHOPPING-AND-REMINDERS` | `tests/e2e/expiring-webhook.test.ts`、`tests/e2e/production-hardening.test.ts`、`tests/e2e/redaction-boundary.test.ts`、`tests/e2e/web-shopping-and-reminders.spec.ts` |
