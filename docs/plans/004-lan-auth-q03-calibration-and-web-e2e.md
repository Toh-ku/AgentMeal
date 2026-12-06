# Plan 004: 补齐局域网口令鉴权、关闭 Q03 Token 校准并落地浏览器 E2E（完成 M2）

> **执行者须知：** 严格按步骤顺序执行本计划。每完成一步都必须运行对应的 **Verify** 命令并比对预期结果。一旦触发任何 **STOP 条件**，立即停下并向维护者汇报，不要擅自发挥。全部完成后，在 [README.md](README.md) 更新本计划状态。

> **漂移检查（Drift check，执行前必跑）：** `git diff --stat f3be278..HEAD -- docs/spec/ docs/adr/ packages/protocol/ packages/core/src/context/ apps/server/ apps/web/`。
> 如果相关规范、核心契约、上下文估算器或前后端入口在本计划起草后发生破坏性变更，立即 **STOP**。

## 基本信息

- 里程碑：M2（本计划完成后达到 M2 全部退出标准）
- 规模：M
- 风险：MEDIUM
- 依赖：[Plan 003](003-responsive-web-ui-for-chat-inventory-and-intake.md)（DONE）、[Q03](../spec/open-questions.md)（Open）
- 规划基准：`f3be278`, 2026-12-06

## 为什么做这件事

M2 的 Web 主体界面（对话、库存、小票核对、画像与 DeepSeek 设置）已在 Plan 003 落地并通过手工浏览器验收，但距离 [04-delivery.md](../spec/04-delivery.md) 的 M2 退出标准还差三块关键拼图：

1. **安全边界补齐（`--lan` 可选口令鉴权）：** 实现 [03-security.md](../spec/03-security.md) 定义的局域网模式——默认仅监听 `127.0.0.1`；显式开启 `--lan` 监听 `0.0.0.0` 时强制校验访问口令（支持 Bearer Token 与 `HttpOnly` Cookie），严禁无口令裸奔监听局域网，且前端不持久化明文口令。
2. **关闭最后一个未决问题 `Q03`：** 实测校准 [token-estimator.ts](../../packages/core/src/context/token-estimator.ts) 对中英文混合对话、中文食材列表与 JSON Tool 输出的估算误差，决定是否微调估算系数与默认压缩阈值（16 条消息 / 4,500 tokens），并附验证证据关闭 [open-questions.md](../spec/open-questions.md) 中的 `Q03`。
3. **浏览器自动化回归 `E2E-WEB-CORE-FLOW`：** 落地 [04-delivery.md](../spec/04-delivery.md) 中最后一条待创建的 M2 E2E 场景（`tests/e2e/web-core-flow.spec.ts`），以确定性本地夹具驱动真实浏览器走通「小票上传核对入库 → 流式推荐与 WorkingContext 标签移除 → PendingAction 确认扣减库存」以及 `--lan` 锁屏解锁闭环。

## 当前状态

- `main`（`f3be278`，PR #2）已合并 M0 + M1 + Plan 003 全部内容：20 个测试文件 / 48 条用例全绿，`apps/web/dist` 构建零警告，单进程静态托管与浏览器手工验收已通过。
- [apps/server/src/main.ts](../../apps/server/src/main.ts) 当前固定监听 `127.0.0.1`，尚不支持 `--lan` CLI 参数、局域网口令校验与 `/api/v1/auth/*` 端点。
- [packages/core/src/context/token-estimator.ts](../../packages/core/src/context/token-estimator.ts) 使用经验公式 `Math.ceil(cjk * 1.5 + nonCjk * 0.28)`，尚无专门的校准单测与误差验证证据，`Q03` 仍为 `Open`。
- [04-delivery.md](../spec/04-delivery.md) 中 `E2E-WEB-CORE-FLOW` 仍标记为 `待创建: tests/e2e/web-core-flow.spec.ts`，仓库尚未接入 Playwright 浏览器测试。

## 范围边界

**范围内（In scope）：**

