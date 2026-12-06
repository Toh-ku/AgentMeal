# Plan 006: 实现 MiniPC 多用户控制面、物理分目录租户池、邀请码认证与共享配额（完成 M4）

> **执行者须知：** 严格按步骤顺序执行本计划。每完成一步都必须运行对应的 **Verify** 命令并比对预期结果。一旦触发任何 **STOP 条件**，立即停下并向维护者汇报，不要擅自发挥。全部完成后，在 [README.md](README.md) 更新本计划状态。

> **漂移检查（Drift check，执行前必跑）：** `git diff --stat 8099725..HEAD -- docs/spec/ docs/adr/ packages/protocol/ packages/core/ packages/adapters/ apps/server/`。
> 如果已冻结的 `0.2.0` 规范、ADR 0006 或核心契约在本计划起草后发生破坏性变更，立即 **STOP**。

## 基本信息

- 里程碑：M4（MiniPC 多用户内核与认证配额）
- 规模：L
- 风险：HIGH（涉及核心认证边界、物理租户隔离与移除 v0.1.0 `--lan` 模式）
- 依赖：基线 `0.2.0`（Frozen）、[ADR 0006](../adr/0006-single-process-tenant-per-directory-multi-user.md)（Accepted）、[Plan 005](005-release-readiness-privacy-purge-logging-and-docs.md)（DONE）
- 规划基准：`8099725`, 2026-12-06

## 为什么做这件事

基线 `0.2.0` 与 [ADR 0006](../adr/0006-single-process-tenant-per-directory-multi-user.md) 已冻结：AgentMeal 正式移除单机免登录与 `--lan` 局域网口令模式，统一为 **MiniPC 单进程多用户自托管架构**。本计划落地整个 M4 后端内核与契约演进，完成后以下能力成为事实：

1. **物理分目录多租户隔离（零业务表重构）：** 单进程 `apps/server` 通过 `<DATA_DIR>/control.db` 管理账号/会话/邀请码/配额，通过 `TenantRuntimePool` 按已认证 `userId` 懒加载并 LRU 管理 `<DATA_DIR>/users/<userId>/`（复用既有 12 张业务 SQLite 表、`receipts/` 与个人 `secrets.json`）。
2. **邀请码准入、安全会话与限流：** 彻底移除 `--lan` 口令模式；支持首位管理员初始化、管理员签发/吊销限次邀请码、普通用户凭邀请码注册、`crypto.scrypt` 盐哈希密码、`SHA-256` 会话哈希 + `HttpOnly; SameSite=Lax` Cookie（`AGENTMEAL_TRUST_PROXY=1` 时支持 HTTPS `Secure` 与 `CF-Connecting-IP`）以及登录/注册滑窗限流（`429 RATE_LIMITED`）。
3. **共享模型 Key + 每日配额 + 可选 BYOK 覆盖：** 管理员在 `<DATA_DIR>/secrets.json` 配置共享模型 Key，普通用户开箱即用并受每日对话/小票配额约束（超限不阻断本地库存/画像/餐史），亦可在个人设置页配置个人 BYOK Key 优先使用且免扣共享配额；普通用户对管理员共享 Key 零可见性。
4. **管理员后端接口与 M4 自动化 E2E 全绿：** 完整暴露 `/api/v1/admin/*`（强制 `role === "admin"`），既有 M1–M3 核心闭环 E2E 全部适配通过，并落地 `E2E-MULTI-USER-ISOLATION`、`E2E-INVITE-AUTH-QUOTA`、`E2E-ADMIN-OPS`。

本计划实现 [02-architecture.md](../spec/02-architecture.md)（v2 多用户架构与存储）、[03-security.md](../spec/03-security.md)（账号凭证、限流与物理租户隔离）与 [04-delivery.md](../spec/04-delivery.md)（M4 里程碑与后端多租户 E2E）。

## 当前状态

