# Plan 008: 落地 P0 生产加固（租户池租约、同会话锁、HTTP/超时/SSE 保活与配额回滚）

> **执行者须知：** 严格按步骤顺序执行本计划。每完成一步都必须运行对应的 **Verify** 命令并比对预期结果。一旦触发任何 **STOP 条件**，立即停下并向维护者汇报，不要擅自发挥。全部完成后，在 [plans/README.md](README.md) 更新本计划状态。

> **漂移检查（Drift check，执行前必跑）：**
> `git diff --stat c1dd9c1..HEAD -- packages/protocol packages/core/src/agent packages/core/src/auth packages/core/src/ports packages/adapters/src/pi packages/adapters/src/sqlite packages/adapters/src/storage apps/server/src`
> 如果上述路径已发生变化，导致下方「当前状态」不再准确，立即 **STOP**。

## 基本信息

- 里程碑：M6（v0.2.1 生产加固）
- 规模：M
- 风险：MEDIUM
- 依赖：[ADR 0008](../adr/0008-tenant-pool-refcount-conversation-lock-and-graceful-shutdown.md)、[ADR 0009](../adr/0009-http-hardening-model-timeouts-and-sse-keepalive.md)、[ADR 0010](../adr/0010-quota-reservation-rollback-and-timezone-reset.md)、[Plan 007](007-end-user-pwa-admin-console-and-cloudflare-tunnel-guide.md)
- 规划基准：`c1dd9c1`, 2026-12-07

## 为什么做这件事

完成本计划后，AgentMeal 将消除在 MiniPC + Cloudflare Tunnel 公网多用户并发场景下最关键的四类 P0 生产风险，真正具备面向家人、亲友与小圈子 7×24 稳定运行的能力：

1. 租户池 LRU 驱逐与空闲回收不会再强关进行中的 SQLite 连接，停机/升级可平滑排空在途请求与 SSE，后台定时清理过期 Session（[ADR 0008](../adr/0008-tenant-pool-refcount-conversation-lock-and-graceful-shutdown.md)）。
2. 同一会话并发发送消息将被快速拦截（`409 CONVERSATION_BUSY`），杜绝弱网双击导致的消息乱序、重复压缩与重复扣额（[ADR 0008](../adr/0008-tenant-pool-refcount-conversation-lock-and-graceful-shutdown.md)）。
3. HTTP 入口具备包体硬上限、安全响应头与同源 `Origin` 校验；对话与视觉上游调用具备服务端硬超时；SSE 流具备严格串行写队列与 20s 心跳防 Cloudflare Tunnel 断流（[ADR 0009](../adr/0009-http-hardening-model-timeouts-and-sse-keepalive.md)）。
4. 共享配额后置于前置校验，采用“原子预留 + 上游失败补偿回滚”，并按可配置 IANA 时区（默认 `Asia/Shanghai`）切日（[ADR 0010](../adr/0010-quota-reservation-rollback-and-timezone-reset.md)）。

## 当前状态

基于 `c1dd9c1` 实测仓库现状：

- `packages/protocol/src/errors.ts` 当前错误码枚举不含 `CONVERSATION_BUSY`、`MODEL_TIMEOUT`、`SERVICE_UNAVAILABLE`。
- `packages/protocol/src/api.ts` 的 `QuotaStatusViewSchema` 仅有 `resetDate`，未携带 `timezone` 字段。
- `packages/core/src/auth/quota-service.ts` 使用硬编码 `date.toISOString().slice(0, 10)`（UTC）切日，且仅有 `consumeSharedQuota()`，缺少 `reserveSharedQuota()` / `refundSharedQuota()`；`packages/core/src/ports/index.ts` 的 `ControlRepository` 缺少 `decrementDailyQuotaUsage()` 与 `deleteExpiredSessions()`。
- `apps/server/src/tenant-pool.ts` 的 `TenantRuntimePool` 直接同步 `sqlite.close()`，无 `inFlight` 引用计数、`pendingClose` 延迟关闭与 `waitForIdle()`；`apps/server/src/main.ts` 收到信号后未等排空即立刻 `server.close(); process.exit(0)`。
- `packages/core/src/agent/agent-service.ts` 的 `sendMessage()` 无按 `conversationId` 的互斥锁。
- `apps/server/src/app.ts` 无 HTTP 层 `bodyLimit`、安全响应头与写接口 `Origin` 校验；小票上传路由在魔数/大小校验前就调用了 `consumeSharedQuota`；对话路由使用并发 `eventQueue.push(stream.writeSSE(...))` 且无心跳；`PiAgentRuntime` 与 `PiVisionIntakeProvider` 均无服务端超时上限。
- `apps/web/src/lib/sse.ts` 第 62 行已原生忽略以 `:` 开头的 SSE 注释行，与服务端心跳注释天然兼容。

