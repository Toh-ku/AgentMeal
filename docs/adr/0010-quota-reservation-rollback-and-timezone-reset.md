# ADR 0010: 共享配额预留-提交-失败回滚与本地时区切日策略

- 状态：Superseded by 0039
- 日期：2026-12-07
- 关联：[docs/spec/01-product.md](../spec/01-product.md)、[docs/spec/03-security.md](../spec/03-security.md)、[ADR 0006](0006-single-process-tenant-per-directory-multi-user.md)

## 背景（Context）

在当前 v0.2.0 实现中，管理员共享模型 Key 的每日配额控制存在两处与用户预期不符的设计缺陷：

1. **先扣不退且过早扣减：** `apps/server/src/app.ts` 在调用大模型或 VLM 之前即通过 `quotaService.consumeSharedQuota()` 扣减当日次数；对于小票识别接口，甚至在校验文件大小与魔数之前就已扣额。一旦用户上传了不支持格式的文件、管理员共享 Key 欠费/未配置、或上游模型返回 502/超时，用户的每日配额仍被永久扣掉，既不公平也容易引发重复重试耗尽配额。
2. **按 UTC 零点切日不符合本地生活直觉：** `packages/core/src/auth/quota-service.ts` 使用 `date.toISOString().slice(0, 10)`（UTC 日期）作为 `quota_usage_daily.usage_date`。对中国大陆等东八区家庭用户而言，每日配额会在北京时间上午 08:00 才重置，导致“早餐后突然刷新、午夜后却不能用”的反直觉体验。

## 决策（Decision）

- **调整配额检查时机并引入“预留 → 失败补偿回滚”模型：**
  - **前置校验优先：** 所有本地可快速判定的校验（会话存在性、同会话互斥锁、参数 Zod 校验、图片大小与魔数白名单校验、共享 Key 是否已配置）必须在扣减共享配额之前完成。
  - **原子预留（`reserveSharedQuota`）：** 校验通过后，在 `control.db` 事务内原子检查上限并递增当日计数，防止并发请求绕过每日配额上限；返回本次预留凭证（含 `userId`、`usageDate`、`kind`）。
  - **失败补偿回滚（`refundSharedQuota`）：** 当本次调用因上游模型不可用、网络/服务端超时、鉴权失败或 VLM 输出非法 JSON 导致**未产生有效结果**时，在事务内将对应计数安全减 1（下限保护为 0）并记录脱敏审计日志。
  - **不回滚边界（防滥用）：** 一旦对话流已向下游产出有效文本/工具执行结果后用户主动点击停止，或小票已成功生成 `pending_review` 草稿，不退还本次配额。
- **配额切日支持可配置 IANA 时区：**
  - 引入配置项 `AGENTMEAL_TIMEZONE`（合法 IANA 时区字符串，默认 `Asia/Shanghai`，若未设置或无效时 fail-safe 回退为 `UTC` 并记录告警日志）。
  - `QuotaService` 使用 `Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })` 计算本地 `YYYY-MM-DD` 切日键，并在接口返回的 `QuotaStatusView` 中补充明确时区标识，供前端展示“每日 00:00（时区）重置”。

## 备选方案（Alternatives）

- **改为调用成功后再扣减（后付费模式）：** 无需回滚逻辑，但在用户剩余 1 次额度时并发发起 5 个请求，5 个请求都会穿透检查并实际产生 5 次上游 API 费用，破坏共享 Key 的防超支硬保护。
- **在客户端按浏览器时区传日期键：** 客户端时间可被随意篡改（修改系统日期即可无限刷配额），严重违反服务端信任边界。
- **固定写死东八区 `+08:00` 偏移量：** 无法兼容部署者在其他时区或夏令时地区自托管运行；采用标准 IANA 时区且默认 `Asia/Shanghai` 兼具开箱即用与通用性。

## 后果（Consequences）

- **正面收益：**
  - 兼顾“并发下绝不超发上游成本”与“系统故障/坏图不冤枉扣用户次数”两项诉求。
  - 每日配额重置时间与家庭真实三餐作息对齐，减少用户困惑。
- **代价与约束：**
  - `ControlRepository` 需新增事务安全的 `decrementDailyQuotaUsage` 方法（带 `MAX(0, count - 1)` 保护）。
  - 修改 `AGENTMEAL_TIMEZONE` 仅影响修改后的新切日统计，历史日期记录保持原 `usage_date` 不做回溯迁移。