- 校准 `packages/core/src/context/token-estimator.ts`，新增 `packages/core/test/token-estimator.test.ts`，记录实测误差范围并关闭 `Q03`（如调整压缩阈值则同步更新 [05-agent-context.md](../spec/05-agent-context.md)）；
- 在 `packages/protocol` 补充鉴权视图/登录契约（`AuthStatusViewSchema`、`AuthLoginInputSchema`），在 `apps/server` 实现 `--lan` / `AGENTMEAL_LAN` 模式、强制口令启动门禁（口令长度 >= 8，支持 `AGENTMEAL_LAN_PASSPHRASE` 或自动生成强口令）、恒定时间比对（`crypto.timingSafeEqual`）、Bearer Token + `HttpOnly; SameSite=Strict` 会话 Cookie 中间件及 `/api/v1/auth/{status,login,logout}`；
- 在 `apps/server/test/lan-auth.test.ts` 补齐 `--lan` 鉴权单元与集成测试（覆盖未认证 401、错口令拒绝、Bearer 与 Cookie 登录放行、登出失效、弱口令/空口令 fail-safe 拒启、日志零明文口令）；
- 在 `apps/web` 增加局域网口令锁屏页 `LanAuthGate` 与顶栏/侧栏「锁定」按钮（仅靠 `HttpOnly` Cookie 维持会话，零 `localStorage`/`sessionStorage` 口令存储）；
- 接入 Playwright（仅用于浏览器 E2E 测试），新增确定性浏览器 E2E 用例 `tests/e2e/web-core-flow.spec.ts`（同时覆盖 `E2E-WEB-CORE-FLOW` 与 `E2E-LAN-AUTH`），并在 [04-delivery.md](../spec/04-delivery.md) 更新 E2E 场景表。

**范围外（Out of scope）：**

- 公网 HTTPS / TLS 终止、多用户账号体系与 RBAC（见 [03-security.md](../spec/03-security.md) 第 5 节）；
- 原图一键清理按钮/定时清理策略、完整 `README.md` 快速开始与离线回归打包（留待 M3 Plan 005）；
- 移动端真机 App 封装或 PWA 离线缓存。

## 常用命令

```powershell
# 安装新增开发依赖（Windows 下安装/变更 pnpm 依赖按环境约定运行）
pnpm install

# 依赖边界检查、全工作区严格类型检查与 Vitest 单测/后端 E2E
node scripts/check-deps.mjs
node scripts/typecheck-all.mjs
.\node_modules\.bin\vitest run

# 构建前端静态产物并运行 Playwright 浏览器 E2E
.\apps\web\node_modules\.bin\vite build apps/web
.\node_modules\.bin\playwright test
```

## 实施步骤

### Step 1: 校准 Token 估算器、补充单测并关闭 `Q03`

1. 使用覆盖四类真实场景的样本语料（纯中文食材库存列表、中英文混合多轮对话、JSON Tool 返回载荷、长对话窗口）评估当前 `estimateTokens` 公式（对比主流中文/英文混合 BPE 参考分词规律与安全上界误差）；如存在明显低估（尤其是 JSON 标点/数字/短英文键名）则校准 [token-estimator.ts](../../packages/core/src/context/token-estimator.ts) 系数，确保对中文与 JSON 载荷偏向轻微保守（避免超窗）且误差控制在可接受区间内。
2. 新增 `packages/core/test/token-estimator.test.ts`：覆盖空文本、纯中文食材表、纯英文、中英混合对话、JSON Tool 载荷与消息数组预算估算，验证单调性、边界安全与默认压缩阈值（16 条消息 / 4,500 tokens）下的触发一致性。
3. 将实测样本、误差数据与结论回填关闭 [open-questions.md](../spec/open-questions.md) 中的 `Q03`；若调整了压缩阈值或公式说明，同步更新 [05-agent-context.md](../spec/05-agent-context.md)。

**Verify:** `.\node_modules\.bin\vitest run packages/core/test/token-estimator.test.ts packages/core/test/context-compactor.test.ts packages/core/test/context-assembler.test.ts` 与 `node scripts/typecheck-all.mjs` → 全部通过。

### Step 2: 实现 `--lan` 局域网可选口令鉴权（协议契约 + 服务端中间件 + 集成测试）

