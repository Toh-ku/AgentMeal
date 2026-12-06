# Plan 007: 实现免部署终端 PWA、管理员轻运维后台与 Cloudflare Tunnel 部署指南（完成 M5）

> **执行者须知：** 严格按步骤顺序执行本计划。每完成一步都必须运行对应的 **Verify** 命令并比对预期结果。一旦触发任何 **STOP 条件**，立即停下并向维护者汇报，不要擅自发挥。全部完成后，在 [README.md](README.md) 更新本计划状态。

> **漂移检查（Drift check，执行前必跑）：** `git diff --stat acaf1fa..HEAD -- docs/spec/ packages/protocol/ apps/server/ apps/web/`。
> 如果基线 `0.2.0`、`packages/protocol` 契约或 `/api/v1/auth/*`、`/api/v1/admin/*` 接口在本计划起草后发生破坏性变更，立即 **STOP**。

## 基本信息

- 里程碑：M5（终端免部署 PWA 与管理员轻运维，完成后达成 v0.2.0 全部退出标准）
- 规模：M
- 风险：LOW
- 依赖：[Plan 006](006-minipc-multi-user-control-plane-tenant-pool-and-quota.md)（DONE）、基线 `0.2.0`（Frozen）
- 规划基准：`acaf1fa`, 2026-12-06

## 为什么做这件事

M4（Plan 006）已打通 MiniPC 多用户控制面、物理分目录隔离、邀请码认证、共享配额与管理员后端 API，但前端目前仅有基础登录入口，尚未补齐面向非技术终端用户与管理员的完整产品体验。本计划完成后：

1. **免部署终端 PWA 体验：** 受邀用户点击管理员发来的注册链接（`https://<domain>/?invite=INV-...`）自动预填邀请码完成注册，手机浏览器支持一键「添加到主屏幕」（PWA `manifest.json` + 图标），在设置页直观查看当日剩余共享配额或按需填入个人 BYOK Key。
2. **管理员轻运维 Web 后台：** 管理员登录后在侧栏/底栏直接进入「管理后台」，一站式完成共享 DeepSeek Key 配置、邀请码生成/一键复制注册链接/吊销、用户列表与目录磁盘占用查看、单人每日配额调整及账号启停。
3. **浏览器全链路自动化与部署文档：** 落地 `E2E-WEB-MULTI-USER-FLOW`（真实 Chromium 浏览器走通管理员初始化 → 发邀请码 → 邀请链接注册 → 共享配额入库与对话 → 管理员查看占用并禁用用户），并更新 [README.md](../../README.md) 提供可直接照抄的 **MiniPC + 自有域名 + Cloudflare Tunnel** 部署与运维指南。

本计划实现 [01-product.md](../spec/01-product.md)（`G6–G8`）、[02-architecture.md](../spec/02-architecture.md)（前端认证/配额/管理后台交互）与 [04-delivery.md](../spec/04-delivery.md)（M5 退出标准与 `E2E-WEB-MULTI-USER-FLOW`）。

## 当前状态

- `main`（`acaf1fa`，PR #6）已合入 M4 全部后端多用户内核：28 个 Vitest 测试文件（63 条用例）与 1 条 Playwright 浏览器 E2E 全绿。
- [apps/web/src/lib/api.ts](../../apps/web/src/lib/api.ts) 已封装全部 `/api/v1/auth/*` 与 `/api/v1/admin/*` 方法；[AuthGate.tsx](../../apps/web/src/components/AuthGate.tsx) 已支持初始化管理员、账密登录与手动输入邀请码注册，但尚未支持 URL `?invite=` 自动预填、个人配额卡片、PWA `manifest.json` 与管理员后台视图 `AdminView`。
- [README.md](../../README.md) 仍保留 v0.1.0 的单机/`--lan` 启动说明，尚未更新为 v0.2.0 MiniPC 多用户 + Cloudflare Tunnel 指南。

## 范围边界

**范围内（In scope）：**

- 新增 `apps/web/public/manifest.json` 与应用图标 `apps/web/public/icon.svg`，在 `apps/web/index.html` 接入 PWA 元信息；
- 增强 `AuthGate.tsx` 支持 `?invite=` URL 参数自动切换至注册页并预填邀请码（注册后清理 URL 查询串）；
- 增强 `ProfileSettingsView.tsx` 清晰呈现当前模型来源（「系统共享配额：对话 X/Y、小票 X/Y」或「个人自带 Key（BYOK）」），明确说明普通用户无需填写 API Key 即可直接使用；
- 新增 `apps/web/src/views/AdminView.tsx` 并在 `App.tsx` 为 `role === "admin"` 挂载「管理后台」入口（全局概览、共享模型 Key 配置、邀请码生成/复制链接/吊销、用户列表/磁盘占用/配额编辑/启停账号）；
- 新增 Playwright 浏览器 E2E `tests/e2e/web-multi-user.spec.ts`（覆盖 `E2E-WEB-MULTI-USER-FLOW`），更新 [04-delivery.md](../spec/04-delivery.md)；
- 更新 [README.md](../../README.md) 为 v0.2.0 MiniPC + Cloudflare Tunnel 完整自托管运维指南。

