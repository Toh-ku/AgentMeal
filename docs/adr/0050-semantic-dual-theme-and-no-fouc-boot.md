# ADR 0050: 语义双主题 Token 体系、三态深色模式与 CSP 兼容首帧防闪白

- 状态：Accepted
- 日期：2026-12-27
- 影响规范：01, 04
- 关联：[docs/spec/00-baseline.md](../spec/00-baseline.md)、[ADR 0007](0007-chatgpt-inspired-mobile-first-web-ui-system.md)

## 背景（Context）

[ADR 0007](0007-chatgpt-inspired-mobile-first-web-ui-system.md) 建立了浅色单主题语义 Token，但随着夜间与桌面长时使用增加，前端缺少深色模式，且部分视图仍散落 `text-white`、`bg-black/10`、`rgba(...)` 等假定浅色底的硬编码样式。同时，后端与边缘层启用了 `script-src 'self'` 的 CSP 策略，首帧主题初始化不能采用内联 `<script>`。

## 决策（Decision）

- **单套语义 Token 驱动浅色/深色双主题：** 在 `apps/web/src/index.css` 中扩展 `elevated`、`sidebar`、`on-ink` 与投影语义 Token，通过 `<html class="dark">` 覆写同名变量；业务组件统一使用语义 Token（`bg-ink` 配套 `text-on-ink`），禁止在视图中硬编码色板或大面积编写 `dark:` 分支。
- **三态主题偏好本地持久化与跨组件同步：** 在 `apps/web/src/lib/theme.ts` 提供 `system`（默认跟随系统）/ `light` / `dark` 三态偏好，存储于浏览器 `localStorage`（`agentmeal.theme`，不写入服务端用户画像），并通过 `matchMedia` 与自定义事件保持侧栏、顶栏、登录页与设置页实时同步；存储不可用时安全降级为跟随系统。
- **外链首帧脚本防闪白：** 在 `apps/web/public/theme-init.js` 提供无依赖首帧初始化脚本并由 `apps/web/index.html` 同步外链加载，在 React 挂载前切换 `html.dark`、`color-scheme` 与 `<meta name="theme-color">`，同时满足 `script-src 'self'` 的 CSP 约束。

## 备选方案（Alternatives）

- **在各业务组件中逐处手写 `dark:` Tailwind 类：** 样式重复度高、易遗漏对比度缺陷，违背 [ADR 0007](0007-chatgpt-inspired-mobile-first-web-ui-system.md) 单一事实来源原则。
- **在 `index.html` 使用内联 `<script>` 防止首帧闪白：** 会被 `script-src 'self'` CSP 拦截，降低安全基线。

## 后果（Consequences）

- **正面收益：** 全站所有视图与弹窗自动获得一致的浅色/深色对比度与无闪白切换体验，且不引入额外运行时依赖或后端字段变更。
- **代价与约束：** `apps/web/public/theme-init.js` 与 `apps/web/src/lib/theme.ts` 需保持存储键名与主题色值一致；新增 UI 组件须遵循语义 Token 约束（禁止在 `bg-ink` 上直接写 `text-white`）。
