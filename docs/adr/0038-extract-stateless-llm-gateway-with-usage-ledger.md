# ADR 0038: 拆分独立无状态 LLM Gateway 统一收口模型路由、熔断与成本账本

- 状态：Accepted
- 日期：2026-12-25
- 影响规范：02, 03, 05, 07, 08
- 关联：[docs/spec/00-baseline.md](../spec/00-baseline.md)、[ADR 0005](0005-adopt-pi-sdk-for-agent-loop-and-model-runtime.md)、[ADR 0022](0022-encrypted-secret-tables-with-key-rotation.md)、[ADR 0037](0037-decompose-stateless-api-async-workers-and-cronjob.md)、[ADR 0039](0039-replace-daily-count-quota-with-account-token-credits.md)

## 背景（Context）

当前对话推理、小票视觉抽取与上下文摘要各自在业务进程内直连外部模型厂商，缺少统一的熔断降级、多厂商主备切换、Token 级限流与真实成本统计；拆分多服务后若继续分散直连，会进一步放大密钥暴露面与运维复杂度。

## 决策（Decision）

- **独立部署 `apps/llm-gateway`：** 统一收口 Chat、Vision、Summarizer 与 Embedding 全部上游模型流量；上游厂商 API Key 仅由 Gateway 侧管控，业务服务不再直连外部模型厂商。
- **定位纯无状态模型代理：** Agent Loop 与 Tool 执行保留在 `apps/worker-agent`，Gateway 仅对外暴露统一内部 HTTP/SSE 模型调用接口，不持有业务领域逻辑。
- **可靠性与成本治理：**
  - 内置多厂商协议适配、分级路由、熔断器与主备模型自动 Fallback 及 Token 级限流；
  - 每次调用完成后将真实 `input_tokens`、`output_tokens`、`cache_read_tokens`、`ttft_ms` 与 `cost_usd` 持久化至 PostgreSQL `llm_usage_ledger`。
- **内部服务鉴权：** 依赖 K8s 内网隔离并强制校验共享内部服务鉴权令牌（如 `X-Internal-Token`），拒绝未授权内部调用。

## 备选方案（Alternatives）

- **在 `packages/adapters/pi` 内以库形式实现路由与熔断：** 无需独立部署服务，但熔断状态、Token 限流与上游密钥分散在每个 Worker 副本中，难以全局治理。
- **将 Agent Loop 一并迁入 LLM Gateway：** 使 Gateway 反向依赖业务仓储与 Tool 领域逻辑，破坏无状态网关边界。

## 后果（Consequences）

- **正面收益：** 上游模型凭据收口至单一信任边界；主模型故障可自动无感降级至备选模型；全系统具备精确到单次请求的延迟与 Token 成本账本。
- **代价与约束：** 外部模型调用增加一跳内网代理延迟（通常 < 5ms）；Gateway 成为所有 AI 流量的必经路径，必须支持多副本高可用与健康检查。
