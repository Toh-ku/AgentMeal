# ADR 0044: 移除无写入口的 `system_secrets` 表与 `PgSystemSecretStore`

- 状态：Accepted
- 日期：2026-12-25
- 影响规范：02, 03, 08
- 关联：[docs/spec/00-baseline.md](../spec/00-baseline.md)、[ADR 0022](0022-encrypted-secret-tables-with-key-rotation.md)、[ADR 0038](0038-extract-stateless-llm-gateway-with-usage-ledger.md)、[ADR 0039](0039-replace-daily-count-quota-with-account-token-credits.md)

## 背景（Context）

v1.0.0 拆出独立 `apps/llm-gateway` 并移除管理员共享模型 Key 设置页面后，上游厂商池已统一由部署配置（`LLM_GATEWAY_PROVIDERS_JSON` / 环境变量 / K8s Secret）托管，全系统不再存在任何写入 `system_secrets` 表的 API 或 UI。但 `system_secrets` 表、`PgSystemSecretStore`、`apps/server` 中的无用注入及 `apps/llm-gateway` 的订阅重载代码仍作为僵尸逻辑残留。

## 决策（Decision）

- **移除 `system_secrets` 及其适配代码：** 直接从 `0001_init.sql` 删除 `system_secrets` 表，移除 `packages/adapters/src/postgres/secret-stores.ts` 中的 `PgSystemSecretStore` 及 `apps/server` / `apps/llm-gateway` 中的全部引用与重载订阅。
- **保留 `user_secrets` 强制信封加密：** 用户个人临期 Webhook 凭据继续经 `AGENTMEAL_SECRETS_MASTER_KEY` 执行 AES-256-GCM 静态加密存于 `user_secrets`；`scripts/rotate-master-key.mjs` 精简为专注轮换 `user_secrets`。
- **上游模型池唯一配置源：** `apps/llm-gateway` 仅从部署环境变量 / K8s Secret 读取上游厂商池与 API Key，彻底消除双配置源歧义。

## 备选方案（Alternatives）

- **保留 `system_secrets` 等待未来新增 Gateway 管理后台动态改 Key：** 无明确需求前长期维护无写入路径的死代码与表结构，增加维护负担与认知噪音。

## 后果（Consequences）

- **正面收益：** 消除僵尸表、无用注入与跨服务空转订阅，PostgreSQL 总表数进一步精简，`apps/server` 不再触碰任何系统级模型密钥抽象。
- **代价与约束：** 变更上游 LLM 厂商 Key 或模型池时通过更新部署 Secret 并滚动重启 `llm-gateway` 生效。
