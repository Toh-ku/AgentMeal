# ADR 0039: 以平台账号额度（Token 积分）取代共享每日次数配额

- 状态：Accepted
- 日期：2026-12-25
- 影响规范：01, 02, 03, 04, 07, 08
- 关联：[docs/spec/00-baseline.md](../spec/00-baseline.md)、[ADR 0010](0010-quota-reservation-rollback-and-timezone-reset.md)、[ADR 0025](0025-remove-user-byok-and-use-admin-shared-provider.md)、[ADR 0038](0038-extract-stateless-llm-gateway-with-usage-ledger.md)

## 背景（Context）

原方案采用「管理员单套共享 Key + 用户每日 chat/vision 固定次数配额」模型：一方面按次计数无法反映长对话、多图小票与不同模型单价之间的真实成本差异；另一方面在引入独立 LLM Gateway 与 `llm_usage_ledger` 后，亟需与真实 Token 消耗对齐的租户额度治理机制。

## 决策（Decision）

- **平台统一托管模型池，取消用户 BYOK 与按次日配额：** 不开放终端用户自配厂商 Key，统一由平台在 LLM Gateway 侧托管多厂商主备模型池；废弃 `quota_usage_daily` 的每日次数计数模式。
- **建立账号额度（Token / Credits）账本模型：**
  - 每个用户账号持有独立额度余额与流水记录（注册发放初始额度，管理员支持充值与额度调整）；
  - **受理预冻结 → 真实结算 → 失败退还：** Core API 在受理对话或小票异步任务（返回 `202`）前原子预冻结估算额度，余额不足立即拒绝；任务完成后依据 `llm_usage_ledger` 真实消耗多退少补结算；上游失败未产出有效结果或小票命中缓存（零 VLM 调用）时全额退还预冻结额度。
- **取代关系：** 实施生效后取代 [ADR 0010](0010-quota-reservation-rollback-and-timezone-reset.md) 与 [ADR 0025](0025-remove-user-byok-and-use-admin-shared-provider.md)。

## 备选方案（Alternatives）

- **纯用户自配 Key（BYOK）：** 平台零成本，但普通用户配置门槛高，且架空 LLM Gateway 的多厂商主备路由与熔断降级能力。
- **继续保留每日固定次数配额：** 实现简单，但存在单次超长请求套利风险，无法与 Gateway 的真实 Token 成本账本闭环。

## 后果（Consequences）

- **正面收益：** 租户用量控制与真实模型成本严格对齐；保持终端用户零配置开箱即用，同时充分释放 LLM Gateway 的路由与容错价值。
- **代价与约束：** 需在 PostgreSQL 设计原子余额预冻结、结算与退款流水表，并同步改造前端余额展示与管理后台额度管理界面。
