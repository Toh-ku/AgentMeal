# Plan 025: 注册接入邮箱验证码校验与可插拔邮件发送端口

> **执行者须知：** 严格按步骤顺序执行本计划。每完成一步都必须运行对应的 **Verify** 命令并比对预期结果。一旦触发任何 **STOP 条件**，立即停下并向维护者汇报，不要擅自发挥。全部完成后，在 `plans/README.md` 更新本计划状态。

> **漂移检查（Drift check，执行前必跑）：** `git diff --stat 547bfa9..HEAD -- packages/protocol packages/core/src/auth packages/adapters/src/postgres packages/adapters/src/redis apps/server apps/web`
> 如果相关文件已发生变化，导致下方「当前状态」不再准确，立即 **STOP**。

## 基本信息

- 里程碑：M12 演进（v1.0.11 注册安全增强）
- 规模：M
- 风险：MEDIUM
- 依赖：ADR 0042, ADR 0048, ADR 0053
- 规划基准：`547bfa9`, 2027-01-01

## 为什么做这件事

为开放自助注册补充邮箱身份核验门禁，抬高批量刷号薅取初始 Token 额度的门槛，同时保持日常账密登录零发信依赖与声明式管理员/存量账号向后兼容。完成后：

- 开启 `AUTH_EMAIL_VERIFICATION_ENABLED=true`（默认）时，用户注册须通过 `POST /api/v1/auth/register/email-code` 获取 6 位数字验证码并提交注册，核验通过后在单事务内创建账号（记录 `email` 与 `email_verified_at`）、发放初始额度并登录；
- 验证码哈希与冷却态由 Redis 原子管理（10 分钟有效、60 秒重发冷却、5 次错误自动锁定失效、验证成功原子消费）；
- `packages/adapters/src/email/` 提供零新增第三方依赖的 SMTP 与 Resend HTTP 双发信适配器，未配置发信通道且开启邮箱验证时严格 Fail-closed 返回 `503`；
- `POST /api/v1/auth/login` 保留账密登录并支持输入用户名或已绑定邮箱登录；
- 前端 `AuthGate` 按 `/api/v1/auth/status` 返回的 `emailVerificationRequired` 动态呈现邮箱与验证码表单，管理后台展示用户已验证邮箱并支持按邮箱检索。

本计划落地 [ADR 0053](../adr/0053-email-verification-for-registration.md)。

## 当前状态

- `packages/protocol/src/entities.ts` & `api.ts`：`UserAccountSchema` 无 `email` / `emailVerifiedAt`；`AuthStatusViewSchema` 无 `emailVerificationRequired`；`AuthRegisterInputSchema` 仅含 `username` 与 `password`。
- `packages/core/src/auth/auth-service.ts` & `ports/index.ts`：尚未定义 `EmailSender`、`EmailVerificationStore` 端口与 `ControlRepository.findUserByEmail()`。
- `packages/adapters/src/`：仅有 8 个同级子适配器（无 `email/`），PostgreSQL 迁移至 `0003_drop_conversation_archive.sql`，`users` 表无 `email` / `email_verified_at` 列。
- `apps/server/src/routes/auth.ts` & `apps/web/src/components/AuthGate.tsx`：仅有用户名 + 密码注册登录逻辑。

## 范围边界

**范围内（In scope）：**

- `packages/protocol`：扩展 `UserAccount`、`AuthStatusView`、`AuthRegisterInput`、`AuthLoginInput`、错误码与新增 `AuthSendEmailCodeInput`/`Output` Schema。
- `packages/core`：新增 `EmailSender` 与 `EmailVerificationStore` 端口、`maskEmail` 与敏感字段脱敏、扩展 `AuthService` 完整 OTP 发码/核验/邮箱登录逻辑与 `AdminService` 邮箱透传。
- `packages/adapters`：新增迁移 `0004_user_email_verification.sql`、`PgControlRepository.findUserByEmail`、`RedisEmailVerificationStore`（Lua 原子校验消费）、`email/` 子适配器（`SmtpEmailSender`、`ResendEmailSender` 与环境变量工厂）并更新 `scripts/check-deps.mjs`。
- `apps/server` & 部署模板：接入 `POST /api/v1/auth/register/email-code`（IP + 邮箱双维度限流）、`AUTH_EMAIL_VERIFICATION_ENABLED` 默认 `true` 与 Fail-closed 校验；同步 `.env.example` 与 `docker-compose.yml`。
- `apps/web`：更新 `api.ts`、`App.tsx`、`AuthGate.tsx` 与 `AdminView.tsx`。
- 同步更新 `docs/spec/00`–`04`/`08`/`glossary.md` 与单元、协议级 Mock SMTP/HTTP 及 API 路由测试。

