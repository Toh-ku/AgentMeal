# ADR 0020: 临期食材可选 Webhook 轻推送与出站 SSRF 防护

- 状态：Accepted
- 日期：2026-12-11
- 影响规范：01, 02, 03, 06
- 关联：[docs/spec/00-baseline.md](../spec/00-baseline.md)、[docs/spec/01-product.md](../spec/01-product.md)、[docs/spec/02-architecture.md](../spec/02-architecture.md)、[docs/spec/03-security.md](../spec/03-security.md)、[ADR 0006](0006-single-process-tenant-per-directory-multi-user.md)、[ADR 0008](0008-tenant-pool-refcount-conversation-lock-and-graceful-shutdown.md)、[ADR 0010](0010-quota-reservation-rollback-and-timezone-reset.md)、[ADR 0013](0013-atomic-secrets-wal-hot-backup-and-retention-governance.md)、[ADR 0014](0014-account-self-service-client-compression-and-proactive-extensions.md)

## 背景（Context）

即使系统在 Web 首页展示了临期提醒横幅，用户在忙碌的工作日往往不会主动打开网页，导致冰箱里 1–3 天内即将过期的蔬菜或生鲜依然被遗忘。此前被拒绝的 [ADR 0014](0014-account-self-service-client-compression-and-proactive-extensions.md) 曾因打包过多不相关主题而整体搁置，但其提出的核心方向仍具价值：**需要一种极克制、零重型基础设施、不绑死推送平台的临期主动触达机制**。

然而，在单进程多用户自托管环境下允许普通用户填写自定义 Webhook URL 会直接引入 **SSRF（服务端请求伪造）** 与 **密钥泄露** 风险：如果未做严格出站防护，恶意或误配置的 URL 可能探测宿主机回环服务（`127.0.0.1`）、局域网内网设备（`192.168.x.x` / `10.x.x.x`）或云厂商元数据端点（`169.254.169.254`）；同时部分 Webhook URL 本身即包含访问令牌（如企业微信/飞书机器人 key、Bark key），若写入业务 SQLite 或明文回传前端将破坏 [03-security.md](../spec/03-security.md) 的密钥边界。

## 决策（Decision）

- **零外部队列、零后台模型调用的轻量定时巡检：**
  - 复用 `apps/server` 现有 5 分钟后台维护巡检周期，扫描已启用临期推送的活跃用户，在租户本地 SQLite 直接查询 `withinDays` 天内临期（及可选已过期）食材并拼装纯文本/结构化摘要；**严禁后台静默调用任何外部 LLM/VLM API**（严守 `02-architecture.md` 成本约束，不消耗共享配额）。
  - **无临期不打扰 + 每日一次幂等：** 仅在目标时区当前小时 `>= remindHour`、当日尚未成功推送（`lastSentLocalDate !== today`）且存在至少 1 项临期食材时发送一次；单用户推送失败仅记录脱敏状态与审计事件，不影响其他租户或主服务稳定性。
- **提醒配置与 Webhook 密钥物理分离：**
  - 在租户 SQLite（迁移 `0005_shopping_list_and_reminders`）新增 `reminder_settings` 单行表，仅存非敏感元数据：`enabled`、`channel`（`generic_json` | `feishu` | `wecom` | `bark` | `ntfy`）、`within_days`（`1–14`，默认 `3`）、`remind_hour`（`0–23`，默认 `18`）、`timezone`（合法 IANA 时区，默认 `Asia/Shanghai`）、`last_sent_local_date`、`last_attempt_at`、`last_status`、`last_error`、`updated_at`。
  - **Webhook URL 与可选自定义鉴权 Header Secret 一律视同敏感密钥**，存入 `<DATA_DIR>/users/<userId>/secrets.json`（由 `FileSecretStore` 统一承担 `0600` 权限、原子写与 `AES-256-GCM` 静态加密），**永不落入 SQLite、日志或明文回传前端**；`GET /api/v1/settings/reminders` 仅返回 `hasWebhookUrl`、`webhookHostMasked`（如 `https://open.feishu.cn/…` 掩码形式）与 `hasAuthSecret`。
