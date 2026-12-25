# ADR 0042: 取缔邀请码与网页初始化管理员，采用自助注册加声明式管理员初始化

- 状态：Accepted
- 日期：2026-12-25
- 影响规范：01, 02, 03, 04, 08
- 关联：[docs/spec/00-baseline.md](../spec/00-baseline.md)、[ADR 0006](0006-single-process-tenant-per-directory-multi-user.md)、[ADR 0036](0036-adopt-kafka-event-bus-and-redis-coordination.md)、[ADR 0037](0037-decompose-stateless-api-async-workers-and-cronjob.md)、[ADR 0039](0039-replace-daily-count-quota-with-account-token-credits.md)

## 背景（Context）

邀请码准入（`invite_codes`）与网页端首次初始化首位管理员（`POST /api/v1/auth/bootstrap`）起源于旧版单进程自托管架构（[ADR 0006](0006-single-process-tenant-per-directory-multi-user.md)），用于在缺少 Token 成本计量与分布式限流时防止外人消耗管理员共享 API Key。

在 v1.0.0 云原生分布式架构已落地 PostgreSQL RLS、跨副本 Redis 限流、独立 LLM Gateway 与账号 Token 额度账本（[ADR 0039](0039-replace-daily-count-quota-with-account-token-credits.md)）后，手工分发邀请码已成为过时产品摩擦，且公网冷启动暴露 `/api/v1/auth/bootstrap` 存在被外部抢注管理员的安全风险。

## 决策（Decision）

- **彻底移除邀请码体系：**
  - 从初始化建表脚本直接移除 PostgreSQL `invite_codes` 表（全新部署口径，不保留废弃迁移历史），并删除 `packages/protocol` 中的 `InviteCode` / `CreateInviteInput` 契约、`ControlRepository` 邀请码方法、`AdminService` 邀请码管理方法、`/api/v1/admin/invites*` 路由与前端邀请码输入框/管理页签。
- **开放自助注册（保持用户名 + 密码）与成本防刷边界：**
  - `POST /api/v1/auth/register` 改为直接凭「用户名 + 密码」自助注册，不再校验邀请码，也不以“系统已存在管理员”为前置条件；注册成功即签发 `HttpOnly` 会话 Cookie 并发放可配置初始体验额度（`AGENTMEAL_INITIAL_CREDITS`，允许配置为小额或 `0`）；
  - 注册入口保持跨副本 Redis 按 IP 滑动窗口限流（`429`）防批量刷号，并新增运维紧急开关 `AUTH_REGISTRATION_ENABLED`（默认 `true`，置为 `false` 时拒绝新注册并返回 `403`）。
- **取消公网网页抢注管理员，改为声明式初始化：**
  - 移除 `POST /api/v1/auth/bootstrap` 路由、`AuthService.bootstrapAdmin()` 及 `AuthStatusView.bootstrapRequired` 字段；
  - 管理员账号仅通过运维侧环境变量/K8s Secret（`AGENTMEAL_ADMIN_USERNAME`、`AGENTMEAL_ADMIN_PASSWORD`）或独立初始化命令幂等创建，保留管理员对用户的启停、额度调整与审计查看能力。

## 备选方案（Alternatives）

- **保留邀请码作为可选模式（`open | invite_only`）：** 仍需长期维护 `invite_codes` 表、全套管理接口与前端双分支 UI，违背清除历史包袱的目标。
- **同步引入邮箱验证或第三方 OAuth2/OIDC：** 需额外接入发信服务或外部 IdP，超出本次去除历史准入逻辑的最小原子范围，可作为后续独立 ADR 演进。

## 后果（Consequences）

- **正面收益：** 消除公网冷启动抢注管理员漏洞与人工发码运维成本，用户可直接自助注册登录体验，控制面数据表、API 与前端界面明显精简。
- **代价与约束：** 开放注册后须依赖 Redis IP 限流、保守初始额度与 `AUTH_REGISTRATION_ENABLED` 开关控制滥用风险；需同步更新 `packages/protocol`、`packages/core`、`packages/adapters`、`apps/server`、`apps/web`、迁移脚本、测试及 `docs/spec/`。
