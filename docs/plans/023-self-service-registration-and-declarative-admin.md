# Plan 023: 落地自助注册（用户名 + 密码）与声明式管理员初始化（移除邀请码与网页抢注）

> **执行者须知：** 严格按步骤顺序执行本计划。每完成一步都必须运行对应的 **Verify** 命令并比对预期结果。一旦触发任何 **STOP 条件**，立即停下并向维护者汇报，不要擅自发挥。全部完成后，在 `plans/README.md` 更新本计划状态。

> **漂移检查（Drift check，执行前必跑）：** `git diff --stat 9d2065a..HEAD -- packages/protocol packages/core/src/auth packages/adapters/src/postgres apps/server apps/web`
> 如果相关文件已发生变化，导致下方「当前状态」不再准确，立即 **STOP**。

## 基本信息

- 里程碑：M12 演进（v1.0.1 架构减负）
- 规模：M
- 风险：MEDIUM
- 依赖：ADR 0042, ADR 0036, ADR 0037, ADR 0039
- 规划基准：`9d2065a`, 2026-12-25

## 为什么做这件事

彻底清除旧单进程自托管时代遗留的「管理员手工分发邀请码」与「公网冷启动网页抢注首位管理员（`/api/v1/auth/bootstrap`）」逻辑。完成后：

- 用户打开前端即可直接凭「用户名 + 密码」自助注册并登录，获得可配置的初始体验 Token 额度（`AGENTMEAL_INITIAL_CREDITS`）；
- 注册入口受跨副本 Redis IP 滑窗限流（`429`）与运维开关 `AUTH_REGISTRATION_ENABLED`（默认 `true`，关闭时返回 `403`）保护；
- 管理员账号仅通过运维环境变量/K8s Secret（`AGENTMEAL_ADMIN_USERNAME` + `AGENTMEAL_ADMIN_PASSWORD`）声明式幂等初始化，消除公网冷启动抢注漏洞；
- 全链路移除 `invite_codes` 表、邀请码 API、前端邀请码输入框与管理后台邀请码页签。

本计划落地 [ADR 0042](../adr/0042-self-service-registration-and-declarative-admin.md)。

## 当前状态

- `packages/protocol/src/entities.ts` & `api.ts`：定义 `InviteCodeSchema`、`CreateInviteInputSchema`、`AuthBootstrapAdminInputSchema`、`AuthStatusView.bootstrapRequired`、`AuthRegisterInput.inviteCode` 与 `AdminOverview.activeInvites`。
- `packages/core/src/auth/auth-service.ts` & `admin-service.ts`：实现 `bootstrapAdmin()`、`registerWithInvite()`、`createInvite()`、`listInvites()`、`revokeInvite()`。
- `packages/adapters/src/postgres/`：`0001_init.sql` 创建 `invite_codes` 表，`control-repo.ts` 实现 5 个邀请码方法。
- `apps/server/src/app.ts`：暴露 `POST /api/v1/auth/bootstrap` 与 `/api/v1/admin/invites*` 路由。
- `apps/web/src/`：`AuthGate.tsx` 包含首次初始化管理员界面与邀请码输入框，`AdminView.tsx` 包含邀请码生成/复制/吊销模块。

## 范围边界

**范围内（In scope）：**

- `packages/protocol`：移除 `InviteCode`、`CreateInviteInput`、`AuthBootstrapAdminInput`、`AuthRegisterInput.inviteCode`、`AuthStatusView.bootstrapRequired` 与 `AdminOverview.activeInvites`；在 `AuthStatusView` 新增 `registrationEnabled: boolean`。
- `packages/core`：将 `AuthService.registerWithInvite()` 重构为 `register()`（支持 `registrationEnabled` 开关与无管理员前置依赖），移除 `bootstrapAdmin()` 与 `isBootstrapRequired()`，保留 `ensureSeedAdmin()` 供声明式初始化；移除 `ControlRepository` 与 `AdminService` 全部邀请码方法。
- `packages/adapters/postgres`：直接从 `0001_init.sql` 移除 `invite_codes` 表（按全新起步项目口径，不保留废弃表 DDL），并清理 `PgControlRepository` 邀请码逻辑。
- `apps/server`：移除 `/api/v1/auth/bootstrap` 与 `/api/v1/admin/invites*`；`POST /api/v1/auth/register` 接入自助注册与 `AUTH_REGISTRATION_ENABLED` 环境变量；支持 `seedAdmin` 声明式初始化。
- `apps/web`：重构 `AuthGate.tsx` 为简洁的「登录 / 注册账号」切换（按 `registrationEnabled` 控制注册入口），移除 `AdminView.tsx` 邀请码卡片与 `lib/api.ts` 邀请码/bootstrap 接口。
- 同步更新 `.env.example`、`docker-compose.yml`、`k8s/`、`docs/spec/01`–`04`/`08`/`glossary.md` 与全部单元测试、分布式 E2E 及 Playwright 浏览器 E2E。