## 范围边界

**范围内（In scope）：**

- [ADR 0008](../adr/0008-tenant-pool-refcount-conversation-lock-and-graceful-shutdown.md)、[ADR 0009](../adr/0009-http-hardening-model-timeouts-and-sse-keepalive.md)、[ADR 0010](../adr/0010-quota-reservation-rollback-and-timezone-reset.md) 的全部契约、核心逻辑、适配器、服务端、前端微调、测试与规范文档同步。
- 同步更新 `docs/spec/02-architecture.md`、`docs/spec/03-security.md`、`docs/spec/04-delivery.md` 与 `README.md` 新增环境变量。

**范围外（Out of scope）：**

- LLM 滚动摘要压缩器（[ADR 0011](../adr/0011-llm-context-summarizer-with-deterministic-fallback.md)）、过敏原文本层否定消歧（[ADR 0012](../adr/0012-allergen-text-guard-negation-disambiguation.md)）、原子密钥/WAL 热备/小票自动留存清理（[ADR 0013](../adr/0013-atomic-secrets-wal-hot-backup-and-retention-governance.md)）与账号改密/重置/导出/预压缩（[ADR 0014](../adr/0014-account-self-service-client-compression-and-proactive-extensions.md)），均留待后续 Plan 009+ 推进。

## 常用命令

```bash
# 依赖边界与全工程严格类型检查
node scripts/check-deps.mjs
node scripts/typecheck-all.mjs

# 局部与全量单元测试 / 后端 E2E
pnpm exec vitest run packages/core/test/auth-and-quota.test.ts
pnpm exec vitest run

# 前端构建与 Playwright 浏览器 E2E
node apps/web/node_modules/vite/bin/vite.js build apps/web
pnpm exec playwright test
```

## 实施步骤

### Step 1: 协议契约、控制面仓储与共享配额预留-回滚-时区切日

实现 [ADR 0010](../adr/0010-quota-reservation-rollback-and-timezone-reset.md) 与 [ADR 0008](../adr/0008-tenant-pool-refcount-conversation-lock-and-graceful-shutdown.md) / [ADR 0009](../adr/0009-http-hardening-model-timeouts-and-sse-keepalive.md) 所需的共享契约与控制面能力：

1. **`packages/protocol`：**
   - `packages/protocol/src/errors.ts`：在 `ErrorCodeSchema` 中新增 `"CONVERSATION_BUSY"`、`"MODEL_TIMEOUT"`、`"SERVICE_UNAVAILABLE"`。
   - `packages/protocol/src/api.ts`：在 `QuotaStatusViewSchema` 中新增 `timezone: z.string().min(1)`。
2. **`packages/core` 端口与服务：**
   - `packages/core/src/ports/index.ts`：
     - `ControlRepository` 新增 `decrementDailyQuotaUsage(userId: string, usageDate: string, kind: "chat" | "vision"): DailyQuotaUsage` 与 `deleteExpiredSessions(cutoffIso: string): number`。
     - `VisionIntakeProvider.extractReceipt` 入参新增可选 `signal?: AbortSignal`。
   - `packages/core/src/auth/quota-service.ts`：
     - 导出 `resolveSafeTimezone(raw?: string): { timeZone: string; fallbackToUtc: boolean }`（默认 `"Asia/Shanghai"`，使用 `Intl.DateTimeFormat` 校验合法性，非法时安全回退 `"UTC"`）与 `toDateKeyInTimezone(date: Date, timeZone: string): string`。
     - `QuotaService` 构造函数新增可选 `timeZone?: string`（并可选注入审计/日志回调在回退 UTC 时发出告警）。
     - 新增 `QuotaReservation` 类型（`{ userId: string; usageDate: string; kind: "chat" | "vision" }`）、`reserveSharedQuota(user, kind): QuotaReservation` 与 `refundSharedQuota(reservation): void`（保留 `consumeSharedQuota` 委托给 `reserveSharedQuota` 以兼容既有单测）。
     - `getQuotaStatus()` 返回 `resetDate`（按 `timeZone` 计算）与 `timezone`。
   - `packages/core/src/auth/admin-service.ts`：`getOverview()` 与 `listUsers()` 的今日共享配额统计复用与 `QuotaService` 相同的 `timeZone` 切日键，避免管理员概览与用户配额跨时区错位。
