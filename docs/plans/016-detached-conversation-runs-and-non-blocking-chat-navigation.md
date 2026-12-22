# Plan 016: 落地对话后台解耦运行、SSE 断线续流与非阻塞切换体验

> **执行者须知：** 严格按步骤顺序执行本计划。每完成一步都必须运行对应的 **Verify** 命令并比对预期结果。一旦触发任何 **STOP 条件**，立即停下并向维护者汇报，不要擅自发挥。全部完成后，在 `plans/README.md` 更新本计划状态。

> **漂移检查（Drift check，执行前必跑）：** `git diff --stat a6dea35..HEAD -- packages/protocol packages/core/src/agent packages/adapters/src/pi apps/server/src apps/web/src`

## 基本信息

- 里程碑：v0.5.6
- 规模：M
- 风险：MEDIUM
- 依赖：ADR 0031, ADR 0008, ADR 0009, ADR 0010
- 规划基准：`a6dea35`, 2026-12-22

## 为什么做这件事

解决最影响日常使用的对话中断问题：让用户在 AI 生成期间自由切换应用 Tab（如查看食材库存/录小票/画像）、切换历史会话、新建对话、在另一会话并行提问，或在手机切后台 App / 锁屏 / 刷新网页后无损续接实时流；同时规范显式「停止生成」的落库与配额回滚语义。落地 [ADR 0031](../adr/0031-detached-conversation-runs-sse-reattach-and-per-conversation-web-store.md) 与 `docs/spec/01`–`04`。

## 当前状态

- `apps/web/src/App.tsx` 条件渲染 `<ChatView />`，切 Tab 卸载并触发 `abortRef.current?.abort()`。
- `apps/web/src/views/ChatView.tsx` 使用单份组件状态保存流式输出，并在 `streaming` 期间禁用切换会话与新建对话按钮。
- `apps/server/src/app.ts` 在 `POST /api/v1/conversations/:id/messages` 中将 `c.req.raw.signal` 直接连到 `sseController.abort()`，客户端断连即终止模型推理；`DELETE /api/v1/conversations/:id` 未拦截活跃会话。
- `packages/adapters/src/pi/pi-agent-runtime.ts` 在被中止后未返回 `aborted` 标记，可能写入兜底文案。

## 范围边界

**范围内（In scope）：**

- `packages/protocol`：新增 `cancelled` SSE 事件、`ActiveConversationRunView` / `ActiveRunToolTrace` Schema 与类型。
- `packages/core` & `packages/adapters/pi`：`AgentTurnOutput.aborted`、`AgentService.sendMessage` 取消语义（有正文经安全复核落库、无正文不落库并触发取消事件）、`createFakePiStreamFn` 支持可中断分片流。
- `apps/server`：进程内 `ConversationRunManager`（后台 Run 解耦、按 `seq` 缓存与重放、30s 完成后宽限清理、单用户并发上限 3、优雅停机排空）、`GET /api/v1/conversations/:id/stream`、`POST /api/v1/conversations/:id/cancel`、`GET /conversations` 增补 `activeConversationIds`、`GET /conversations/:id` 增补 `activeRun`、`DELETE /conversations/:id` 忙锁保护。
- `apps/web`：全局按 `conversationId` 索引的 `ChatRunStore`、`SseStreamParser` 解析 SSE `id`（`seq`）、`api.ts` 接入取消与续流端点、`App.tsx` 与 `ChatView.tsx` 支持切 Tab / 切会话 / 新建对话 / 刷新与回前台自动续流。
- 单元测试、后端 E2E（`tests/e2e/detached-chat-run.test.ts`）与浏览器 Playwright E2E（`tests/e2e/web-chat-persistence.spec.ts`）。

**范围外（Out of scope）：**

- 不引入 Redis 或跨进程分布式队列。
- 不将流式中间分片高频持久化到 SQLite。

## 常用命令

```bash
pnpm check:docs
pnpm check:deps
pnpm typecheck
pnpm test
pnpm build
pnpm test:e2e:web
pnpm verify:all
```

## 实施步骤

### Step 1: 同步 ADR 0031、规范页与术语表

落地 ADR 0031、基线 `0.5.6`、规范页 `01`–`04` 与术语表中的 `ConversationRun`。

**Verify:** 文档索引、规范交叉引用在最终 `pnpm check:docs` 中通过。

### Step 2: 扩展 `packages/protocol` 契约

在 `packages/protocol/src/api.ts` 新增 `ActiveRunToolTraceSchema`、`ActiveConversationRunViewSchema`、SSE `cancelled` 事件与取消响应 Schema，并补充协议单测。

**Verify:** `pnpm typecheck` 与 `pnpm test packages/protocol/test/protocol.test.ts` 通过。

### Step 3: 补齐 Core 与 Pi Adapter 取消语义及可中断 Fake 流