1. 在 [packages/protocol/src/api.ts](../../packages/protocol/src/api.ts) 新增 `AuthStatusViewSchema`（`{ lanMode: boolean; authRequired: boolean; authenticated: boolean }`）与 `AuthLoginInputSchema`（`{ passphrase: z.string().min(1).max(200) }`），并同步更新 `packages/protocol/test/protocol.test.ts`。
2. 在 [apps/server/src/app.ts](../../apps/server/src/app.ts) 扩展 `CreateServerAppOptions` 增加可选 `lanAuth?: { enabled: boolean; passphrase: string }`：
   - **Fail-safe 启动校验：** 当 `lanAuth.enabled === true` 时，口令去空白后长度必须 >= 8，否则直接抛出明确错误拒绝启动；
   - **鉴权中间件：** 开启 `lanAuth` 时，除 `/api/v1/health` 与 `/api/v1/auth/*` 外，所有 `/api/v1/*` 请求必须携带有效 `Authorization: Bearer <passphrase>` 或有效 `HttpOnly; SameSite=Strict` 会话 Cookie（使用 `crypto.timingSafeEqual` 比对口令与 HMAC-SHA256 签名会话 Token）；未通过返回统一 `401 UNAUTHORIZED`；
   - **鉴权端点：** 暴露 `GET /api/v1/auth/status`、`POST /api/v1/auth/login`（校验口令后签发 `HttpOnly; SameSite=Strict; Path=/` Cookie 并记录脱敏审计事件）、`POST /api/v1/auth/logout`（清除 Cookie）；
   - **日志与脱敏：** 口令原文绝不写入 `server.log` 或 `audit_events`。
3. 更新 [apps/server/src/main.ts](../../apps/server/src/main.ts)：支持 `--lan` CLI 参数或 `AGENTMEAL_LAN=1` 环境变量，开启时绑定 `0.0.0.0` 并读取 `AGENTMEAL_LAN_PASSPHRASE`（未显式提供时自动生成 16 字节随机口令并仅在启动终端输出一次，不落文件日志）；未开启时继续严格绑定 `127.0.0.1`。
4. 新增 `apps/server/test/lan-auth.test.ts` 覆盖默认本机免鉴权、`--lan` 弱口令拒启、未认证 401、错口令 401、Bearer Token 与 HttpOnly Cookie 登录放行、登出失效及审计日志零明文口令。

**Verify:** `.\node_modules\.bin\vitest run apps/server/test/lan-auth.test.ts packages/protocol/test/protocol.test.ts` 与 `node scripts/typecheck-all.mjs` → 全部通过。

### Step 3: 实现前端局域网口令锁屏页与锁定交互

1. 在 [apps/web/src/lib/api.ts](../../apps/web/src/lib/api.ts) 补充 `getAuthStatus()`、`loginWithPassphrase(passphrase)`、`logout()`，并确保所有同源请求带上 `credentials: "same-origin"`；统一识别 `401 UNAUTHORIZED` 回调触发重新认证，严禁将口令存入 `localStorage` 或 `sessionStorage`。
2. 新增 `apps/web/src/components/LanAuthGate.tsx`：简洁清晰的局域网口令解锁表单，展示安全提示与错误反馈，提交成功后通过服务端下发的 `HttpOnly` Cookie 进入应用。
3. 更新 [apps/web/src/App.tsx](../../apps/web/src/App.tsx)：初始化先检查 `/api/v1/auth/status`，当 `authRequired && !authenticated` 时展示 `LanAuthGate`；已登录且处于 `lanMode` 时在桌面侧栏与移动端顶栏提供「锁定」按钮调用 `POST /api/v1/auth/logout`。

**Verify:** `node scripts/check-deps.mjs`、零浏览器存储静态检查、`node scripts/typecheck-all.mjs` 与 `.\apps\web\node_modules\.bin\vite build apps/web` → 全部通过。

### Step 4: 落地 Playwright 浏览器自动化 E2E 并完成 M2 退出验收