3. **`packages/adapters` & `packages/fakes`：**
   - `packages/adapters/src/sqlite/control-repositories.ts`：实现 `decrementDailyQuotaUsage`（SQL `SET chat_count = MAX(0, chat_count - 1)` / `vision_count = MAX(0, vision_count - 1)`）与 `deleteExpiredSessions(cutoffIso)`（删除 `expires_at < ?` 或已吊销且早于 `cutoffIso` 的行）。
   - `packages/fakes/src/control-fakes.ts`：同步实现 `ControlRepository` 新增方法。
4. **单元测试：**
   - 更新 `packages/protocol/test/protocol.test.ts` 与 `packages/core/test/auth-and-quota.test.ts`，验证新错误码、东八区跨零点切日、非法时区回退 UTC、预留超限 `429`、失败补偿回滚及下限 0 保护。

**Verify:** `node scripts/typecheck-all.mjs` 与 `pnpm exec vitest run packages/protocol/test/protocol.test.ts packages/core/test/auth-and-quota.test.ts packages/adapters/test/control-db.test.ts` → 全部退出码 0，新增用例全绿。

### Step 2: 租户池引用计数租约、同会话互斥锁与优雅停机

实现 [ADR 0008](../adr/0008-tenant-pool-refcount-conversation-lock-and-graceful-shutdown.md)：

1. **同会话串行互斥锁（`packages/core/src/agent/agent-service.ts`）：**
   - 在 `AgentService` 维护 `private readonly activeConversations = new Set<string>()`；导出辅助方法 `isConversationBusy(conversationId: string): boolean`（供路由层在扣配额前前置判断）并在 `sendMessage()` 入口原子加锁、`try / finally` 释放锁。
   - 若 `conversationId` 已处于活跃状态，立即抛出 `new AppError({ code: "CONVERSATION_BUSY", message: "当前会话正在生成回复，请等待本轮完成后再发送。", statusCode: 409, retryable: true })`，不写用户消息也不触发上下文拼装。
2. **租户池引用计数租约（`apps/server/src/tenant-pool.ts`）：**
   - 为每个缓存条目维护 `inFlight: number`、`pendingClose: boolean` 与 `closed: boolean`。
   - 新增 `acquire(userId: string): TenantLease`（`{ tenant: TenantRuntime; release: () => void }`，幂等 `release`）与 `withTenant<T>(userId: string, fn: (tenant: TenantRuntime) => Promise<T> | T): Promise<T>`。
   - 修改 `evict(userId)` 与 `evictIdle(nowMs)`：仅当 `inFlight === 0` 时立刻关闭 `sqlite`；若 `inFlight > 0`，则仅从 `cache` 移除并置 `pendingClose = true`，待最后一笔 `release()` 将 `inFlight` 归零时关闭 `sqlite`。
   - 命中 `maxActiveTenants` 时，遍历缓存优先驱逐最久未使用且 `inFlight === 0` 的条目；若全部条目均在途，则允许短暂超出软上限并在空闲后自然回收。
   - 新增 `getInFlightCount(): number` 与 `waitForIdle(timeoutMs: number): Promise<boolean>`；保留 `get(userId)` 仅供内部/兼容调用并逐步在路由层全量替换为 `withTenant` / `acquire`。
