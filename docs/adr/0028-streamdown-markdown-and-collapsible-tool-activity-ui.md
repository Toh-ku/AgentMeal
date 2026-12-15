# ADR 0028: 前端对话消息采用 Streamdown 流式渲染与折叠式工具活动条

- 状态：Accepted
- 日期：2026-12-15
- 影响规范：01, 04
- 关联：[docs/spec/00-baseline.md](../spec/00-baseline.md)、[docs/spec/01-product.md](../spec/01-product.md)、[docs/spec/04-delivery.md](../spec/04-delivery.md)、[ADR 0007](0007-chatgpt-inspired-mobile-first-web-ui-system.md)、[ADR 0029](0029-natural-conversational-persona-and-pacing-in-l1-policy.md)

## 背景（Context）

当前 `apps/web` 的助手消息渲染器（`MarkdownMessage.tsx`）采用手写正则解析，仅覆盖 1–3 级标题、粗体、行内代码、一级列表与简单表格，面对真实大模型高频输出的 `####` 标题、分割线 `---`、引用块 `>`、斜体、删除线、代码块与嵌套列表时会直接裸露原始 Markdown 符号或压扁层级，且流式吐字期间未闭合语法易出现闪烁。

同时，对话视图将每次工具调用（如检索库存、查临期、更新工作记忆）直接以并排徽章平铺在消息气泡中，使普通用户的日常饮食对话界面呈现较强的「开发者调试面板」观感。

## 决策（Decision）

- **引入 `streamdown` 替换手写正则 `MarkdownMessage` 渲染器：** 在 `apps/web` 引入 Vercel 开源的 `streamdown`（适配当前 React 19 + Tailwind CSS v4 技术栈），获得完整的 GFM 语法支持、流式未闭合语法自动补全、块级增量 Memo 渲染与内置 XSS/外链安全过滤；配合极简饮食对话排版样式（标题层级、嵌套列表、引用小贴士、分割线与表格），彻底消除原始 Markdown 符号裸露。
- **按需裁剪重型扩展：** 饮食决策场景不启用代码高亮（Shiki）、数学公式（KaTeX）或图表（Mermaid）等重型扩展，保持前端构建体积与首屏加载克制。
- **工具调用轨迹收敛为折叠式活动条：** 将同一轮连续的工具调用归并为单个轻量活动条——执行中展示生活化实时状态文案（如「看看冰箱里有什么…」），完成后默认折叠为单行摘要（如「已核对冰箱与餐史（N 步）」），用户点击后才展开查看具体步骤详情。
- **边界保持不变：** 仅涉及 `apps/web` 展示层改造，不改动 SSE 事件契约、`packages/protocol` 与后端存储结构；安全确认门禁（`PendingAction` 确认卡片）保持主视觉呈现不变。

## 备选方案（Alternatives）

- **继续修补手写正则解析器：** 难以覆盖嵌套列表、混合行内格式与流式半截语法边界，长期维护成本高且易引入 XSS 漏洞。
- **采用 `react-markdown` + `remark-gfm` 并自行实现流式补全与分块缓存：** 需额外维护未闭合语法修复与块级 Memo 逻辑；`streamdown` 已开箱内置面向 AI 流式对话的这两项核心能力。
- **完全隐藏工具调用轨迹：** 用户在慢响应期间缺乏进度反馈且无法排查异常；采用「执行中轻量提示 + 完成后默认折叠」兼顾清爽观感与可追溯性。

## 后果（Consequences）

- **正面收益：**
  - 彻底消除助手回复中的原始 Markdown 符号裸露与流式语法闪烁，阅读排版质感对齐主流 AI 助手。
  - 工具调用从「调试日志平铺」收敛为「可按需展开的折叠活动条」，降低界面噪音，突出推荐结论与操作卡片。
- **代价与约束：**
  - `apps/web` 新增 `streamdown` 运行时依赖，需关注其与 Tailwind CSS v4 样式隔离及打包产物体积（不引入 Shiki/KaTeX/Mermaid 重型插件）。
  - 需同步更新相关浏览器 E2E 断言（若测试依赖旧工具徽章展开态或 DOM 结构）。
