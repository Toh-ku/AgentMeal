# ADR 0052: 采用极简单主舞台对话外壳、账号入口收口弹窗与移除会话归档状态

- 状态：Accepted
- 日期：2026-12-29
- 影响规范：01, 04, 08
- 关联：[docs/spec/00-baseline.md](../spec/00-baseline.md)、[ADR 0007](0007-chatgpt-inspired-mobile-first-web-ui-system.md)、[ADR 0050](0050-semantic-dual-theme-and-no-fouc-boot.md)、[ADR 0051](0051-collapsible-chat-history-sidebar-and-settings-shell.md)

## 背景（Context）

[ADR 0051](0051-collapsible-chat-history-sidebar-and-settings-shell.md) 引入了可折叠侧栏与多 Tab 主导航，但实际使用中仍暴露出三类明显体验与维护负担：

1. **导航与历史入口冗余：** 桌面端侧栏与对话顶栏同时存在两套不同交互的历史对话列表，移动端额外占用底栏空间；侧栏顶部常驻多个页面 Tab，分散了「打开即聊」的核心心智。
2. **会话归档中间态增加认知成本：** 日常三餐问答多为短生命周期对话，「归档 / 取消归档」既拉长了前后端筛选与状态分支，又增加了用户清理记录时的操作步骤。
3. **关键交互边界缺陷：** 「全部确认」未透传卡片内用户的局部编辑、保质期日期按 UTC 尾缀拼接导致东八区多算一天、发送失败清空用户草稿、受控数字输入框退格即回弹等细节影响日常顺手度。

## 决策（Decision）

- **唯一主舞台对话外壳（参考 DeepSeek 极简结构）：**
  - 主画布始终聚焦 `ChatView`；移除移动端底部导航栏、主导航多 Tab 栏与对话顶栏重复的会话下拉切换器，空会话采用居中欢迎语加居中悬浮输入台（移除欢迎页快捷提问卡片）。
  - 宽屏桌面端侧边栏默认展开（可收起并持久化状态），窄屏/移动端默认收起为左上角抽屉；右上角始终保留「新对话」快捷图标，侧栏顶部提供搜索与收起按钮，紧随其下提供全宽「开启新对话」按钮与按时间分组的纯粹历史对话列表。
  - 侧栏底部账号入口点击后向上弹出功能菜单，统一收口「食材库存」「系统设置」「管理后台（仅管理员）」与「退出登录」；前三个模块均以居中模态弹窗（移动端全屏抽屉）承载，其中「系统设置」内部分为「饮食画像 / 餐食记录 / 账号与通用 / 提醒与隐私」四个横向胶囊 Tab，关闭弹窗即可无缝回到原对话。
- **彻底移除会话归档中间态：**
  - 会话仅保留「存在」与「彻底删除（带二次确认）」两种状态；同步从 `packages/protocol`（`ConversationSchema`、`ListConversationsQuerySchema`、`UpdateConversationInputSchema`）、`packages/core`、`apps/server`、`apps/web` 中移除归档字段、筛选与分支。
  - 新增 PostgreSQL 迁移 `0003_drop_conversation_archive.sql`，删除 `conversations.archived_at` 列与旧索引并建立 `idx_conversations_user_updated (user_id, updated_at DESC, id DESC)`。
- **同步修复高频交互缺陷：**
  - 「全部确认」汇总并透传每张 `PendingActionCard` 的用户编辑载荷；
  - `fromDateInputValue` / `toDateInputValue` / `getDaysRemaining` 统一按用户本地日历日转换与计算，消除正偏移时区多算一天问题；
  - 发送消息立即失败时自动恢复输入框草稿；受控数字输入框改用草稿态加失焦校验；Webhook URL 支持明文切换显隐与浏览器时区自动预填；库存支持 `+` 步进、快捷保质期预设、永久删除二次确认以及对话页「改为手动录入」原地弹窗。

## 备选方案（Alternatives）

- **仅在前端隐藏归档，后端保留 `archived_at` 列与参数：** 会留下长期无调用方的协议字段、条件 SQL 与测试分支，违背简洁与契约一致原则。
- **保留传统四 Tab 全页切换路由：** 会持续割裂对话与库存/设置上下文，且移动端底部导航在键盘弹出与短屏设备上占用宝贵阅读空间。

## 后果（Consequences）

- **正面收益：** 首屏与对话过程极度纯粹，所有管理能力收口至底部账号菜单并支持原地弹窗快速进出；会话模型与前后端代码大幅瘦身，高危交互缺陷一次清零。
- **代价与约束：** 取代 [ADR 0051](0051-collapsible-chat-history-sidebar-and-settings-shell.md)；既有 Playwright 浏览器 E2E 测试的导航入口同步更新为「侧栏账号菜单 → 弹窗」与侧栏会话切换，并须执行数据库迁移 `0003_drop_conversation_archive`。