- 基线 `0.2.0` 与 ADR 0006 已于 `8099725` 冻结接受，ADR 0002 已标记为 `Superseded by 0006`。
- 代码仍停留在 v0.1.0 单机 + `--lan` 模式：[apps/server/src/app.ts](../../apps/server/src/app.ts) 直接挂载单份 `dataDir/agentmeal.db` 与 `lan-auth.ts`，尚未创建 `control.db`、`TenantRuntimePool`、邀请码/配额服务或 `/api/v1/admin/*`。
- `apps/web` 的 [LanAuthGate.tsx](../../apps/web/src/components/LanAuthGate.tsx) 与 `api.ts` 仍依赖旧 `AuthStatusViewSchema`（`lanMode`/`authRequired`）。

## 范围边界

**范围内（In scope）：**

- 演进 `packages/protocol`（新增 `FORBIDDEN`/`RATE_LIMITED`/`QUOTA_EXCEEDED` 错误码，新增 `UserAccount`/`InviteCode`/`QuotaStatusView`/`AdminOverview` 等多用户契约，移除过时的 `--lan` 口令契约）；
- 实现控制面存储（`packages/adapters/src/sqlite/control-database.ts` + `control-repositories.ts`）与纯领域服务（`packages/core/src/auth/`：`AuthService`、`QuotaService`、`AdminService`）及配套单元测试；
- 在 `apps/server` 实现 `TenantRuntimePool`（LRU + 空闲关闭 + 严格 `userId` 防路径穿越）、`CompositeSecretStore`（个人 BYOK 优先 + 共享 Key 回退）、登录/注册滑动窗口限流、`AGENTMEAL_TRUST_PROXY` 信任头适配、`/api/v1/auth/*` 与 `/api/v1/admin/*` 全套接口；
- 彻底移除 `apps/server/src/lan-auth.ts`、`apps/server/test/lan-auth.test.ts` 与根 `package.json` 中的 `start:lan`；
- 对 `apps/web` 做最小契约同步适配（用基础账密登录页替换旧 `LanAuthGate` 以保证全工作区 TS 与构建全绿；完整的终端注册 UI、配额条、管理员轻运维后台与 PWA 体验留待 M5 Plan 007）；
- 迁移既有后端 E2E 测试夹具并新增 `E2E-MULTI-USER-ISOLATION`、`E2E-INVITE-AUTH-QUOTA`、`E2E-ADMIN-OPS`，同步更新 [04-delivery.md](../spec/04-delivery.md)。

**范围外（Out of scope）：**

- 完整的终端邀请码注册前端流程、管理员轻运维前端后台（`/admin` 视图）、PWA `manifest.json` 图标与 `E2E-WEB-MULTI-USER-FLOW`（留待紧随其后的 M5 Plan 007）；
- MiniPC + Cloudflare Tunnel 详细运维部署文档更新（留待 M5 Plan 007）。

## 常用命令

```powershell
# 依赖边界检查、全工作区严格类型检查与 Vitest 单测/后端 E2E
node scripts/check-deps.mjs
node scripts/typecheck-all.mjs
.\node_modules\.bin\vitest run

# 前端生产构建（校验前后端契约同步编译）
node apps/web/node_modules/vite/bin/vite.js build apps/web
```

## 实施步骤

### Step 1: 演进 `packages/protocol` 多用户/邀请码/配额/管理员契约并清理 `--lan` 契约

1. 在 [packages/protocol/src/errors.ts](../../packages/protocol/src/errors.ts) 扩充错误码枚举：新增 `FORBIDDEN`、`RATE_LIMITED`、`QUOTA_EXCEEDED`。
2. 在 [packages/protocol/src/entities.ts](../../packages/protocol/src/entities.ts) 新增 `UserRoleSchema`（`"admin" | "user"`）、`UserStatusSchema`（`"active" | "disabled"`）、`UserAccountSchema`、`InviteCodeSchema`。
3. 在 [packages/protocol/src/api.ts](../../packages/protocol/src/api.ts) 新增：
   - `AuthStatusViewSchema`（`{ authenticated: boolean, bootstrapRequired: boolean, user: UserAccount | null }`，替代旧 `--lan` 字段）；
   - `AuthBootstrapAdminInputSchema`、`AuthRegisterInputSchema`（`username` 3–32 位字母数字下划线、`password` >= 8 位、`inviteCode`）、`AuthLoginInputSchema`（`username`、`password`）；
   - `QuotaStatusViewSchema`（`{ source: "personal_key" | "shared_quota" | "unconfigured", dailyChatLimit, dailyChatUsed, dailyVisionLimit, dailyVisionUsed, resetDate }`）；
   - `CreateInviteInputSchema`、`AdminUpdateUserInputSchema`、`AdminUserSummarySchema`、`AdminOverviewSchema`；
   - 更新 `ProviderSettingsViewSchema` 增加可选/必选 `quota` 视图字段（普通用户只见个人 BYOK 状态与共享配额余额，绝不泄露管理员共享 Key）。