3. **优雅停机与定时后台回收（`apps/server/src/app.ts` & `apps/server/src/main.ts`）：**
   - `ServerAppContext` 新增 `beginShutdown(graceMs?: number): Promise<void>` 与 `runMaintenanceSweep(): { evictedTenants: number; purgedSessions: number }`：
     - 进入停机后将 `draining = true`：新的非 `/api/v1/health` API 请求直接返回 `503 SERVICE_UNAVAILABLE`；向所有登记在册的活跃 SSE `AbortController` 发送 `abort()`；等待 `tenantPool.waitForIdle(graceMs ?? 10_000)`；最后依次关闭 `tenantPool.closeAll()` 与 `controlDb.close()`。
     - `runMaintenanceSweep()` 周期调用 `tenantPool.evictIdle()` 与 `controlRepo.deleteExpiredSessions(cutoff24hIso)`。
   - `apps/server/src/main.ts`：
     - 注册每 5 分钟执行一次 `server.runMaintenanceSweep()` 的定时器并调用 `.unref()`。
     - 挂载 `process.on("unhandledRejection")` 与 `process.on("uncaughtException")`，经 `redact()` 写入 `logSink` 后触发安全退出。
     - `SIGINT` / `SIGTERM` 改为异步防重入 `gracefulShutdown`：调用 `httpServer.close()` 停止接新连接并并发执行 `await server.beginShutdown(10_000)`，再安全退出。
4. **单元测试：**
   - 新增 `apps/server/test/tenant-pool.test.ts`（验证活跃租约期间被 `evict` / LRU 挤出时 SQLite 不关闭，待 `release` 后延迟关闭，且 `waitForIdle` 精确等待归零）。
   - 新增同会话并发发送返回 `409 CONVERSATION_BUSY` 且不污染消息流的单测。

**Verify:** `node scripts/typecheck-all.mjs` 与 `pnpm exec vitest run apps/server/test/tenant-pool.test.ts packages/core/test/` → 全部退出码 0。

### Step 3: HTTP 入口防护、上游模型硬超时、SSE 串行保活与配额失败回滚集成

实现 [ADR 0009](../adr/0009-http-hardening-model-timeouts-and-sse-keepalive.md) 与 [ADR 0010](../adr/0010-quota-reservation-rollback-and-timezone-reset.md) 服务端/适配器/前端联动：

1. **上游模型硬超时（`packages/adapters/src/pi/`）：**
   - `PiAgentRuntimeOptions` 新增 `chatTimeoutMs?: number`（默认读取 `AGENTMEAL_CHAT_TIMEOUT_MS` 或 `90_000`）；`runTurn` 使用 `AbortSignal.any([input.signal, AbortSignal.timeout(timeoutMs)])` 绑定到 `agent.abort()`，区分服务端超时与客户端主动取消：服务端超时抛出 `AppError({ code: "MODEL_TIMEOUT", statusCode: 504, retryable: true })`。
   - `PiVisionIntakeProvider` 新增 `visionTimeoutMs?: number`（默认读取 `AGENTMEAL_VISION_TIMEOUT_MS` 或 `60_000`），将合并后的 `AbortSignal` 传给 `dispatchPiStreamSimple(..., { signal })`，超时抛出含 timeout 语义错误并由 `IntakeService` 落为 `VLM_TIMEOUT` 失败草稿。
2. **HTTP 中间件加固（`apps/server/src/app.ts`）：**
   - **安全响应头中间件：** 所有响应设置 `X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: same-origin` 与 `Content-Security-Policy`（`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; font-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'self'`）。
   - **HTTP 请求体硬上限中间件：** 普通请求默认 `1 MB`（`1 * 1024 * 1024`），`/api/v1/intake-drafts/from-image` 放宽至 `11 MB`（`11 * 1024 * 1024`）；同时检查 `Content-Length` 头与流式读取累计字节，超限即刻返回 `413 PAYLOAD_TOO_LARGE`（防止分块传输绕过）。
   - **写接口同源 `Origin` 校验中间件：** 对 `POST` / `PUT` / `PATCH` / `DELETE` 且携带 `Origin` 头的请求，比对 `Origin` 与有效请求来源（结合 `trustProxy` 时的 `X-Forwarded-Host` / `X-Forwarded-Proto`），跨站不匹配返回 `403 FORBIDDEN`；保留无 `Origin` 头的非浏览器客户端测试/CLI 兼容性。
