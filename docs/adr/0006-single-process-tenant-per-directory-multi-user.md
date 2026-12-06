# ADR 0006: 统一为 MiniPC 单进程多用户物理分目录隔离架构（移除单机与 `--lan` 模式）

- 状态：Accepted
- 日期：2026-12-06
- 关联：[00-baseline.md](../spec/00-baseline.md)、[ADR 0002](0002-local-first-web-and-ts-monorepo.md)（已取代）、[01-product.md](../spec/01-product.md)、[02-architecture.md](../spec/02-architecture.md)、[03-security.md](../spec/03-security.md)、[04-delivery.md](../spec/04-delivery.md)

## 背景（Context）

AgentMeal v0.1.0（M0–M3）完成了本地单用户与 `--lan` 局域网口令模式闭环，但终端使用者仍需自行部署。维护者决定将产品统一部署到个人 MiniPC 上，通过「自有域名 + Cloudflare Tunnel」对外提供免部署 Web/PWA 客户端，面向亲友与小规模真实用户（约 2–100 人）服务。

维护者同时明确：**不再保留单机免登录模式与 `--lan` 局域网口令模式**，避免长期维护两套认证与存储路由分支。即便是维护者个人使用，也直接以管理员账号登录自己的隔离租户目录使用。

## 决策（Decision）

- **继承既有核心技术栈（延续原 ADR 0002）：** 继续采用 TypeScript 全栈 Monorepo（Node.js >= 22 LTS、pnpm workspace、`strict: true`、`packages/protocol` / `core` / `adapters` / `fakes` + `apps/server` / `apps/web`）与内置 `node:sqlite`（WAL + 版本化迁移）+ 响应式 Web 前端。
- **统一为单一多用户运行形态（正式取代 ADR 0002 的单人免登录与 `--lan` 约定）：**
  - 彻底移除单机免登录模式、`--lan` CLI 参数、`lan-auth` 口令中间件、`LanAuthGate` 锁屏组件及 `start:lan` 脚本。
  - 所有部署形态统一启用控制面认证与多用户租户隔离；服务端始终仅绑定本机回环 `127.0.0.1:3000`，由 MiniPC 上的 `cloudflared`（Cloudflare Tunnel）接管自有域名与公网 HTTPS 终止。
- **单进程 + 每用户独立数据目录（Tenant-per-Directory）：**
  - 引入一份控制面数据库 `<DATA_DIR>/control.db`（SQLite WAL），集中管理 `users`、`sessions`、`invite_codes`、`quota_usage_daily` 与 `admin_audit_events`。
  - 每位用户独占物理目录 `<DATA_DIR>/users/<userId>/`，内部复用 v0.1.0 原生目录结构（`agentmeal.db`、`receipts/`、`secrets.json`），既有 12 张业务表与 `packages/core` 领域逻辑保持零跨租户侵入。
  - 服务端通过 `TenantRuntimePool` 按 `userId`（严格匹配 `^usr_[a-f0-9]{16}$` 防路径穿越）懒加载并 LRU 缓存活跃租户句柄（默认上限 20 个、空闲 15 分钟自动关闭 `sqlite.close()` 释放文件描述符）。
- **邀请码注册、管理员初始化与安全会话：**
  - 关闭公开无门槛注册，普通用户必须凭管理员签发的有效 `InviteCode`（含可用次数与有效期）注册。
  - 首位管理员账号通过环境变量（`AGENTMEAL_ADMIN_USERNAME` / `AGENTMEAL_ADMIN_PASSWORD`）或独立初始化命令创建；若尚未初始化任何管理员，系统在启动日志给出明确引导且拒绝普通用户注册。
  - 密码采用 Node 内置 `crypto.scrypt`（16 字节随机盐）存储，`crypto.timingSafeEqual` 校验；会话采用高熵随机 Token，服务端仅持久化其 `SHA-256` 哈希，客户端通过 `HttpOnly; SameSite=Lax` Cookie（HTTPS / 信任代理 `AGENTMEAL_TRUST_PROXY=1` 下自动附加 `Secure`）维持登录态。
  - 登录与注册入口实施按来源 IP（支持 `CF-Connecting-IP`）与用户名的内存滑动窗口限流，超限返回 `429 RATE_LIMITED`。
- **共享模型 Key + 每日配额 + 可选 BYOK 覆盖：**
  - 管理员在控制面设置共享 Provider 与 API Key（写入 `<DATA_DIR>/secrets.json`，权限 `0600`），并配置默认每日对话与小票识别配额（可按用户单独调整）。
  - 每次调用外部对话或视觉模型前，若用户已在个人目录 `secrets.json` 配置有效个人 Key，则优先走个人 Key 且**不扣减**共享配额；否则使用管理员共享 Key 并在 `control.db` 原子扣减当日配额（超限时返回可读错误，本地库存/画像/餐史仍 100% 可用）。
  - 普通用户永远无法读取管理员共享 Key 明文或掩码，仅可见「系统共享配额（今日剩余 X/Y）」或「已启用个人 Key」状态。
- **管理员轻运维与 PWA 终端体验：**
  - 提供独立管理员接口 `/api/v1/admin/*`（强校验 `role === "admin"`）与前端「管理后台」视图，覆盖邀请码生成/吊销、用户启停、配额调整、磁盘空间统计与共享 Key 配置；前端补充 PWA `manifest.json` 方便手机主屏安装。

## 备选方案（Alternatives）

- **保留单机/多用户双模式共存：** 需要在启动脚本、鉴权中间件、前端入口、设置页与测试夹具中长期维护两套完全不同的路径，容易产生安全边界遗漏；在确定全面转向 MiniPC 托管用户端后，统一单一模式更简洁可靠。
- **单库全表加 `user_id` 逻辑隔离：** 需重写全部 12 张表与所有查询，任何一处漏写 `WHERE user_id = ?` 都可能导致跨用户过敏原/小票串号风险。
- **每用户独立容器/进程 + 反向代理编排：** MiniPC 内存随用户数线性膨胀且进程/端口编排运维复杂。

## 后果（Consequences）

- **正面收益：** 架构单一清晰，零双模式分叉；物理分库从根源杜绝跨用户数据与过敏原串号；单用户导出/备份/删号只需操作单个目录；既有 v0.1.0 核心业务代码几乎零返工；单进程内存占用低，非常适合 MiniPC 长期运行。
- **代价与约束：** 需在 M4 迁移中移除 v0.1.0 的 `--lan` 相关代码与测试，并将现有单机 E2E 测试夹具统一适配为带认证会话的租户测试辅助函数；统计全局磁盘占用需遍历用户目录；该架构定位于单机 MiniPC（约 2–100 活跃用户），不追求多节点水平扩展。
