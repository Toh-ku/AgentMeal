# ADR 0053: 注册接入邮箱验证码校验与可插拔邮件发送端口

- 状态：Accepted
- 日期：2027-01-01
- 影响规范：01, 02, 03, 04, 08
- 关联：[docs/spec/00-baseline.md](../spec/00-baseline.md)、[ADR 0036](0036-adopt-kafka-event-bus-and-redis-coordination.md)、[ADR 0042](0042-self-service-registration-and-declarative-admin.md)、[ADR 0048](0048-redis-session-cache-and-supersede-adr-0013.md)

## 背景（Context）

[ADR 0042](0042-self-service-registration-and-declarative-admin.md) 移除了邀请码与公网网页抢注管理员，改为开放「用户名 + 密码」自助注册并自动发放可配置初始 Token 额度（`AGENTMEAL_INITIAL_CREDITS`），同时明确将「邮箱验证」留待后续独立 ADR 演进。

随着系统对外开放注册，仅依赖 IP 滑动窗口限流存在两类实际风险：

1. **低成本批量刷号与额度滥用：** 攻击者可通过代理切换 IP 批量注册新账号，持续领取初始体验额度，缺乏真实身份锚点。
2. **缺少账号联系凭证：** 当前 `users` 表仅记录 `username`，缺少已核验的 `email` 字段，不利于后续账号治理与找回能力扩展。

同时，AgentMeal 采用无状态多副本 `apps/server` 与 Docker Compose 自托管形态，需要在**不引入新基础设施中间件**（复用现有 PostgreSQL 与 Redis）、**保留日常低延迟且不依赖发信服务的账密登录体验**、**兼容既有存量用户与声明式管理员初始化**的前提下落地邮箱验证。

## 决策（Decision）

- **保留账密登录，注册流程采用「注册前 6 位数字验证码（Pre-registration OTP）」：**
  - 新增 `POST /api/v1/auth/register/email-code` 接口：校验邮箱格式、注册开关、邮箱未占用及双维度限流/冷却后，生成密码学随机 6 位数字验证码，经 `EmailSender` 同步直发（硬超时 `8s`）并在 Redis 中以短 TTL 持久化验证挑战（默认 `10` 分钟有效、`60` 秒重发冷却、单次验证码最多 `5` 次错误尝试）。
  - `POST /api/v1/auth/register` 在开启邮箱验证时要求提交 `username`、`email`、`verificationCode` 与 `password`；预检用户名与邮箱未被占用后，通过原子校验并消费验证码，才在单事务内创建 `users` 记录（写入 `email` 与 `email_verified_at`）、发放初始 Token 额度并签发 `HttpOnly` 会话 Cookie。
- **扩展 `users` 表结构并支持「用户名或邮箱 + 密码」登录：**
  - 新增迁移 `0004_user_email_verification.sql`：为 `users` 表增加可空列 `email TEXT` 与 `email_verified_at TIMESTAMPTZ`，并建立大小写不敏感部分唯一索引 `idx_users_email_lower ON users (LOWER(email)) WHERE email IS NOT NULL`。
  - 既有存量账号与声明式管理员（`AGENTMEAL_ADMIN_USERNAME`）允许 `email IS NULL`，不破坏升级与初始化流程；`UserAccount` 与 `AdminUserSummary` 协议契约同步暴露可空的 `email` 与 `emailVerifiedAt`。
  - `POST /api/v1/auth/login` 保持账密登录，同时支持输入**用户名或已绑定邮箱**匹配账号（沿用恒定时间哑哈希校验消除账号/邮箱枚举时序侧信道）。
