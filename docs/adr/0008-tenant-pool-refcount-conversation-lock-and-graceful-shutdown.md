# ADR 0008: 租户池引用计数保护、同会话串行锁与优雅停机机制

- 状态：Accepted
- 日期：2026-12-07
- 关联：[docs/spec/02-architecture.md](../spec/02-architecture.md)、[docs/spec/03-security.md](../spec/03-security.md)、[ADR 0006](0006-single-process-tenant-per-directory-multi-user.md)

## 背景（Context）

在 [ADR 0006](0006-single-process-tenant-per-directory-multi-user.md) 落地单进程多租户隔离后，代码审查暴露出三类并发与生命周期风险，在多用户同时在线或服务重启发版时会引发直接故障：

1. **租户池强关活跃数据库连接：** `apps/server/src/tenant-pool.ts` 的 `evict()` 与 `evictIdle()` 在命中 LRU 上限（默认 20）或空闲超时（15 分钟）时直接调用 `sqlite.close()`，未跟踪当前是否仍有在途 HTTP 请求、长耗时 VLM 识别或 SSE 对话，容易在推理中途关闭底层 SQLite 句柄导致写入失败。
2. **同一会话并发发消息无互斥控制：** `AgentService.sendMessage()` 未按 `conversationId` 做互斥保护。用户在弱网下双击发送或双端同时向同一会话发消息时，两轮推理会交错读写消息流、相互覆盖 `WorkingContext` 并重复触发上下文压缩。
3. **停机未排空且空闲资源仅被动回收：** `apps/server/src/main.ts` 在收到 `SIGINT` / `SIGTERM` 后未等待在途请求完成即立刻关闭数据库并 `process.exit(0)`，发版时会直接掐断正在生成的 SSE 与写入；同时 `evictIdle()` 仅在新请求到来时被动触发，闲置时段文件句柄与内存无法主动释放，且缺少进程级 `unhandledRejection` 脱敏日志兜底。

## 决策（Decision）

- **租户运行时采用引用计数租约（`acquire` / `release`）：**
  - `TenantRuntimePool` 为每个活跃租户维护 `inFlight` 计数器与 `pendingClose` 标记；请求入口通过 `withTenant(userId, fn)` 或配对 `acquire` / `release` 使用租户实例。
  - 当 `evict()`、管理员禁用账号或 `evictIdle()` 触发回收时：若 `inFlight === 0` 则立即关闭并移出缓存；若 `inFlight > 0` 则仅从缓存移除并置 `pendingClose = true`，待最后一笔在途操作 `release()` 归零时安全关闭 `sqlite`。
  - 命中 LRU 上限时，优先淘汰最久未使用且 `inFlight === 0` 的租户；若全部租户均在途，则允许短暂超出软上限，待请求结束后按策略回收，绝不强关活跃连接。
- **会话级并发采用“快速拒绝”互斥锁：**
  - 在 `AgentService`（或租户内编排边界）维护进程内 `Map<conversationId, true>` 活跃锁；同一会话已有进行中的 `sendMessage` 时，后续并发请求立即返回 `409 CONFLICT`（错误码 `CONVERSATION_BUSY`，`retryable: true`），不写入重复用户消息、不扣减配额。
  - `apps/web` 发送按钮在流式生成期间保持禁用态，仅提供「停止生成」动作。
- **优雅停机与定时后台回收：**
  - `apps/server/src/main.ts` 收到 `SIGINT` / `SIGTERM` 时进入停机排空阶段：先停止接收新连接（对新 API 请求返回 `503`），向活跃 SSE 连接触发 `AbortController` 通知，等待所有在途租户 `inFlight` 归零（最长宽限 10 秒），最后统一 `tenantPool.closeAll()` 与 `controlDb.close()` 后退出。
  - 注册低频后台定时器（使用 `.unref()` 避免阻塞进程退出），周期执行 `tenantPool.evictIdle()` 与清理 `control.db` 中已过期的 `sessions` 记录；同时为 `unhandledRejection` / `uncaughtException` 挂载经 `redact()` 脱敏的致命日志记录后再执行安全退出。

## 备选方案（Alternatives）

- **同一会话并发请求改用内存 FIFO 队列排队执行：** 实现看似平滑，但用户在手机弱网误连点两次时会白白连续触发两次大模型调用并双倍扣减共享配额，体验与成本均不如快速拒绝 `CONVERSATION_BUSY`。
- **将租户 SQLite 改为每次请求打开并关闭（无连接池）：** 可避免 LRU 驱逐问题，但频繁打开 WAL 数据库并执行 PRAGMA 初始化在高频对话和库存筛选下带来显著磁盘与延迟开销，且容易放大同租户并发写锁争用。
- **引入 Redis 分布式锁与多进程集群：** 违背 [ADR 0006](0006-single-process-tenant-per-directory-multi-user.md) 面向 MiniPC 单机 2–100 用户的轻运维定位，显著增加部署与排障复杂度。

## 后果（Consequences）

- **正面收益：**
  - 彻底消除并发场景下活跃 SQLite 被误关与同一会话消息乱序的竞态隐患。
  - MiniPC 重启或升级版本时可平滑排空在途请求，长期无人访问时自动回收内存句柄与过期会话行。
- **代价与约束：**
  - 所有访问租户路由的代码必须统一通过租约封装（`try / finally` 释放），并在单测/E2E 中覆盖并发发送、LRU 压力与延迟关闭路径。
  - 新增协议错误码 `CONVERSATION_BUSY` 时需按契约约定同步更新 `packages/protocol` 与前后端处理。