3. **小票与对话路由的配额预留-回滚及 SSE 串行保活（`apps/server/src/app.ts`）：**
   - **小票上传路由 `/api/v1/intake-drafts/from-image`：**
     - 在 `withTenant` 内先校验 `file` 非空、`bytes.byteLength <= 10MB`、`detectImageMimeFromMagicBytes(bytes)` 非空以及存在有效模型 Key（未配置或非法图片直接报错，**绝不扣配额**）。
     - 校验通过后执行 `reservation = quotaService.reserveSharedQuota(user, "vision")`（无个人 BYOK 时）。
     - 调用 `tenant.intakeService.createDraftFromImage({ ..., signal: c.req.raw.signal })`；若返回 `draft.status === "failed"` 或抛错，则调用 `quotaService.refundSharedQuota(reservation)` 并记录脱敏审计日志。
   - **对话 SSE 路由 `/api/v1/conversations/:id/messages`：**
     - 使用 `tenantPool.acquire(user.id)` 获取租约，保证在 `streamSSE` 结束的 `finally` 中释放租约。
     - 前置校验会话存在、`!tenant.agentService.isConversationBusy(conversationId)`（忙则直接返回 `409 CONVERSATION_BUSY`，不建 SSE 也不扣额）、有效模型 Key 存在 → 再 `reservation = quotaService.reserveSharedQuota(user, "chat")`。
     - SSE 写入改为严格串行 Promise 链（`let writeChain = Promise.resolve()`），并在流关闭/中止后静默跳过后续写入；启动每 `20_000 ms`（测试可注入更短间隔）发送 SSE 注释帧 `: ping\n\n` 的保活定时器，`finally` 中清除。
     - 记录 `hasProducedOutput`（收到任一非空 `text_delta`、`tool_end` 或 `done` 时置 `true`）；若因上游错误或 `MODEL_TIMEOUT` 失败且 `!hasProducedOutput`，则执行 `quotaService.refundSharedQuota(reservation)`。
4. **前端轻量适配（`apps/web/src/`）：**
   - `apps/web/src/views/ProfileSettingsView.tsx`：在配额区域补充展示 `quota.timezone`（如「每日 00:00（Asia/Shanghai）重置」）。
   - `apps/web/src/views/ChatView.tsx`：优雅展示 `CONVERSATION_BUSY`（409）与 `MODEL_TIMEOUT`（504）的可读提示。

**Verify:** `node scripts/check-deps.mjs`、`node scripts/typecheck-all.mjs`、`pnpm exec vitest run apps/server/test/ packages/adapters/test/pi-runtime.test.ts` 与 `node apps/web/node_modules/vite/bin/vite.js build apps/web` → 全部退出码 0 且 0 warning。

### Step 4: 自动化 E2E 回归、文档同步与全量验收

1. **新增生产加固 E2E 套件（`tests/e2e/production-hardening.test.ts`）：**
   - `E2E-TENANT-REFCOUNT-EVICT`：慢对话进行中触发 LRU 挤出/管理员禁用，验证在途请求不受中断且结束后句柄安全释放。
   - `E2E-CONVERSATION-BUSY-LOCK`：同一会话并发发出两笔消息，第二笔立即返回 `409 CONVERSATION_BUSY`，且未多扣配额、未污染对话历史。
   - `E2E-HTTP-BODY-LIMIT-AND-ORIGIN`：验证超大 JSON（>1MB）与超大小票（>11MB）返回 `413 PAYLOAD_TOO_LARGE`；跨站 `Origin` 写请求返回 `403 FORBIDDEN`；安全响应头齐全。
   - `E2E-QUOTA-ROLLBACK-AND-TIMEZONE`：验证坏图/非图片不扣视觉配额、上游报错/超时自动回滚共享对话与视觉配额、已输出内容后取消不回滚、东八区跨 UTC 零点不提前重置。
   - `E2E-MODEL-TIMEOUT-AND-SSE-KEEPALIVE`：注入短超时与短心跳间隔，验证卡死上游按 `MODEL_TIMEOUT` 终止并回滚配额，慢响应用例收到 `: ping` 心跳且被前端 `SseStreamParser` 正确忽略。
2. **文档与规范同步（同提交）：**
   - 更新 [docs/spec/02-architecture.md](../spec/02-architecture.md)（补充租户租约、同会话锁、优雅停机与 SSE 串行保活）。
   - 更新 [docs/spec/03-security.md](../spec/03-security.md)（补充 HTTP 包体上限、安全响应头、Origin 校验、上游硬超时与配额预留-回滚语义）。
   - 更新 [docs/spec/04-delivery.md](../spec/04-delivery.md)（在 E2E 验收场景表新增上述 5 条 `E2E-*` 场景及里程碑 M6 说明）。
   - 更新 [README.md](../../README.md) 环境变量表（新增 `AGENTMEAL_TIMEZONE`、`AGENTMEAL_CHAT_TIMEOUT_MS`、`AGENTMEAL_VISION_TIMEOUT_MS`）。
   - 更新 [docs/plans/README.md](README.md) 将 Plan 008 标记为 `DONE`，勾选本计划完成标准。
