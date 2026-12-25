# Plan 020: 落地独立无状态 LLM Gateway、账号 Token 额度账本与 Mock LLM 测试服

> **执行者须知：** 严格按步骤顺序执行本计划。每完成一步都必须运行对应的 **Verify** 命令并比对预期结果。一旦触发任何 **STOP 条件**，立即停下并向维护者汇报，不要擅自发挥。全部完成后，在 `plans/README.md` 更新本计划状态。

> **漂移检查（Drift check，执行前必跑）：** `git diff --stat b499dcb..HEAD -- packages/core/src/credits packages/adapters/src/pi packages/adapters/src/postgres`
> 如果 Plan 018–019 尚未完成，立即 **STOP**。

## 基本信息

- 里程碑：M12（v1.0.0 云原生分布式架构）
- 规模：M
- 风险：MEDIUM
- 依赖：plan 018, plan 019, ADR 0038, ADR 0039, ADR 0041
- 规划基准：`b499dcb`, 2026-12-25

## 为什么做这件事

将全部外部大模型流量从业务服务中彻底剥离，建立独立无状态 `apps/llm-gateway` 与平台账号 Token 额度账本（Phase 3）。完成后：

- 上游厂商 API Key 仅收敛在 `apps/llm-gateway`，所有业务服务经内网与内部令牌调用 Gateway；
- 主模型触发 429/5xx 或超时时由熔断器自动切至备选模型，并受 Redis Token 级限流保护；
- 每次 Chat / Vision / Summarizer / Embedding 调用的真实 `input_tokens`、`output_tokens`、`cache_read_tokens`、`ttft_ms` 与 `cost_usd` 完整记入 PostgreSQL `llm_usage_ledger`；
- 账号额度账本（预冻结 → 真实结算 → 失败/缓存命中退还）闭环跑通；
- 轻量确定性 Mock LLM HTTP Server 就绪，支撑后续全链路离线自动化回归与故障注入测试。

本计划落地 [ADR 0038](../adr/0038-extract-stateless-llm-gateway-with-usage-ledger.md)、[ADR 0039](../adr/0039-replace-daily-count-quota-with-account-token-credits.md) 与 [ADR 0041](../adr/0041-remove-fakes-and-test-against-real-containers.md)（外部模型 Mock 边界）。

## 当前状态

- `packages/adapters/src/pi/` 当前直接从 `SecretStore` 读取共享 Key 连接上游厂商，无独立网关、无熔断降级、无真实 Token 成本账本。
- Plan 019 已在 PostgreSQL 建好 `credit_accounts`、`credit_ledger`、`llm_usage_ledger` 表与对应仓储实现。

## 范围边界

**范围内（In scope）：**

- `apps/llm-gateway/`：
  - 基于 Hono 构建无状态内部模型代理服务，提供 `/internal/v1/chat/stream`（SSE）、`/internal/v1/vision/extract`、`/internal/v1/summarize`、`/internal/v1/embeddings`（预留）及 `/healthz`、`/readyz`；
  - 内部服务鉴权中间件（强校验 `X-Internal-Token`）；
  - 多厂商模型池配置（主/备 Provider 列表，支持环境变量或加密 `system_secrets` + Redis Pub/Sub 刷新）、滑动窗口熔断器与主备自动 Fallback；
  - 基于 Redis 的 Token 级限流器；
  - 统一采集真实 Token 用量、TTFT 与按模型单价估算的 `cost_usd`，异步落库至 `llm_usage_ledger` 并回传本次结算凭证。
- `packages/adapters/src/llm-gateway-client/`：实现 `VisionIntakeProvider`、`ContextSummarizer` 与面向 `PiAgentRuntime` 的 Gateway `StreamFn` 适配器（透传 `traceId`、`userId`、`requestId` 与 `X-Internal-Token`）。
- 完善 `CreditService` 完整闭环测试（注册初始额度发放、并发预冻结防超卖、按真实账本结算多退少补、失败与缓存命中全额退还、管理员调额审计）。
- 新增确定性轻量 Mock LLM HTTP Server（`test/helpers/mock-llm-server.ts`），支持模拟 OpenAI 兼容流式输出、Tool Calls、小票视觉 JSON 以及按路由注入 429/500/超时故障。

**范围外（Out of scope）：**

- 不将 Agent Loop 或业务 Tool 执行逻辑放入 `apps/llm-gateway`（保留在 `apps/worker-agent`，见 Plan 021）。
- 不接入真实第三方支付渠道（额度充值暂由管理员后台接口操作）。

## 常用命令

