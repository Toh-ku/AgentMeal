# Plan 003: 搭建响应式 Web 前端（对话推荐、库存小票核对、画像与模型设置）

> **执行者须知：** 严格按步骤顺序执行本计划。每完成一步都必须运行对应的 **Verify** 命令并比对预期结果。一旦触发任何 **STOP 条件**，立即停下并向维护者汇报，不要擅自发挥。全部完成后，在 [README.md](README.md) 更新本计划状态。

> **漂移检查（Drift check，执行前必跑）：** `git diff --stat 92f0cf0..HEAD -- docs/spec/ docs/adr/ packages/protocol/ apps/server/`。
> 如果基线规范、`packages/protocol` 契约或 `apps/server` API 端点在本计划起草后发生破坏性变更，立即 **STOP**。

## 基本信息

- 里程碑：M2
- 规模：L
- 风险：MEDIUM
- 依赖：[Plan 001](001-workspace-protocol-sqlite-and-intake-core.md)（DONE）、[Plan 002](002-pi-sdk-agent-context-and-pending-action-gate.md)（DONE）
- 规划基准：`92f0cf0`, 2026-12-06

## 为什么做这件事

M1 已完整打通后端存储、小票 VLM 解析入库、Pi SDK Agent Loop、四层上下文管理与 `PendingAction` 门禁，但目前仅能通过 API 或脚本交互。完成后，用户可在桌面或手机浏览器直接打开 AgentMeal Web 界面，完整体验三大核心场景：
1. **今天吃什么（对话主界面）：** SSE 流式对话、可展开的 Tool 调用轨迹、顶部可一键清除的当餐 `WorkingContext` 约束标签栏、以及 `PendingAction` 确认卡片；
2. **食材库存与小票核对：** 临期/过期高亮分组、手动增删改查、一键拍照/上传小票或订单截图进入草稿勾选与微调确认流；
3. **我的画像、餐史与模型设置：** 管理过敏原（红线警示）、忌口、厨具与常备调料、查阅近期餐史，并安全配置 DeepSeek `chatModel` / `visionModel`（绝不在浏览器存储或回显明文 API Key）。

同时 `apps/server` 将支持单进程托管 `apps/web/dist` 静态产物，为一键本地运行铺路。

本计划实现 [01-product.md](../spec/01-product.md)（G1–G4 与产品原则）、[02-architecture.md](../spec/02-architecture.md)（`apps/web` 与单进程托管架构）、[03-security.md](../spec/03-security.md)（前端零明文密钥边界）与 [05-agent-context.md](../spec/05-agent-context.md)（工作记忆标签与组合确认卡片体验）。

## 当前状态

- `main`（`92f0cf0`）已合并 M0 + M1 全部产出：18 个测试文件 / 44 条用例全绿，DeepSeek `deepseek-chat` + `deepseek-flash`（`reasoning_effort: "low"`）真机冒烟已通过。
- `apps/server` 已暴露全部核心 `/api/v1/*` 端点（`health`、`intake-drafts/*`、`inventory`、`profile`、`meal-logs`、`conversations/*`、`working-context`、`pending-actions/:id/decision`、`settings/provider`），但尚未托管静态前端构建产物。
- `apps/web/` 目录尚未创建。

## 范围边界

**范围内（In scope）：**

- 初始化 `apps/web`（React + Vite + TypeScript `strict: true` + Tailwind CSS + 图标库），配置开发期 `/api` 代理至 `127.0.0.1:3000`；
- 扩展 `scripts/check-deps.mjs` 强制校验 `apps/web` 仅允许依赖 `@agent-meal/protocol`（严禁导入 `@agent-meal/core`、`@agent-meal/adapters`、`@agent-meal/server`），并将 `apps/web/tsconfig.json` 纳入 `scripts/typecheck-all.mjs`；
- 在 `apps/server` 补充静态前端托管支持（存在 `apps/web/dist` 时服务静态文件与 SPA fallback，不干扰 `/api/v1/*`）；
- 实现类型安全的 HTTP + POST SSE 客户端 (`apps/web/src/lib/api.ts`) 及 SSE 解析单元测试；
- 实现手机/桌面自适应布局与三大核心视图：
  - **今天吃什么**（会话切换、SSE 流式回复、Tool 调用过程指示、可交互 `WorkingContext` 约束标签栏、`PendingAction` 批准/拒绝卡片）；
  - **食材库存**（临期/过期预警、位置/状态筛选、搜索、手动 CRUD、小票/截图上传与 `IntakeDraft` 逐条勾选微调确认弹窗）；
  - **画像与设置**（过敏原红线区、忌口/口味/人数/耗时/厨具/常备调料、近期餐史管理、DeepSeek 对话/视觉模型配置与脱敏掩码展示）。

**范围外（Out of scope）：**