1. 安装 `@playwright/test` 开发依赖（根 `package.json` 补充 `test:e2e:web` 脚本）并创建 `playwright.config.ts`（配置仅匹配 `tests/e2e/*.spec.ts`，与 Vitest 的 `*.test.ts` 互不冲突；默认 headless Chromium）。
2. 新增确定性测试夹具启动脚本 `tests/e2e/helpers/web-e2e-server.ts`：启动真实 `apps/server`（挂载真实 `apps/web/dist`、临时 SQLite、`FakeVisionIntakeProvider` 与脚本化 `FakeStreamFn`，零外网依赖、支持普通模式与 `--lan` 鉴权模式双端口/实例）。
3. 编写 `tests/e2e/web-core-flow.spec.ts`：
   - **`E2E-WEB-CORE-FLOW`：** 浏览器打开 Web UI → 进入「食材库存」上传测试图片触发小票核对弹窗 → 取消勾选 1 条非食品、修改 1 条数量并点击「确认入库」→ 验证库存列表更新 → 切至「今天吃什么」发送推荐请求 → 验证流式回复、Tool 徽章与 `WorkingContext` 约束标签（点击标签 `×` 移除并验证刷新后保持）→ 发送采纳请求生成 `PendingAction` 卡片 → 确认前库存未变 → 点击「确认生效」→ 切回库存页确认扣减已生效；
   - **`E2E-LAN-AUTH`：** 启动带 `--lan` 口令的实例 → 浏览器打开直接显示锁屏口令页 → 输入错误口令提示失败 → 输入正确口令解锁进入主界面 → 点击「锁定」返回锁屏页。
4. 同步更新 [04-delivery.md](../spec/04-delivery.md) 中的 E2E 场景表（`E2E-WEB-CORE-FLOW` 路径去 `待创建:`，新增 `E2E-LAN-AUTH` 行），并在全量验证通过后将 [README.md](README.md) 中 Plan 004 状态更新为 `DONE`。

**Verify:** `node scripts/check-deps.mjs`、`node scripts/typecheck-all.mjs`、`.\node_modules\.bin\vitest run`、`.\apps\web\node_modules\.bin\vite build apps/web` 与 `.\node_modules\.bin\playwright test` → 全部通过。

## 测试计划

- **单元测试：**
  - `packages/core/test/token-estimator.test.ts`（中英文混合、中文食材列表、JSON Tool 载荷、边界与压缩阈值校准）
  - `apps/server/test/lan-auth.test.ts`（`--lan` 强制口令门禁、Bearer / HttpOnly Cookie 鉴权、登出、防时序比对与零明文日志）
  - `packages/protocol/test/protocol.test.ts`（新增 `AuthStatusViewSchema` / `AuthLoginInputSchema` 契约单测）
- **浏览器自动化 E2E：**
  - `tests/e2e/web-core-flow.spec.ts`（`E2E-WEB-CORE-FLOW` 与 `E2E-LAN-AUTH`）
- **既有全量回归：**
  - 既有全部 20 个 Vitest 测试文件（48 条用例）继续 100% 通过。

## 完成标准（Done criteria）

- [x] `Q03` 已附实测校准数据与测试路径在 [open-questions.md](../spec/open-questions.md) 中关闭（4 个未决问题全部 Closed）
- [x] `--lan` 局域网口令模式经 `apps/server/test/lan-auth.test.ts` 与前端锁屏流验证通过，且静态检查确认无浏览器明文口令/Key 存储、无日志口令泄露
- [x] `E2E-WEB-CORE-FLOW` 与 `E2E-LAN-AUTH` 在真实 Chromium 浏览器下通过 Playwright 自动化验证
- [x] `node scripts/check-deps.mjs`、`node scripts/typecheck-all.mjs`、`.\node_modules\.bin\vitest run`、`vite build` 与 `playwright test` 全部实际运行并通过
- [x] 已同步更新 [04-delivery.md](../spec/04-delivery.md) E2E 表与 [README.md](README.md)（Plan 004 状态 `DONE`）

## STOP 条件

- Windows 环境下 Playwright Chromium 安装或沙箱内浏览器启动受阻且两次排障无法解决（立即汇报，与维护者确认运行方式或浏览器路径）。
- 校准 `Q03` 发现默认压缩阈值（16 条 / 4,500 tokens）需要大幅变更并影响既有 `E2E-CONTEXT-COMPACTION` 语义（先同步规范再继续）。
- 同一项检查在尝试修复两次后依然失败。

## 维护备注（Maintenance notes）

- 为避免与 Vitest 测试匹配规则（`tests/**/*.test.ts`）冲突，Playwright 浏览器测试统一使用 `.spec.ts` 后缀（`tests/e2e/web-core-flow.spec.ts`），并在 `vitest.config.ts` 保持仅包含 `*.test.ts`。
- 本计划完成后即达成 **M2** 全部退出标准；下一阶段进入 **M3（发布就绪）**：原图一键清理/策略清理、日志轮转验证、一键启动脚本与完整 `README.md` 5 分钟干净环境实测。