4. 更新 [packages/protocol/test/protocol.test.ts](../../packages/protocol/test/protocol.test.ts) 覆盖全部新增契约。

**Verify:** `.\node_modules\.bin\vitest run packages/protocol/test/protocol.test.ts` 与 `node scripts/check-deps.mjs` → 全部通过。

### Step 2: 实现控制面 SQLite（`control.db`）与核心认证/邀请码/配额/管理服务

1. 在 [packages/core/src/ports/index.ts](../../packages/core/src/ports/index.ts) 定义 `ControlRepository`（用户 CRUD、会话哈希存查删与按用户全量吊销、邀请码创建/列表/吊销/原子消费、按 UTC 日期读写与原子累加每日配额、管理员审计追加）与 `PasswordHasher`、`TenantStorageInspector` 抽象端口。
2. 在 `packages/core/src/auth/` 新增纯领域服务（零 HTTP/SQLite 依赖）：
   - `auth-service.ts`：`bootstrapAdmin`（仅在尚无管理员时允许）、`registerWithInvite`（校验用户名唯一与有效邀请码并在事务内扣减可用次数、创建 `user` 账号）、`login`（校验账号 `active` 状态与密码、签发 32 字节随机 Token 并仅持久化其 `SHA-256` 哈希）、`verifySessionToken`、`logout`；
   - `quota-service.ts`：查询当日（UTC `YYYY-MM-DD`）共享配额余额并在调用前原子检查与扣减（超限抛出 `429 QUOTA_EXCEEDED`）；
   - `admin-service.ts`：强制断言操作者 `role === "admin"`（否则抛 `403 FORBIDDEN`），提供邀请码创建/列表/吊销、用户列表（聚合磁盘占用与当日用量）、用户启停（禁用时立即吊销全部会话并触发租户驱逐回调）、配额修改与共享 Provider 设置。
3. 在 `packages/adapters/src/sqlite/` 新增 `control-database.ts`（`<DATA_DIR>/control.db` WAL + 外键 + `0001_control_initial_schema` 迁移）与 `control-repositories.ts`；在 `packages/adapters/src/security/scrypt-hasher.ts`（或 `packages/adapters/src/secrets/`）实现基于 Node 内置 `crypto.scrypt` + 16 字节盐 + `timingSafeEqual` 的 `ScryptPasswordHasher`；在 `packages/fakes` 提供内存 `InMemoryControlRepository`。
4. 编写单元测试 `packages/core/test/auth-and-quota.test.ts` 与 `packages/adapters/test/control-db.test.ts`。

**Verify:** `.\node_modules\.bin\vitest run packages/core/test/auth-and-quota.test.ts packages/adapters/test/control-db.test.ts` 与 `node scripts/check-deps.mjs` → 全部通过。

### Step 3: 实现 `TenantRuntimePool`、共享 Key/BYOK 组合解析、限流中间件并移除 `--lan` 模式