3. **全量验证：**
   - 运行全部静态检查、Vitest 全套、Vite 构建、Playwright 浏览器双 E2E 及 Markdown 链接检查。

**Verify:** `node scripts/check-deps.mjs`、`node scripts/typecheck-all.mjs`、`pnpm exec vitest run`、`node apps/web/node_modules/vite/bin/vite.js build apps/web`、`pnpm exec playwright test` → 全部退出码 0。

## 测试计划

- **单元测试：**
  - `packages/protocol/test/protocol.test.ts`（新增错误码与 `QuotaStatusView.timezone`）
  - `packages/core/test/auth-and-quota.test.ts`（IANA 时区切日、非法时区回退、预留/回滚、下限 0 保护）
  - `apps/server/test/tenant-pool.test.ts`（新增：`inFlight` 引用计数、延迟关闭、`waitForIdle`）
  - `apps/server/test/static-hosting.test.ts`（安全响应头与现有路径穿越回归）
  - `packages/adapters/test/pi-runtime.test.ts`（`MODEL_TIMEOUT` 与客户端 `AbortSignal` 区分）
  - `apps/web/test/sse.test.ts`（验证 `: ping` 保活注释帧与事件混合流解析）
- **后端 E2E（新增 `tests/e2e/production-hardening.test.ts`）：**
  - `E2E-TENANT-REFCOUNT-EVICT`
  - `E2E-CONVERSATION-BUSY-LOCK`
  - `E2E-HTTP-BODY-LIMIT-AND-ORIGIN`
  - `E2E-QUOTA-ROLLBACK-AND-TIMEZONE`
  - `E2E-MODEL-TIMEOUT-AND-SSE-KEEPALIVE`
- **浏览器 E2E 回归：**
  - `tests/e2e/web-core-flow.spec.ts`（`E2E-WEB-CORE-FLOW`）
  - `tests/e2e/web-multi-user.spec.ts`（`E2E-WEB-MULTI-USER-FLOW`）

## 完成标准（Done criteria）

- [ ] `node scripts/check-deps.mjs` 与 `node scripts/typecheck-all.mjs` 全部通过
- [ ] 全量 Vitest（含新增单元测试与 `production-hardening.test.ts`）通过
- [ ] `apps/web` Vite 生产构建 0 warning，且 Playwright 双浏览器 E2E 全绿
- [ ] `docs/spec/02-architecture.md`、`03-security.md`、`04-delivery.md`、`README.md` 已同步更新且全仓 Markdown 0 断链
- [ ] 已在 [docs/plans/README.md](README.md) 将 Plan 008 状态更新为 `DONE`

## STOP 条件

- 发现 `docs/spec/` 中记录的某项事实与实际情况不符（先记录到 [docs/spec/open-questions.md](../spec/open-questions.md) 并停下汇报）。
- 某个步骤被迫修改本计划未提及的核心契约或公共接口。
- 同一项检查在尝试修复两次后依然失败。
- `Origin` 校验或 `CSP` 策略导致现有 Playwright 浏览器 E2E（`E2E-WEB-CORE-FLOW` / `E2E-WEB-MULTI-USER-FLOW`）或 Vite 本地代理不可用且无法在两轮内干净修复。
- 发现 `AbortSignal.any` 或 `streamSSE` 在当前 Node 24 / Hono 版本存在底层兼容异常。

## 维护备注（Maintenance notes）

- 执行时保持“每 Step 一笔原子提交”纪律，不将多个 Step 混入单次提交。
- `packages/core` 仍不得引入 HTTP 框架、SQLite 驱动或 Pi SDK 依赖；`detectImageMimeFromMagicBytes` 若需在 `apps/server` 复用，应从 `@agent-meal/adapters` 导出并仅由 `apps/server`（组装根）调用，不破坏依赖边界。
- 完成本计划后，建议紧接着排期 Plan 009（落地 ADR 0011–0013：真 LLM 摘要、过敏原否定消歧、原子密钥与 WAL 热备脚本）与 Plan 010（落地 ADR 0014：改密/重置密码、数据导出与客户端图片预压缩）。