**范围外（Out of scope）：**

- Service Worker 离线缓存与后台消息推送（保持数据实时以 MiniPC 服务端为准，避免离线缓存脏库存）；
- 邮件找回密码与第三方 OAuth 登录。

## 常用命令

```powershell
# 依赖边界检查、严格类型检查与 Vitest 测试
node scripts/check-deps.mjs
node scripts/typecheck-all.mjs
.\node_modules\.bin\vitest run

# 构建前端并运行全部 Playwright 浏览器 E2E
node apps/web/node_modules/vite/bin/vite.js build apps/web
.\node_modules\.bin\playwright test
```

## 实施步骤

### Step 1: 终端 PWA 主屏支持、邀请链接自动预填与个人共享配额展示

1. 新增 `apps/web/public/icon.svg`（简洁暖橙色厨师帽矢量图标）与 `apps/web/public/manifest.json`（`name: "AgentMeal · 今天吃什么"`、`short_name: "AgentMeal"`、`display: "standalone"`、`theme_color: "#d97706"`、`background_color: "#faf8f5"`），在 [apps/web/index.html](../../apps/web/index.html) 挂载 `manifest`、`icon`、`theme-color` 与移动端 Web App 元标签。
2. 增强 [apps/web/src/components/AuthGate.tsx](../../apps/web/src/components/AuthGate.tsx)：读取 `window.location.search` 中的 `invite` 参数，若存在且非首次初始化，自动切换至「邀请码注册」标签并预填邀请码；认证成功后调用 `window.history.replaceState` 清除 URL 中的 `?invite=` 参数。
3. 增强 [apps/web/src/views/ProfileSettingsView.tsx](../../apps/web/src/views/ProfileSettingsView.tsx)：在「模型 Provider 设置」卡片内新增**配额与凭据状态面板**，展示 `providerView.quota`（共享配额模式下显示今日对话与小票识别已用/上限与 UTC 重置日，个人 Key 模式下显示「已启用个人 BYOK Key，不消耗共享配额」），并明确提示普通用户留空即可继续使用系统共享配额。

**Verify:** `node scripts/check-deps.mjs`、`node scripts/typecheck-all.mjs` 与 `node apps/web/node_modules/vite/bin/vite.js build apps/web`（确认 `apps/web/dist/manifest.json` 与 `icon.svg` 均生成）→ 全部通过。

### Step 2: 实现管理员轻运维 Web 后台（`AdminView.tsx`）

1. 新增 `apps/web/src/views/AdminView.tsx`，划分为四个清晰轻运维分区：
   - **全局状态概览：** 活跃/总用户数、有效邀请码数、全站磁盘占用、今日共享对话/小票消耗、共享 Key 配置状态；
   - **管理员共享模型 Key 配置：** 配置默认 Provider（DeepSeek）、`chatModel`、`visionModel` 与只写提交的共享 API Key（展示掩码，普通用户完全不可见）；
   - **邀请码管理：** 表单设置可用次数（`maxUses`）、有效期天数与备注生成邀请码；列表显示使用进度、过期/吊销状态，提供「复制注册链接」（`${origin}/?invite=${code}`）与「吊销」按钮；
   - **用户轻运维表：** 列出所有用户的用户名、角色、状态、独立目录磁盘占用、今日对话/小票消耗、是否使用个人 BYOK；支持快捷编辑每日对话/小票配额并保存，以及一键「禁用 / 恢复」账号（当前管理员自身按钮禁用保护）。
2. 更新 [apps/web/src/App.tsx](../../apps/web/src/App.tsx)：仅当 `authStatus.user?.role === "admin"` 时在桌面左侧栏与手机底部导航栏展示「管理后台」标签（普通用户完全不可见）。

**Verify:** `node scripts/check-deps.mjs`、`node scripts/typecheck-all.mjs` 与 `node apps/web/node_modules/vite/bin/vite.js build apps/web` → 全部通过。

### Step 3: 落地多用户浏览器自动化 E2E（`E2E-WEB-MULTI-USER-FLOW`）