**范围外（Out of scope）：**

- 不改变「用户名 + 密码」登录方式（不引入邮箱验证或 OAuth2/OIDC）。
- 不处理其余 6 项历史包袱（另开独立分支逐项落地）。

## 常用命令

```bash
node scripts/check-docs.mjs
node scripts/check-deps.mjs
node scripts/typecheck-all.mjs
pnpm test
pnpm build
pnpm test:e2e:web
```

## 实施步骤

### Step 1: 接受 ADR 0042 并同步基线与契约（`packages/protocol`）

- 接受 ADR 0042、演进基线至 `1.0.1` 并更新 `docs/spec/` 顶部适用 ADR；
- 更新 `packages/protocol/src/entities.ts`、`api.ts` 与 `protocol.test.ts`。

**Verify:** `pnpm --filter @agent-meal/protocol typecheck` 且 `npx vitest run packages/protocol` → 通过，退出码 0。

### Step 2: 重构 `packages/core` 与 `packages/adapters/postgres`

- 改造 `packages/core/src/ports/index.ts`、`auth-service.ts`、`admin-service.ts`；
- 直接从 `0001_init.sql` 移除 `invite_codes` 表，清理 `control-repo.ts`。

**Verify:** `pnpm --filter @agent-meal/core typecheck` 且 `pnpm --filter @agent-meal/adapters typecheck` → 通过，退出码 0。

### Step 3: 更新 `apps/server`、`apps/web` 与部署配置模板

- 移除 `apps/server` 中 `/auth/bootstrap`、`/admin/invites*`，接入 `AUTH_REGISTRATION_ENABLED` 与声明式 `seedAdmin`；
- 更新 `apps/web`（`App.tsx`、`AuthGate.tsx`、`AdminView.tsx`、`lib/api.ts`）以及 `.env.example`、`docker-compose.yml`、`k8s/` 环境变量。

**Verify:** `node scripts/typecheck-all.mjs` 与 `pnpm build` → 全部通过，退出码 0。

### Step 4: 同步规范文档、更新全部测试并执行全量验证

- 更新 `docs/spec/02-architecture.md`、`04-delivery.md`、`08-database-schema.md`、`glossary.md`；
- 更新 `apps/server/test/`、`tests/e2e/distributed/`、`tests/e2e/helpers/` 与 Playwright `tests/e2e/web-*.spec.ts`，覆盖自助注册、`AUTH_REGISTRATION_ENABLED=false` 返回 `403`、声明式管理员初始化与禁用 `/auth/bootstrap` 返回 `404`；
- 实际运行 `check:docs`、`check:deps`、`typecheck`、全量 Vitest、前端构建与 Playwright E2E。

**Verify:** `pnpm verify:all`（或在沙盒外运行容器依赖测试）→ 全部通过，退出码 0。

## 测试计划

- 单元测试：`packages/protocol/test/protocol.test.ts`、`apps/server/test/stateless-api-routes.test.ts`（验证自助注册、关闭注册开关返回 `403`、无 `/auth/bootstrap` 与 `/admin/invites` 路由）。
- 分布式容器 E2E：`tests/e2e/distributed/` 验证自助注册获取初始额度、声明式管理员调额与禁用用户。
- Playwright E2E：`tests/e2e/web-multi-user.spec.ts`、`web-onboarding.spec.ts` 等验证浏览器端无邀请码直接注册登录与管理后台调额。

## 完成标准（Done criteria）

- [x] 全仓移除邀请码与网页初始化管理员逻辑并通过静态检查与严格类型检查
- [x] PostgreSQL 建表脚本（无 `invite_codes` 表）、纯函数单测、容器集成测试、分布式 E2E 与 Playwright E2E 全部实测通过
- [x] `docs/spec/`、`docs/adr/README.md` 与 `docs/plans/README.md` 已同步更新且 `node scripts/check-docs.mjs` 通过

## STOP 条件

- 发现既有其他业务模块隐式依赖 `invite_codes` 外键或 `bootstrapRequired` 状态机且超出本次范围。
- 同一项测试在尝试修复两次后依然失败。

## 维护备注（Maintenance notes）

- 本计划仅处理 ADR 0042；独立 bootstrap/migrate Job、`system_secrets` 清理等历史包袱按维护者要求在后续独立分支逐一推进。
