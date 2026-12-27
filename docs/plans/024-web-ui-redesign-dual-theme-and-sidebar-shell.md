# Plan 024: 全量重设计 Web UI 交互布局与浅色/深色双主题系统

> **执行者须知：** 本计划仅涉及 `apps/web` 表现层、交互层、前端单元测试与规范文档，不改动 `packages/*`、`apps/server` 及后端 API 契约。

## 基本信息

- 里程碑：M12 演进（v1.0.9 Web UI 体验与双主题重构）
- 规模：L
- 风险：LOW
- 依赖：ADR 0007, ADR 0028, ADR 0050, ADR 0051
- 规划基准：`c30e346`, 2026-12-27

## 为什么做这件事

在保留 ChatGPT 极简视觉审美与移动优先红线的基础上，全面升级 `apps/web` 的视觉一致性、深色模式支持、信息层级与高频交互体验：

- 补齐跟随系统 / 浅色 / 深色三态主题与 CSP 兼容首帧防闪白机制；
- 将历史对话直接提升至可折叠桌面侧栏与移动端滑出抽屉，消除侧栏留白并缩短多会话切换路径；
- 优化对话阅读（智能吸底 + 回底按钮 + 回复复制 + 输入法防误触）、库存筛选与临期分组、小票三步识别流、双栏设置页、管理后台 KPI 面板及操作确认卡。

本计划落地 [ADR 0050](../adr/0050-semantic-dual-theme-and-no-fouc-boot.md) 与 [ADR 0051](../adr/0051-collapsible-chat-history-sidebar-and-settings-shell.md)。

## 范围边界

**范围内（In scope）：**

- `apps/web/src/index.css`、`apps/web/index.html`、`apps/web/public/theme-init.js`、`apps/web/src/lib/theme.ts`、`apps/web/test/theme.test.ts`；
- `apps/web/src/App.tsx` 与新增通用组件 `ThemeToggle.tsx`、`SidebarConversations.tsx`；
- `apps/web/src/views/` 全部视图（`ChatView.tsx`、`InventoryView.tsx`、`ProfileSettingsView.tsx`、`AdminView.tsx`）；
- `apps/web/src/components/` 全部组件（`AuthGate.tsx`、`WorkingContextBar.tsx`、`ToolActivityBar.tsx`、`MarkdownMessage.tsx`、`PendingActionCard.tsx`、`OnboardingGuide.tsx`、`ReceiptIntakeModal.tsx`、`ManualInventoryModal.tsx`、`MobileSectionNav.tsx`）；
- 同步更新 `docs/adr/0050–0051`、`docs/adr/README.md`、`docs/plans/README.md`、`docs/spec/00-baseline.md`、`docs/spec/01-product.md`、`docs/spec/04-delivery.md`。

**范围外（Out of scope）：**

- 不改动 `packages/protocol`、`packages/core`、`packages/adapters` 或任何服务端路由与数据库 Schema；
- 不新增第三方 UI 组件库依赖。

## 分步计划

1. **双主题语义 Token 与表面层级底座**：重构 `apps/web/src/index.css`（4 级表面层级 + 柔和选中态 `chip-active-*` + 无边框输入台 `.composer-shell`），新增 `apps/web/src/lib/theme.ts`、`apps/web/public/theme-init.js`、`apps/web/test/theme.test.ts` 与 `apps/web/test/format.test.ts`（中文分类全量映射 + 按单位智能步进），在 `apps/web/index.html` 外链首帧脚本。
2. **可折叠侧栏外壳、单顶栏移动端与对话体验升级**：新增 `ThemeToggle.tsx` 与 `SidebarConversations.tsx`，重构 `App.tsx`（合并手机端唯一 48px 顶栏、去除常驻连接心跳、退出/主题收口进抽屉底部）、`ChatView.tsx`（真实冰箱临期动态欢迎页、原地小票上传弹窗、单行不掉行约束条、回复复制与防误触）、`WorkingContextBar.tsx`、`ToolActivityBar.tsx`、`MarkdownMessage.tsx`、`PendingActionCard.tsx` 与 `OnboardingGuide.tsx`。
3. **全站业务视图重构**：重构 `InventoryView.tsx`（精简筛选条、桌面双列卡片网格与新鲜度色条、按单位智能扣减与点击数量就地编辑、移动端防遮挡留白）、`ProfileSettingsView.tsx`（取消三栏嵌套、单栏阅读流 + 吸顶分区快跳 + 饮食画像防抖自动保存）、`AdminView.tsx`（表面 KPI 卡 + 干净用户行与按需展开调额）、`AuthGate.tsx` 与 `MobileSectionNav.tsx`，并同步更新 `tests/e2e/web-*.spec.ts` 中少量文案与调额交互断言。
4. **静态检查、构建、单元测试与多视口浅/深色视觉走查**：运行全仓 `typecheck`、依赖边界检查、`check-docs`、`vite build`、前端单元测试与无头浏览器桌面/移动端浅色与深色截图核验。
