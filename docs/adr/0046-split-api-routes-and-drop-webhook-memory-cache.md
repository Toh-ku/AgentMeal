# ADR 0046: 按领域拆分 `apps/server` 单体路由并移除 Webhook 进程内缓存链路

- 状态：Accepted
- 日期：2026-12-25
- 影响规范：02, 03, 06
- 关联：[docs/spec/00-baseline.md](../spec/00-baseline.md)、[ADR 0022](0022-encrypted-secret-tables-with-key-rotation.md)、[ADR 0037](0037-decompose-stateless-api-async-workers-and-cronjob.md)

## 背景（Context）

1. `apps/server/src/app.ts` 经多轮演进已膨胀至超过 2,000 行，认证、管理、库存、小票任务、对话 SSE、采购清单、画像与提醒路由全部堆积在单一闭包函数中，可读性与可维护性差。
2. `apps/server` 与 `packages/adapters` 为低频读取的个人 Webhook 凭据（仅在用户修改设置或每日一次提醒巡检时读取）维护了进程内 `SecretMemoryCache`、`CachedWebhookSecretStore` 及每副本 Redis Pub/Sub `secrets:webhook:invalidate` 失效广播链路，属于过度设计且引入跨副本缓存状态。

## 决策（Decision）

- **移除低频 Webhook 进程内缓存与 Pub/Sub 失效链路：** 删除 `apps/server/src/secret-cache.ts`、`WEBHOOK_SECRET_INVALIDATION_CHANNEL` 广播与 `apps/server` 对该频道的订阅；Webhook 凭据直接通过 `PgUserWebhookSecretStore` 按需从 PostgreSQL `user_secrets` 读写解密。
- **按领域模块化拆分 `apps/server` 路由：** 将 `apps/server/src/app.ts` 拆分为薄组装根 + 独立领域路由注册模块（如 `routes/auth.ts`、`routes/admin.ts`、`routes/inventory.ts`、`routes/intake.ts`、`routes/conversations.ts`、`routes/profile-and-settings.ts`），保持既有全部 HTTP 路径、中间件顺序与行为契约不变。

## 备选方案（Alternatives）

- **将 Webhook 密文缓存迁入 Redis 统一缓存：** 仍需维护额外缓存键与失效逻辑，而每日一次的提醒读取直查 PostgreSQL 主键（`< 2ms`）已足够高效且强一致。
- **继续保留单文件 `app.ts`：** 后续迭代与代码审查成本高，极易引发合并冲突。

## 后果（Consequences）

- **正面收益：** `apps/server` 消除隐式进程内密钥缓存状态，架构更简洁强一致；路由结构按领域高内聚，易于定位与扩展。
- **代价与约束：** 每次读取 Webhook 配置/发送测试提醒直查一次 PostgreSQL 主键（极低频，性能影响可忽略）。