1. 新增 `apps/server/src/tenant-pool.ts`：
   - 严格校验 `^usr_[a-f0-9]{16}$` 防路径穿越，将租户目录严格限定在 `<DATA_DIR>/users/<userId>/`；
   - 懒加载每个租户独立的 `SqliteDatabase`、`LocalImageStore`、个人 `FileSecretStore` 与全套领域服务，并支持 LRU 淘汰（默认 `maxActiveTenants = 20`）、空闲超时关闭（默认 15 分钟）、`evict(userId)` 与 `closeAll()`；
   - 实现 `EffectiveSecretStore`：读凭据时优先读个人 `<DATA_DIR>/users/<userId>/secrets.json`（若含有效个人 `apiKey` 则标记为 `personal_key` 模式，绕过共享配额），否则回退读 `<DATA_DIR>/secrets.json` 管理员共享 Key（标记为 `shared_quota` 模式，调用对话/视觉前先经 `QuotaService` 扣减当日配额）；个人写入仅写个人文件，绝不修改共享文件。
2. 新增 `apps/server/src/rate-limit.ts`：按客户端 IP（在 `AGENTMEAL_TRUST_PROXY=1` 时优先取 `CF-Connecting-IP` / `X-Forwarded-For` 首段）与用户名执行内存滑动窗口限流，超限抛 `429 RATE_LIMITED`。
3. 重构 [apps/server/src/app.ts](../../apps/server/src/app.ts) 与 [apps/server/src/main.ts](../../apps/server/src/main.ts)：
   - 删除 `apps/server/src/lan-auth.ts`、`apps/server/test/lan-auth.test.ts` 及根 `package.json` 的 `start:lan`；
   - 保持仅绑定 `127.0.0.1`；启动时若配置 `AGENTMEAL_ADMIN_USERNAME` + `AGENTMEAL_ADMIN_PASSWORD` 且尚无管理员则自动初始化首位管理员；
   - 暴露 `/api/v1/auth/{status,bootstrap,register,login,logout}` 与 `/api/v1/admin/{overview,invites,users,settings/shared-provider}`；
   - 所有业务路由强制通过会话 Cookie（`HttpOnly; SameSite=Lax; Path=/`，在 HTTPS / `X-Forwarded-Proto: https` 下自动附加 `Secure`）认证并路由到当前用户的 `TenantRuntime`；
   - 对 `apps/web` 做最小契约同步适配（移除旧 `LanAuthGate.tsx`，替换为匹配新 `AuthStatusViewSchema` 的基础登录/初始化入口组件，保证 `apps/web` 严格类型检查与 `vite build` 全绿）。

**Verify:** `node scripts/check-deps.mjs`、`node scripts/typecheck-all.mjs` 与 `node apps/web/node_modules/vite/bin/vite.js build apps/web` → 全部通过。

### Step 4: 迁移既有后端 E2E 并新增 M4 三大核心多用户 E2E 测试

1. 新增测试辅助 `tests/e2e/helpers/auth-client.ts`（自动初始化管理员账号并返回附带登录 Cookie 的 `request` 封装），适配既有 7 个后端 E2E 测试文件（`intake-draft`、`agent-recommend`、`pending-action-gate`、`context-multi-turn`、`context-compaction`、`allergen-guard`、`redaction-boundary`、`offline-fixtures`），确保全部 v1 核心闭环在多用户租户架构下 100% 通过。
2. 新增 3 个 M4 核心多用户 E2E 测试文件：
   - `tests/e2e/multi-user-isolation.test.ts`（`E2E-MULTI-USER-ISOLATION`）：用户 A 与用户 B 各自凭邀请码注册登录 → A 写入过敏原、库存、小票原图与对话 → 验证物理目录 `<DATA_DIR>/users/<userA>` 与 `<userB>` 独立、B 查库存/对话为空且无法访问 A 的草稿/会话 ID；
   - `tests/e2e/invite-auth-quota.test.ts`（`E2E-INVITE-AUTH-QUOTA`）：验证无效/过期/超次邀请码拒绝、登录暴力尝试触发 `429 RATE_LIMITED`、普通用户共享 Key 每日配额耗尽后返回 `429 QUOTA_EXCEEDED` 但本地库存 CRUD 仍 100% 可用、配置个人 BYOK Key 后恢复调用且不扣共享配额、且普通用户永远读不到管理员共享 Key（连掩码也不出现）；
   - `tests/e2e/admin-ops.test.ts`（`E2E-ADMIN-OPS`）：验证普通用户调用 `/api/v1/admin/*` 返回 `403 FORBIDDEN`、管理员查看用户列表与真实磁盘占用、调整用户每日配额、禁用用户后其活跃会话立即失效并返回 `401`/`403` 且触发句柄驱逐。