- 局域网 `--lan` 模式访问口令鉴权中间件与登录态 UI（留待 Plan 004）；
- 浏览器自动化 Playwright E2E（`E2E-WEB-CORE-FLOW`）与 `Q03` Token 估算校准（留待 Plan 004）；
- 离线 PWA Service Worker、原图一键清理接口与多用户账号体系。

## 常用命令

```powershell
# 安装前端依赖（Windows 下安装/变更 pnpm 依赖按环境约定运行）
pnpm install

# 依赖边界检查、全工作区严格类型检查与全量单测/E2E
node scripts/check-deps.mjs
node scripts/typecheck-all.mjs
.\node_modules\.bin\vitest run

# 构建前端静态产物
.\node_modules\.bin\vite build apps/web
```

## 实施步骤

### Step 1: 初始化 `apps/web` 工作区、构建链、依赖边界与 `apps/server` 静态托管

1. 创建 `apps/web/package.json`（`react`、`react-dom`、`lucide-react`、`@agent-meal/protocol`，devDependencies 含 `vite`、`@vitejs/plugin-react`、`tailwindcss`、`@tailwindcss/vite`、`@types/react`、`@types/react-dom`）、`apps/web/tsconfig.json`（继承 `tsconfig.base.json`，`jsx: "react-jsx"`）、`apps/web/vite.config.ts`（开发代理 `/api` → `http://127.0.0.1:3000`）、`apps/web/index.html` 与基础入口文件。
2. 更新 `scripts/check-deps.mjs` 增加 `apps/web` 依赖边界检查（禁止依赖或导入 `@agent-meal/core`、`@agent-meal/adapters`、`@agent-meal/server`）；更新 `scripts/typecheck-all.mjs` 纳入 `apps/web/tsconfig.json`；在根 `package.json` 补充 `dev:server`、`dev:web`、`build:web` 脚本。
3. 在 `apps/server/src/app.ts` 补充可选 `webDistDir` 静态资源托管（仅处理非 `/api/*` 路径，静态文件存在则返回对应 MIME 文件，否则回退 `index.html`；严格路径归一化防目录穿越），并补充 1 条服务端静态托管安全单测/集成测试。

**Verify:** `node scripts/check-deps.mjs`、`node scripts/typecheck-all.mjs` 与 `apps/web` 生产构建 → 全部退出码 `0`。

### Step 2: 实现类型安全 API 客户端与 POST SSE 流式解析器

1. 创建 `apps/web/src/lib/sse.ts`：纯函数增量解析 `text/event-stream` 分块数据，支持跨 chunk 边界拼接、按 `AgentSseEventSchema`（或安全 JSON 解析）产出结构化 `AgentSseEvent`。
2. 创建 `apps/web/src/lib/api.ts`：封装全部 `/api/v1/*` 接口（`health`、`inventory`、`intake-drafts`、`profile`、`meal-logs`、`conversations`、`working-context`、`pending-actions`、`settings/provider`），统一将非 2xx 响应映射为带 `code`/`message`/`retryable` 的 `ApiClientError`；前端严禁将 API Key 写入 `localStorage` 或 `sessionStorage`。
3. 编写单元测试 `apps/web/test/sse.test.ts`（验证分片 JSON、中文多字节切分、多事件连发与 `error`/`done` 终止事件）。

**Verify:** `.\node_modules\.bin\vitest run apps/web/test/sse.test.ts` 与 `node scripts/typecheck-all.mjs` → 全部通过。

### Step 3: 实现「今天吃什么（对话主界面）」与响应式壳层

1. 构建简洁温暖、面向日常厨房场景的响应式应用壳层（桌面左侧固定导航栏 + 手机底部三标签栏：「今天吃什么」「食材库存」「画像与设置」），明确展示服务连接与模型配置提示。
2. 实现对话视图（`apps/web/src/views/ChatView.tsx` 及子组件）：
   - 会话切换侧栏/顶部选择器 + 新建会话按钮；
   - 顶部 **WorkingContext 约束标签栏**：直观呈现餐次、人数、耗时上限、想吃方向、临时排除项与已拒绝候选，支持点击单个标签上的 `×` 实时调用 `PATCH /working-context` 移除过时约束，以及一键清空；
   - 流式消息区：实时渲染 `text_delta`、展示进行中与已完成的 Tool 调用徽章（如「查询临期食材」「搜索库存」「更新当餐约束」），并清晰高亮安全警告；
   - **PendingAction 待确认动作卡片**：区分 `inventory_consume`、`meal_log_record`、`profile_update` 展示中文摘要明细，提供「确认生效」与「取消」按钮，确认后展示实时生效状态与结果反馈。

**Verify:** `node scripts/typecheck-all.mjs` 与 `apps/web` 构建 → 零报错。

### Step 4: 实现「食材库存」视图与小票/订单截图草稿核对流