```bash
node scripts/check-deps.mjs
pnpm --filter @agent-meal/llm-gateway typecheck
pnpm --filter @agent-meal/adapters typecheck
npx vitest run apps/llm-gateway/test
```

## 实施步骤

### Step 1: 搭建轻量 Mock LLM HTTP Server

在 `test/helpers/mock-llm-server.ts` 实现零外部依赖的 Node HTTP 服务：
- 支持模拟主模型与备选模型两个独立上游端点；
- 支持可编程返回流式文本、Tool Calling、小票 JSON 及真实样式的 `usage`（`prompt_tokens`、`completion_tokens`、`prompt_tokens_details.cached_tokens`）；
- 支持通过控制 API 动态注入 `429` / `500` / 人工延迟以验证熔断、降级与超时退费。

**Verify:** 单元测试验证 Mock LLM Server 可正常输出 SSE chunk、usage 统计与故障响应。

### Step 2: 实现 `apps/llm-gateway` 核心代理、路由熔断与成本账本

1. 初始化 `apps/llm-gateway` 工作区包，封装多厂商上游调用（复用 `@earendil-works/pi-ai` 或统一 OpenAI/Anthropic 适配层）；
2. 实现 `X-Internal-Token` 内部鉴权、Redis Token 级限流、每上游端点熔断器（连续失败/429 阈值触发半开/打开状态）与主备自动 Fallback；
3. 记录 `ttft_ms`、真实 Token 与 `cost_usd` 至 PostgreSQL `llm_usage_ledger`，并输出带 `traceId` 的脱敏 `stdout` JSON 日志；
4. 实现 `/healthz` 与 `/readyz`（检查 PG 与 Redis 连通性）及 `SIGTERM` 优雅排空。

**Verify:** `pnpm --filter @agent-meal/llm-gateway typecheck` → 退出码 0。

### Step 3: 实现 `packages/adapters/src/llm-gateway-client/` 并重构 `PiAgentRuntime`

1. 新增 `packages/adapters/src/llm-gateway-client/` 实现 `GatewayStreamFn`、`GatewayVisionIntakeProvider` 与 `GatewayContextSummarizer`；
2. 清理 `packages/adapters/src/pi/` 中直连外部厂商 Key 与本地 `SecretStore` 耦合，使 `PiAgentRuntime` 仅通过注入的 Gateway `StreamFn` 驱动 Agent Loop。

**Verify:** `node scripts/check-deps.mjs` 且 `pnpm --filter @agent-meal/adapters typecheck` → 全部通过，退出码 0。

### Step 4: 跑通 Gateway 故障降级、账本与账号额度闭环集成测试

使用真实 PG + Redis + `apps/llm-gateway` + Mock LLM Server 运行集成测试：
- 校验未携带或错误 `X-Internal-Token` 返回 `401/403`；
- 模拟主上游连续返回 `429`/`500`，验证熔断打开并自动切至备选模型成功返回，`llm_usage_ledger` 准确记录实际命中厂商、Token、TTFT 与成本；
- 验证并发预冻结额度防透支、真实 Token 结算多退少补与失败全额退款幂等性。

**Verify:** `npx vitest run apps/llm-gateway/test` → 全部通过，退出码 0。

## 测试计划

- `apps/llm-gateway/test/gateway-routing-and-ledger.test.ts`：覆盖内部鉴权、主备熔断 Fallback、Token 级限流、`llm_usage_ledger` 落库完整性。
- `apps/llm-gateway/test/credit-ledger-settlement.test.ts`：覆盖账号额度并发预冻结（防超卖）、真实结算、失败退还与管理员调额审计。

## 完成标准（Done criteria）

- [ ] `apps/llm-gateway` 独立启动并通过 `/healthz`、`/readyz` 检查
- [ ] 模拟主模型故障可自动熔断切换至备选模型，真实 Token 与 TTFT 完整写入 `llm_usage_ledger`
- [ ] 账号 Token 额度预冻结/结算/退款闭环全部集成测试通过
- [ ] `node scripts/check-deps.mjs` 与类型检查全绿
- [ ] 已在 `docs/plans/README.md` 更新 Plan 020 状态

## STOP 条件

- 发现 `pi-ai` 或上游流式响应在特定厂商协议下缺失 `usage` 字段且无法在 Gateway 层安全兜底估算，导致无法完成额度结算。
- 同一项集成测试在尝试修复两次后依然失败。

## 维护备注（Maintenance notes）

- Gateway 内置按模型配置的参考单价表（支持环境变量覆盖）用于计算 `cost_usd` 与换算平台 Credits 扣减量。