1. 扩展 [tests/e2e/helpers/web-e2e-server.ts](../../tests/e2e/helpers/web-e2e-server.ts) 支持通过环境变量 `E2E_SKIP_BOOTSTRAP=1` 启动「尚未初始化管理员」的干净实例（用于测试首次浏览器创建管理员完整链路）。
2. 新增 `tests/e2e/web-multi-user.spec.ts`（`E2E-WEB-MULTI-USER-FLOW`）：
   - 浏览器打开首页 → 完成首次「初始化管理员账号」表单 → 进入主界面并可见「管理后台」入口；
   - 切至「管理后台」→ 配置共享模型 Key（`sk-admin-shared-e2e-8899`）→ 创建 1 次有效邀请码（备注 `E2E亲友`）→ 读取生成的邀请码并点击「退出」；
   - 访问 `/?invite=<CODE>` → 验证自动进入「邀请码注册」且邀请码已自动预填 → 注册普通用户 `alice_e2e` 进入主界面 → 确认无「管理后台」标签且 `/manifest.json` 返回 200；
   - 切至「画像与设置」→ 验证展示「系统共享配额」且页面完全不包含 `8899` 共享 Key 掩码；切至「食材库存」上传小票确认入库，并切至「今天吃什么」发送推荐消息 → 回到「画像与设置」确认今日共享对话与小票配额各计 `1` → 点击「退出」；
   - 管理员重新登录进入「管理后台」→ 在用户列表看到 `alice_e2e` 的非零磁盘占用与今日用量 → 点击「禁用」→ 退出后尝试用 `alice_e2e` 登录确认被拒提示「禁用」。
3. 更新 [04-delivery.md](../spec/04-delivery.md) 将 `E2E-WEB-MULTI-USER-FLOW` 的测试路径去 `待创建:` 前缀。

**Verify:** `.\node_modules\.bin\playwright test`（两条浏览器 E2E `web-core-flow.spec.ts` + `web-multi-user.spec.ts` 全部通过）与 `node scripts/typecheck-all.mjs` → 全部通过。

### Step 4: 更新 `README.md` 为 MiniPC + Cloudflare Tunnel 自托管指南并完成 M5 收尾验证

1. 更新 [README.md](../../README.md)：
   - 更新项目状态为 **v0.2.0（MiniPC 多用户自托管 + 免部署 PWA 用户端，M0–M5 全部完成）**；
   - 移除已下线的单机免登录与 `--lan` 过时说明；
   - 编写可直接落地的 **MiniPC + 自有域名 + Cloudflare Tunnel (`cloudflared`) 部署指南**（环境变量清单 `AGENTMEAL_DATA_DIR` / `AGENTMEAL_TRUST_PROXY=1` / `AGENTMEAL_ADMIN_USERNAME` / `AGENTMEAL_ADMIN_PASSWORD` / `AGENTMEAL_MODEL_API_KEY`、`cloudflared tunnel` 指向 `http://127.0.0.1:3000`、终端用户邀请链接注册与 PWA 添加到手机主屏步骤）；
   - 更新本地数据目录结构（`control.db`、`users/<userId>/`、`secrets.json`、`logs/`）与整机/单用户备份恢复、原图隐私清理指南。
2. 全量验证：运行文档链接与单 H1 校验、`node scripts/check-deps.mjs`、`node scripts/typecheck-all.mjs`、`.\node_modules\.bin\vitest run`、`node apps/web/node_modules/vite/bin/vite.js build apps/web` 与 `.\node_modules\.bin\playwright test`，随后在 [README.md](README.md) 更新 Plan 007 状态为 `DONE`。

**Verify:** 上述全量验证命令 100% 通过且退出码 `0`。

## 测试计划

- **浏览器自动化 E2E（Playwright）：**
  - `tests/e2e/web-multi-user.spec.ts`（新增 `E2E-WEB-MULTI-USER-FLOW`）
  - `tests/e2e/web-core-flow.spec.ts`（既有 `E2E-WEB-CORE-FLOW` 持续通过）
- **既有全量回归：**
  - 全部 28 个 Vitest 测试文件（63 条用例）持续 100% 通过。

## 完成标准（Done criteria）

- [ ] PWA `manifest.json` + 图标、`?invite=` 邀请链接自动预填与个人共享配额可视化全部就绪
- [ ] 管理员轻运维后台 `AdminView`（概览、共享 Key、邀请码生成/复制/吊销、用户磁盘/配额/启停）全部落地且仅管理员可见
- [ ] `E2E-WEB-MULTI-USER-FLOW` 与 `E2E-WEB-CORE-FLOW` 在真实 Chromium 浏览器下全绿通过
- [ ] [README.md](../../README.md) 已更新为 v0.2.0 MiniPC + Cloudflare Tunnel 完整部署指南且所有站内链接有效
- [ ] `check-deps`、`typecheck-all`、`vitest run`、`vite build`、`playwright test` 全部实际运行通过，且已更新 [04-delivery.md](../spec/04-delivery.md) 与 [README.md](README.md)（Plan 007 状态 `DONE`）

## STOP 条件

- 发现前端构建后的静态文件（`/manifest.json`、`/icon.svg`）无法被 `apps/server` 正确返回 MIME 类型（立即排查 `mountStaticWebDist`）。
- 同一项检查在尝试修复两次后依然失败。

## 维护备注（Maintenance notes）

- Plan 007 完成后即达成基线 `0.2.0`（M4–M5）全部退出标准，可直接部署到 MiniPC 并通过 Cloudflare Tunnel 对受邀亲友开放使用。