- **强制出站 SSRF 防护与重定向阻断（Fail-safe）：**
  - 在 `packages/core/security` 实现纯逻辑 IP/URL 校验规则，并在 `packages/adapters` 出站 HTTP 适配器中组合真实 DNS 解析（`dns.lookup(..., { all: true })`）形成双层 `WebhookUrlGuard`：
    - 生产默认仅允许 `https://` 协议（拒绝 `http://`、`file://`、`gopher://` 等；仅允许通过测试注入放行本地确定性测试替身）；
    - 禁止 URL 携带明文 `username:password@`、禁止 `localhost` / `.local` / `.internal`；
    - 对解析出的**全部** IPv4 与 IPv6（含 IPv4-mapped IPv6 `::ffff:x.x.x.x`）地址执行拦截，严格禁止 `0.0.0.0/8`、`10.0.0.0/8`、`100.64.0.0/10`、`127.0.0.0/8`、`169.254.0.0/16`、`172.16.0.0/12`、`192.168.0.0/16`、`224.0.0.0/4`、`::1`、`fc00::/7`、`fe80::/10`、`ff00::/8`；
    - 出站请求强制设置 `redirect: "error"`（禁止跟随 3xx 跳转绕过校验）、硬超时 `8,000ms`、响应体丢弃上限，错误摘要经 `redact()` 脱敏后落盘。
- **可控的测试推送与最小化载荷：**
  - 提供 `GET / PUT /api/v1/settings/reminders` 与 `POST /api/v1/settings/reminders/test`（带滑窗限流防滥用）；推送内容仅含临期食材名称、数量、剩余天数及脱敏标题，**绝不包含小票原图、用户手机号/地址、过敏原详情或任何系统密钥**。

## 备选方案（Alternatives）

- **引入独立队列（Redis + BullMQ）或外部定时任务框架：** 违背单进程极简自托管定位（[01-product.md](../spec/01-product.md) 非目标），增加运维与容器编排复杂度；复用现有单进程 5 分钟维护循环配合 SQLite `last_sent_local_date` 幂等标记即可可靠满足每日提醒需求。
- **在服务端接入 Web Push（VAPID）或 SMTP 邮件服务：** Web Push 在 iOS Safari 依赖主屏安装且订阅态易失效，SMTP 需收集用户邮箱（扩大 PII 面）并维护发信配置；通用 Webhook（兼容飞书、企微、Bark、ntfy 及自建脚本）零 PII、零平台绑定、调试直观。
- **仅在保存配置时校验 URL 字符串，不做发信前 DNS 解析校验：** 容易被 DNS Rebinding 或指向内网 IP 的公共域名绕过；必须在保存与实际发信前双重执行 DNS 解析与全量 IP 拦截，并禁止 HTTP 重定向。

## 后果（Consequences）

- **正面收益：**
  - 用户无需每天主动打开网页即可收到精准、克制的临期食材提醒，显著降低冰箱损耗。
  - Webhook 凭证与模型 API Key 享受同等静态加密与零明文回传保护，并通过严格 SSRF 护栏守住个人服务器内网边界。
- **代价与约束：**
  - 定时巡检粒度为 5 分钟（与 `apps/server` 维护定时器同步），提醒实际发出时间在设定整点后 `0–5` 分钟内属于预期行为；服务停机期间错过的当日提醒会在当日重启恢复且 `hour >= remindHour` 时补发一次（不跨日补发历史积压）。
  - 严禁允许私网地址意味着无法直接推送到局域网内自建 HTTP ntfy（若用户在个人服务器同机运行 ntfy，需通过公网 HTTPS 域名接入），这是为防止多用户 SSRF 穿透所做的有意安全取舍。
