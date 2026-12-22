# ADR 0031: 对话后台解耦运行、SSE 断线续流与前端按会话流状态管理

- 状态：Accepted
- 日期：2026-12-22
- 影响规范：01, 02, 03, 04
- 关联：[docs/spec/00-baseline.md](../spec/00-baseline.md)、[docs/spec/01-product.md](../spec/01-product.md)、[docs/spec/02-architecture.md](../spec/02-architecture.md)、[docs/spec/03-security.md](../spec/03-security.md)、[docs/spec/04-delivery.md](../spec/04-delivery.md)、[ADR 0008](0008-tenant-pool-refcount-conversation-lock-and-graceful-shutdown.md)、[ADR 0009](0009-http-hardening-model-timeouts-and-sse-keepalive.md)、[ADR 0010](0010-quota-reservation-rollback-and-timezone-reset.md)

## 背景（Context）

当前对话实现将模型推理生命周期强绑定在前端组件与单条 HTTP/SSE 连接上，导致两类高频中断体验问题：

1. **应用内切换页面或会话受阻：** `apps/web` 的 `App.tsx` 条件卸载 `<ChatView />`，卸载清理直接触发 `abortRef.current?.abort()` 掐断进行中的 SSE 流；同时 `ChatView` 将流式状态存为组件级单份状态，流式生成期间被迫禁用切换历史会话与新建对话。
2. **移动端切后台、锁屏或刷新直接中止推理：** `apps/server/src/app.ts` 将客户端 HTTP `req.raw.signal` 的 `abort` 事件直接转发为模型中止信号，导致浏览器挂起、弱网断连或刷新页面时后端立即中断推理，且缺少断线续流（Reattach）接口。
3. **中止语义与并发边界不完整：** `PiAgentRuntime` 未区分主动取消与正常无正文结束，中途取消可能写入兜底文本；`DELETE /api/v1/conversations/:id` 未校验该会话是否存在活跃后台运行。

## 决策（Decision）

- **服务端将对话回合（`ConversationRun`）与单条 SSE 连接解耦：**
  - `apps/server` 维护进程内 `ConversationRunManager`（按 `userId:conversationId` 索引，单进程架构无需 Redis）：`POST /api/v1/conversations/:id/messages` 启动后台 Run 并将当前连接挂为首个订阅者；客户端 HTTP 断连仅注销该订阅者，不中止模型推理，Run 完成后正常落库并保留短暂宽限期（默认 30 秒）后释放内存缓冲。
  - 每个 Run 为全部 SSE 事件分配单调递增序号 `seq`（同步写入标准 SSE `id:` 字段）并缓存本轮事件与当前状态快照，支持通过 `GET /api/v1/conversations/:id/stream?afterSeq=<n>` 断线/刷新/切回前台无损续接实时流（无活跃或未过期 Run 时返回 `204 No Content`）。
  - `GET /api/v1/conversations` 增补 `activeConversationIds` 字段，`GET /api/v1/conversations/:id` 增补 `activeRun` 快照字段，均向后兼容既有契约。
- **显式取消、多会话并发上限与安全门禁：**
  - 新增幂等取消端点 `POST /api/v1/conversations/:id/cancel`；仅用户显式取消、服务端模型硬超时（默认 90s）或优雅停机 `beginShutdown` 才真正 `abort()` 底层 `AgentRuntime`。
  - 用户主动取消时：若已产出有效正文，则经脱敏与过敏原文本复核后保留截断正文落库且不回滚配额；若尚未产出正文（仍在思考或工具调用阶段），则不写入助手消息并回滚本次共享对话配额，并广播 `cancelled` SSE 终态事件。
  - 保留同会话 `409 CONVERSATION_BUSY` 快速拒绝锁，允许同一用户在不同会话间并行对话，但施加单用户活跃 Run 并发上限（默认 `3`，超限返回 `429 RATE_LIMITED`）。
  - `DELETE /api/v1/conversations/:id` 在目标会话存在活跃 Run 时拒绝删除并返回 `409 CONVERSATION_BUSY`，防止孤儿写入破坏外键一致性。
- **前端按 `conversationId` 维护全局流状态与非阻塞导航：**
  - 在 `apps/web` 的 `App` 层维护按 `conversationId` 索引的流状态管理器（`ChatRunStore`），保存各会话的实时输出、工具轨迹、最新序号 `lastSeq` 与草稿，切 Tab 与切历史会话均不卸载、不中断后台流；解除流式期间切换历史会话、新建对话与操作空闲会话的禁用限制。
  - 在导航栏与会话列表中展示后台生成中指示态；页面恢复可见（`visibilitychange`）或刷新加载会话详情发现 `activeRun` 时自动连接 `/stream?afterSeq=` 续接实时流。

## 备选方案（Alternatives）

- **仅在前端用 CSS `hidden` 隐藏 `ChatView`：** 实现简单，但无法解决手机切 App、锁屏断连与刷新页面中断，也无法解除流式期间切换历史会话的锁死限制。
- **引入 Redis Streams / 独立 Worker 进程持久化事件流：** 违背 [ADR 0006](0006-single-process-tenant-per-directory-multi-user.md) 单机单进程轻运维定位，增加显著部署与运维复杂度。
- **将未完成流式分片高频写入 SQLite：** 会放大单库 WAL 写锁争用与磁盘 I/O；采用进程内有界内存缓冲 + 完成后一次性事务落库更轻量且契合单进程模型。

## 后果（Consequences）

- **正面收益：**
  - 彻底消除切换 Tab、切换历史会话、新建对话、手机切后台/锁屏及刷新页面导致的聊天中断与草稿丢失，体验对齐主流 AI 对话产品。
  - 明确区分「客户端断连」与「用户主动停止」，修补中止误写兜底句与生成中误删会话的并发隐患。
- **代价与约束：**
  - 活跃 Run 事件缓冲占用少量进程内存（由单用户并发上限 3、单回合 90s 硬超时与完成后 30s 自动清理界定上界）。
  - 需同步更新 `packages/protocol`、`packages/core`、`packages/adapters`、`apps/server`、`apps/web` 及单元/API E2E/Playwright E2E 测试。