- **验证码状态托管于 Redis，发信抽象为独立零新增第三方依赖的端口与适配器：**
  - `packages/core` 新增 `EmailVerificationStore`（预留 `purpose` 字段，当前使用 `"register"`，便于未来平滑扩展重置密码等场景）与 `EmailSender` 两个异步端口，不引入任何邮件协议或外部驱动依赖；验证码在 Redis 中以哈希（`HMAC-SHA256`）配合原子 Lua 校验脚本存储，不存明文，依赖 TTL 自动过期，无需新增数据库表或 Cron 清理任务。
  - `packages/adapters` 新增独立同级子适配器 `email/`（纳入 `scripts/check-deps.mjs` 边界校验），基于 Node 内置 `node:net`/`node:tls` 与 `fetch` 提供 **SMTP**（支持 SMTPS 465、STARTTLS 587、`AUTH PLAIN` / `AUTH LOGIN` 与 UTF-8 MIME）与 **HTTP API（Resend）** 双适配器，零额外第三方包依赖。
  - 发码请求受跨副本 Redis IP 维度 + 邮箱维度双限流保护，且发信失败时即时向前端返回错误并回滚冷却状态；`redact()` 同步覆盖验证码与发信凭据脱敏，审计日志仅记录脱敏邮箱。
- **提供运维开关与 Fail-closed 安全门禁：**
  - 新增环境变量 `AUTH_EMAIL_VERIFICATION_ENABLED`（默认 `true`），`GET /api/v1/auth/status` 返回 `emailVerificationRequired: boolean` 驱动前端 `AuthGate` 动态呈现邮箱与验证码表单。
  - 当 `AUTH_EMAIL_VERIFICATION_ENABLED=true` 但未配置有效发信通道时，严格执行 **Fail-closed**：拒绝发码与注册并返回 `503 SERVICE_UNAVAILABLE`，绝不静默降级跳过验证。
  - 自动化集成与 Playwright E2E 测试遵循 [ADR 0041](0041-remove-fakes-and-test-against-real-containers.md)，使用轻量协议级本地 Mock SMTP / HTTP 邮件捕获服验证完整发码与注册闭环，不引入 `packages/fakes`。

## 备选方案（Alternatives）

- **取消密码改为纯无密码邮箱验证码登录（Passwordless OTP）：** 每次会话过期或换设备都强依赖发信服务可达性，一旦 SMTP 限额耗尽、延迟或进垃圾箱会直接锁死老用户，且声明式管理员需额外保留特例后门、登录入口会扩大邮件轰炸攻击面，不如保留日常零发信的账密登录并在注册环节核验邮箱。
- **注册后发送激活链接（`unverified` 账号中间态 + Magic Link）：** 需在 `users` 引入未激活状态、为用户名占坑与僵尸账号补充定时清理任务、新增激活落地页并拦截未激活态 API；且在手机 PWA 场景下点击邮件链接容易跳出 PWA 落入系统浏览器，体验与维护复杂度均高于注册前 OTP 验证码。
- **经 Outbox + Kafka + `worker-async` 异步发送验证码邮件：** 验证码属于即时交互场景，用户点击后需要立即获知发信是否成功或被退信；走异步队列会增加投递延迟、隐藏配置错误并使 `worker-async` 额外耦合发信凭据，收益不如 API 同步直发配合 8s 超时。
- **将验证码持久化到 PostgreSQL 新表：** 验证码为 10 分钟短生命周期临时态，落 PG 需额外维护建表、索引与 Cron 过期清理，而现有 Redis 已承担会话缓存、限流与幂等，天然支持原子消费与 TTL 过期。

## 后果（Consequences）

- **正面收益：** 有效抬高批量注册与薅取免费 Token 额度的门槛，为每个新注册用户建立经核验的邮箱锚点；每个用户仅注册发 1 封邮件、日常账密登录零发信依赖；无僵尸账号、无新增容器或第三方发信库，兼容存量账号与声明式管理员，并支持 SMTP / HTTP 双通道灵活部署。
- **代价与约束：** 启用邮箱验证后，公网部署必须配置可用的 SMTP 或 Resend 邮件服务凭据（`EMAIL_PROVIDER`、`EMAIL_FROM` 及对应密钥），或在离线/内网自托管时显式设置 `AUTH_EMAIL_VERIFICATION_ENABLED=false`；需同步演进 `packages/protocol`、`packages/core`、`packages/adapters`（新增 `email` 子适配器、`RedisEmailVerificationStore` 与 `0004` 迁移）、`apps/server`、`apps/web`、部署配置模板及全量测试套件。