更新 `packages/core/src/ports/index.ts`、`packages/core/src/agent/agent-service.ts`、`packages/adapters/src/pi/pi-agent-runtime.ts` 与 `packages/adapters/src/pi/fake-stream.ts`，覆盖有正文取消落库（含过敏原复核）、无正文取消不落库与 `aborted` 传播。

**Verify:** `pnpm test packages/core/test/agent-concurrency.test.ts packages/adapters/test/pi-runtime.test.ts` 通过。

### Step 4: 实现服务端 `ConversationRunManager` 与 HTTP/SSE 端点

新增 `apps/server/src/conversation-run-manager.ts`，在 `apps/server/src/app.ts` 接入：
- `POST /api/v1/conversations/:id/messages` 启动解耦后台 Run 并挂接首个 SSE 订阅者（客户端断连不中止 Run）；
- `GET /api/v1/conversations/:id/stream?afterSeq=` 断线续流（支持重放与实时追流，无活跃 Run 返回 `204`）；
- `POST /api/v1/conversations/:id/cancel` 显式幂等取消（无正文取消回滚共享配额）；
- `GET /api/v1/conversations` 返回 `activeConversationIds`，`GET /api/v1/conversations/:id` 返回 `activeRun`；
- `DELETE /api/v1/conversations/:id` 遇活跃 Run 返回 `409 CONVERSATION_BUSY`；
- 单用户活跃 Run 并发上限（默认 3，超限 `429 RATE_LIMITED`）与 `beginShutdown` 统一中止排空。

**Verify:** 既有服务端与生产加固 E2E 全部通过。

### Step 5: 重构前端 `ChatRunStore` 与非阻塞对话交互

更新 `apps/web/src/lib/sse.ts`（支持 SSE `id` 序号）、`apps/web/src/lib/api.ts`（新增 `reattachConversationStream` 与 `cancelConversationRun`），新增 `apps/web/src/lib/chat-run-store.tsx` 挂于 `App` 层，改造 `App.tsx` 与 `ChatView.tsx`：
- 切 Tab、切会话、新建对话不再中断或禁用；
- 导航栏与会话下拉显示生成中状态指示；
- 刷新或 `visibilitychange` 回前台自动续接 `activeRun`；
- 「停止」仅作用于当前会话并调用服务端 `/cancel`。

**Verify:** `pnpm typecheck`、`pnpm build` 与前端单测 `apps/web/test/sse.test.ts` 通过。

### Step 6: 补齐自动化测试与全量回归验收

新增后端 E2E `tests/e2e/detached-chat-run.test.ts`（`E2E-DETACHED-CHAT-RUN-REATTACH`）与 Playwright E2E `tests/e2e/web-chat-persistence.spec.ts`（`E2E-WEB-CHAT-PERSISTENCE`），更新 `tests/e2e/helpers/web-e2e-server.ts` 支持可控慢流场景，并运行 `pnpm verify:all`。

**Verify:** `pnpm verify:all` 全绿退出码 0。

## 测试计划

- 单元测试：`packages/protocol/test/protocol.test.ts`、`packages/core/test/agent-concurrency.test.ts`、`apps/web/test/sse.test.ts`。
- 后端 E2E（`E2E-DETACHED-CHAT-RUN-REATTACH`）：`tests/e2e/detached-chat-run.test.ts`，覆盖客户端断开 SSE 后后台完成落库、`GET /stream?afterSeq=` 断线续流零丢字零重复、显式取消（无正文回滚配额 / 有正文保留落库）、多会话并行与单用户并发上限 `429`、运行中删除返回 `409 CONVERSATION_BUSY`。
- 浏览器 E2E（`E2E-WEB-CHAT-PERSISTENCE`）：`tests/e2e/web-chat-persistence.spec.ts`，覆盖流式生成途中切去「食材库存」再切回不断流、生成途中切换历史会话与新建会话并行提问互不串台、页面刷新后自动续流拿到完整回复、以及主动点击停止按钮。

## 完成标准（Done criteria）

- [x] 仓库静态检查与本计划涉及的全部测试均实际运行并通过
- [x] 如有行为、契约或架构边界变动，已同步更新 `docs/spec/`、`docs/adr/README.md` 与 `docs/spec/04-delivery.md` E2E 表
- [x] 如关闭或推进了未决问题，已附证据更新 `docs/spec/open-questions.md`（本次无未决问题变动）
- [x] 已在 `plans/README.md` 更新本计划状态

## STOP 条件

- 发现 `docs/spec/` 中记录的某项事实与实际情况不符。
- 同一项检查在尝试修复两次后依然失败。
- 破坏 `E2E-CONVERSATION-BUSY-LOCK`、`E2E-QUOTA-ROLLBACK-AND-TIMEZONE` 或优雅停机排空语义。

## 维护备注（Maintenance notes）

- `ConversationRunManager` 为单进程内存态，服务重启仍按既有 Fail-safe 语义在 `beginShutdown` 中中止在途 Run；若用户已产出正文则可安全落库，未产出正文则回滚共享配额。