1. 实现库存视图（`apps/web/src/views/InventoryView.tsx`）：
   - 顶部临期/已过期统计与优先提示卡片（按 `expiresAt` 计算剩余天数，清晰区分已过期红标与 3 天内临期橙标）；
   - 按存储位置（全部/冷藏/冷冻/常温）、状态筛选及关键词搜索；
   - 手动新增食材弹窗与列表行内快捷编辑数量/状态/保质期及删除；
2. 实现小票/订单截图核对弹窗（`apps/web/src/components/ReceiptIntakeModal.tsx`）：
   - 支持来源切换（超市小票 / App 订单截图）与图片上传（移动端支持调用相机/相册）；
   - 展示解析中加载态；解析失败时展示后端可读错误提示、重试按钮与「转手动录入」入口；
   - 解析成功后展示疑似重复小票警告（`duplicateOfDraftId`）、按勾选框区分食品/非食品条目，允许逐条修改名称、数量、单位、存储位置与保质期，点击「确认入库」提交 `POST /api/v1/intake-drafts/:id/confirm` 并刷新库存列表。

**Verify:** `node scripts/typecheck-all.mjs` 与 `apps/web` 构建 → 零报错。

### Step 5: 实现「我的画像、餐史与模型设置」视图 + 端到端联调与本地验证

1. 实现画像与设置视图（`apps/web/src/views/ProfileSettingsView.tsx`）：
   - **过敏原红线区**（醒目视觉提示 + 标签式增删）、忌口、口味偏好、默认人数、默认烹饪耗时上限、可用厨具与常备调料开关管理；
   - **近期餐史管理**：展示近 14 天 `MealLog`，支持手动补录一餐与撤销删除；
   - **模型 Provider 设置卡片**：默认 DeepSeek，支持独立配置 `chatModel`（默认 `deepseek-chat`）与 `visionModel`（默认 `deepseek-flash`），可选折叠展开独立视觉 Provider 覆盖；API Key 输入框仅做只写提交，界面仅展示后端返回的 `apiKeyMasked` 掩码与配置状态。
2. 全量验证：
   - 运行 `node scripts/check-deps.mjs`、`node scripts/typecheck-all.mjs`、`.\node_modules\.bin\vitest run` 与前端生产构建；
   - 启动 `apps/server` 托管真实 `apps/web/dist`，在本地探活验证 `/api/v1/health` 与 `/` HTML 入口均正常返回，且更新 [README.md](README.md) 计划状态。

**Verify:** `node scripts/check-deps.mjs`、`node scripts/typecheck-all.mjs`、`.\node_modules\.bin\vitest run` 与 `apps/web` 生产构建 → 100% 通过，且单进程服务可同时访问首页与 API。

## 测试计划

- **单元测试：**
  - `apps/web/test/sse.test.ts`（POST SSE 增量分块、跨 chunk JSON、中文多字节、`tool_start`/`pending_action_created`/`done`/`error` 解析）
  - `apps/server/test/static-hosting.test.ts`（托管 `apps/web/dist` 首页、静态资源、SPA fallback、不拦截 `/api/v1/*` 与防目录穿越拦截）
- **既有全量回归：**
  - 全部 18 个现有测试文件（44 条单测/契约/E2E）继续 100% 通过。
- **手工走查（桌面 + 移动端视口）：**
  - 在 Plan 003 收尾通过构建产物验证页面加载与接口联调；完整浏览器自动化 `E2E-WEB-CORE-FLOW` 在 Plan 004 落地。

## 完成标准（Done criteria）

- [ ] `node scripts/check-deps.mjs`（含 `apps/web` 边界检查）、`node scripts/typecheck-all.mjs`（含 `apps/web`）与 `.\node_modules\.bin\vitest run` 全部实际运行并通过
- [ ] `apps/web` 生产构建成功生成 `apps/web/dist`，且 `apps/server` 单进程可正常托管前端与 `/api/v1/*`
- [ ] 前端代码经静态检查确认无任何 `localStorage`/`sessionStorage` 存储 API Key 行为
- [ ] 已在 [README.md](README.md) 将本计划状态更新为 `DONE`

## STOP 条件

- 发现 `apps/web` 需求被迫修改 `packages/protocol` 已冻结核心语义或破坏 M1 后端测试（需停下确认）。
- Windows 环境下前端构建工具（Vite / Tailwind）出现无法通过常规配置解决的依赖或权限故障。
- 同一项检查在尝试修复两次后依然失败。

## 维护备注（Maintenance notes）

- 前端优先使用清晰简洁的中文厨房/饮食决策视觉风格，避免冗余装饰；移动端交互确保按钮触控区 >= 40px、输入框不遮挡关键操作。
- 本计划完成后，紧接着起草 Plan 004：补齐 `--lan` 局域网访问口令鉴权、关闭 `Q03`（Token 估算校准）与落地浏览器自动化 `E2E-WEB-CORE-FLOW`，完成 M2 全部退出标准。