3. 同步更新 [04-delivery.md](../spec/04-delivery.md)（去掉上述 3 条 M4 场景的 `待创建:` 前缀，删除过时 `E2E-LAN-AUTH` 引用），并在全量检查通过后将 [README.md](README.md) 中 Plan 006 状态更新为 `DONE`。

**Verify:** `node scripts/check-deps.mjs`、`node scripts/typecheck-all.mjs`、`.\node_modules\.bin\vitest run` 与 `node apps/web/node_modules/vite/bin/vite.js build apps/web` → 全部通过。

## 测试计划

- **单元测试：**
  - `packages/protocol/test/protocol.test.ts`（多用户、邀请码、配额与管理员契约）
  - `packages/core/test/auth-and-quota.test.ts`（邀请码消费、密码校验、每日配额原子扣减与越权拦截）
  - `packages/adapters/test/control-db.test.ts`（`control.db` 迁移、外键约束与 `ScryptPasswordHasher` 恒定时间校验）
- **后端 E2E 测试：**
  - `tests/e2e/multi-user-isolation.test.ts`（`E2E-MULTI-USER-ISOLATION`）
  - `tests/e2e/invite-auth-quota.test.ts`（`E2E-INVITE-AUTH-QUOTA`）
  - `tests/e2e/admin-ops.test.ts`（`E2E-ADMIN-OPS`）
  - 既有全部核心闭环 E2E（入库、推荐、确认门禁、多轮上下文、压缩、过敏原拦截、脱敏边界、原图清理、离线夹具）迁移适配后 100% 全绿

## 完成标准（Done criteria）

- [x] 单机免登录模式与 `--lan` 口令代码（`lan-auth.ts`、`LanAuthGate.tsx`、`start:lan`）已彻底移除
- [x] `control.db`、`TenantRuntimePool`、邀请码注册、滑窗限流、共享 Key + 每日配额（可选 BYOK）与 `/api/v1/admin/*` 全部落地
- [x] 依赖边界检查确认 `packages/core/src/auth` 零 HTTP/SQLite 依赖，且普通用户接口、日志与审计库零泄露管理员共享 Key 或明文密码/会话 Token
- [x] `node scripts/check-deps.mjs`、`node scripts/typecheck-all.mjs`、`.\node_modules\.bin\vitest run` 与 `vite build` 全部实际运行通过
- [x] 已同步更新 [04-delivery.md](../spec/04-delivery.md) E2E 场景表与 [README.md](README.md)（Plan 006 状态 `DONE`）

## STOP 条件

- 发现 `TenantRuntimePool` 在 Windows 下频繁关闭/重开 SQLite 文件触发文件锁冲突且两次排障无法解决（立即停下汇报）。
- 移除 `--lan` 后导致既有 `E2E-WEB-CORE-FLOW` 浏览器脚本出现需大幅重写前端的范围膨胀（注：Plan 006 聚焦 M4 后端内核与最小前端登录编译兼容，完整浏览器多用户 Playwright E2E 在紧随其后的 M5 Plan 007 统一重构）。
- 同一项检查在尝试修复两次后依然失败。

## 维护备注（Maintenance notes）

- `packages/adapters` 内若新增 `src/security/`（`ScryptPasswordHasher`），需在 [check-deps.mjs](../../scripts/check-deps.mjs) 的 `adapterPeers` 中补充 `"security"` 以保持同级适配器互不依赖的红线。
- Plan 006 完成后紧接着起草 **M5 Plan 007**：落地完整终端用户登录/邀请码自助注册页面、个人配额展示条、管理员轻运维 Web 后台、PWA `manifest.json`、浏览器多用户 E2E（`E2E-WEB-MULTI-USER-FLOW` + 更新 `E2E-WEB-CORE-FLOW`）以及 MiniPC + Cloudflare Tunnel 完整部署运维文档。