**范围外（Out of scope）：**

- 不实现忘记密码重置、更换绑定邮箱或纯无密码登录（但 `EmailVerificationStore` 预留 `purpose` 字段供后续增量演进）。
- 不引入第三方发信 npm 依赖或新增独立发信容器服务。

## 常用命令

```bash
node scripts/check-docs.mjs
node scripts/check-deps.mjs
node scripts/typecheck-all.mjs
pnpm test
pnpm build
```

## 实施步骤

### Step 1: 接受 ADR 0053、更新基线并起草 Plan 025

- 将 `docs/adr/0053-email-verification-for-registration.md` 与 `docs/adr/README.md` 状态转为 `Accepted`，演进 `docs/spec/00-baseline.md` 至 `1.0.11` 并登记 Plan 025。

**Verify:** `node scripts/check-docs.mjs`（在 Step 5 同步规范后全绿）。

### Step 2: 扩展 `packages/protocol` 与 `packages/core`

- 更新 `packages/protocol/src/{entities,api,errors}.ts`；
- 更新 `packages/core/src/{ports/index,security/redact,auth/auth-service,auth/admin-service}.ts`。

**Verify:** `pnpm --filter @agent-meal/protocol typecheck` 且 `pnpm --filter @agent-meal/core typecheck` → 通过，退出码 0。

### Step 3: 落地 PostgreSQL 迁移、Redis 验证码仓储与 `email/` 发信适配器

- 新增 `packages/adapters/src/postgres/migrations/0004_user_email_verification.sql` 并在 `migrations.ts`、`control-repo.ts` 接入；
- 新增 `packages/adapters/src/redis/redis-email-verification-store.ts`；
- 新增 `packages/adapters/src/email/{smtp-email-sender,resend-email-sender,index}.ts` 并将其加入 `scripts/check-deps.mjs` 的 `adapterPeers`。

**Verify:** `node scripts/check-deps.mjs` 且 `pnpm --filter @agent-meal/adapters typecheck` → 通过，退出码 0。

### Step 4: 接入 `apps/server`、`apps/web` 与部署配置模板

- 更新 `apps/server/src/{app,main,routes/auth,routes/types}.ts`；
- 更新 `apps/web/src/{lib/api,App,components/AuthGate,views/AdminView}.tsx`；
- 更新 `.env.example` 与 `docker-compose.yml`。

**Verify:** `node scripts/typecheck-all.mjs` 且 `pnpm build` → 全部通过，退出码 0。

### Step 5: 补齐测试套件、同步规范文档并全量验证

- 新增/更新 `packages/protocol/test/protocol.test.ts`、`packages/core/test/redact.test.ts`、`packages/core/test/auth-email-verification.test.ts`、`packages/adapters/test/email-senders.test.ts`、`apps/server/test/{helpers,stateless-api-routes}.test.ts` 与 `tests/e2e/` 适配；
- 同步更新 `docs/spec/01`–`04`/`08`/`glossary.md` 与 `docs/plans/README.md`；
- 执行 `pnpm check` 与 `pnpm build`。

**Verify:** `pnpm check` 且 `pnpm build` → 全部通过，退出码 0。

## 测试计划

- 协议单测：`packages/protocol/test/protocol.test.ts`
- 核心单测：`packages/core/test/auth-email-verification.test.ts`、`packages/core/test/redact.test.ts`
- 适配器协议级测试：`packages/adapters/test/email-senders.test.ts`（真实本地 TCP Mock SMTP + HTTP Mock Resend）
- API 路由测试：`apps/server/test/stateless-api-routes.test.ts`
- 分布式与浏览器 E2E 适配：`tests/e2e/helpers/distributed-stack.ts`、`tests/e2e/helpers/web-e2e-server.ts`、`tests/e2e/web-multi-user.spec.ts`

## 完成标准（Done criteria）

- [x] `pnpm check:docs`、`pnpm check:deps`、`pnpm typecheck`、`pnpm test` 与 `pnpm build` 全部通过
- [x] `docs/spec/00`–`04`/`08`/`glossary.md` 与 `docs/adr/README.md` 已同步更新
- [x] `docs/plans/README.md` 中 Plan 025 状态已更新

## STOP 条件

- 发现既有认证或会话缓存依赖隐式假设 `users` 表仅含原有 7 列且导致破坏性冲突。
- 同一项检查在尝试修复两次后依然失败。

## 维护备注（Maintenance notes）

- `EmailVerificationStore` 预留了 `purpose` 参数（当前为 `"register"`），后续如需支持找回密码或更换邮箱可直接复用。
