<div align="center">

# AgentMeal

**拍小票管库存，聊两句定三餐——懂你冰箱和口味的饮食决策 Agent。**

[![Node >= 22](https://img.shields.io/badge/node-%3E%3D22-339933)](package.json) [![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178c6)](package.json) [![PostgreSQL 16 + RLS](https://img.shields.io/badge/storage-PostgreSQL%2016%20%2B%20RLS-336791)](docs/SPEC.md#5-数据库结构总览postgresql-16--pgvector) [![MinIO + Kafka + Redis](https://img.shields.io/badge/infra-MinIO%20%7C%20Kafka%20%7C%20Redis-222)](docs/SPEC.md#2-分布式架构与模块边界) [![Version: v1.0.11](https://img.shields.io/badge/version-v1.0.11-0969da)](docs/SPEC.md) [![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)

<img src="assets/agentmeal-promo-loop.gif" alt="AgentMeal 30s Demo" width="100%">

[核心能力](#核心能力) · [服务架构](#服务架构) · [快速启动](#快速启动) · [文档](#文档)

</div>

AgentMeal 是一款云原生分布式食材管理与饮食决策 Agent（`v1.0.11`）。买菜回来拍小票或截订单图，浏览器预压缩直传 MinIO，后台三段式算子管线实时推送进度并生成待确认入库草稿；决定吃什么时，独立 Agent Worker 基于真实库存、临期状态、过敏原红线与近期餐史流式给出可执行方案，所有写操作均经用户确认门禁原子落库。

## 核心能力

- **异步拍照入库与清单核销**：最多 4 图客户端预压缩 + 同域 `/s3/` 预签名直传 MinIO + 10 算子管线清洗去重；确认入库单事务写入库存（FEFO 分批）并自动划掉待买清单；支持原图一键清理与 24h 孤儿回收。
- **四层上下文流式决策 Agent**：结合过敏原/厨具/常备调料画像、临期 Top-N、当餐工作记忆与尾部实时在库快照推荐，不编造库存；长对话经 PostgreSQL Outbox + `worker-async` 异步滚动压缩（零额度扣费）；支持跨 API 副本断线续流（`afterSeq`）与 `meal_adopt` 单事务采纳扣库存。
- **安全与多租户隔离**：PostgreSQL 16 `FORCE RLS` 双角色隔离、注册邮箱 6 位验证码校验（SMTP/Resend）与用户名/邮箱登录、账号 Token 额度预冻结/按实结算/失败退费、过敏原硬拦截，以及经 `AES-256-GCM` 密文存储与严格 SSRF 防护的临期 Webhook 轻推送（飞书/企微/Bark/ntfy/通用 JSON）。

## 服务架构

| 服务 | 职责 | 交付形态 |
| --- | --- | --- |
| `apps/server` | 无状态 Core API（鉴权、Redis 限流/幂等/会话缓存、预签名、额度冻结、SSE） | 多副本容器（`api-1`、`api-2`） |
| `apps/llm-gateway` | 无状态多厂商模型网关（熔断降级、Token 限流、`llm_usage_ledger`） | 无状态容器 |
| `apps/worker-agent` | 消费 Kafka `conversation.commands`，运行 Pi SDK Agent Loop 并实时推送有序流帧 | 消费者组容器 |
| `apps/worker-receipt` | 消费 Kafka `receipt.jobs`，零信任魔数校验、运行 `ReceiptPipeline` 并结算额度 | 消费者组容器 |
| `apps/worker-async` | Relay `outbox_events` 至 Kafka，执行上下文压缩与 Webhook 投递 | 无状态容器 |
| `apps/cron` | 一次性 `bootstrap` 初始化与定时 CLI（`reminders-sweep` / `cleanup-*`） | `bootstrap` / `--profile cron` |
| `apps/web` + Nginx | React + Vite 响应式 PWA、负载均衡、SSE 反代与 `/s3/` 同域代理 | 静态 Nginx 容器 |

基础设施：**PostgreSQL 16（`pgvector` + `FORCE RLS`）** · **Redis 7** · **Kafka 3.9（KRaft）** · **MinIO**。

## 快速启动

### Docker Compose 一键部署

```bash
cp .env.example .env
# 填入 AGENTMEAL_SECRETS_MASTER_KEY（64 位 Hex）、LLM_GATEWAY_INTERNAL_TOKEN、LLM_GATEWAY_PROVIDERS_JSON
# 如需管理员后台，设置 AGENTMEAL_ADMIN_USERNAME / AGENTMEAL_ADMIN_PASSWORD；发信见 EMAIL_PROVIDER
docker compose up -d --build
```

访问 `http://127.0.0.1:8080`。如需公网访问，在宿主机配置反代或 `cloudflared` 指向 `127.0.0.1:8080`，并将 `.env` 中 `S3_PUBLIC_ENDPOINT` 设为 `https://<你的域名>/s3` 后重建 `api-1`/`api-2`。定时巡检执行：`docker compose --profile cron run --rm cron`。

### 本地开发与验证

```bash
docker compose -f docker-compose.infra.yml up -d
pnpm install
pnpm check                  # 文档、依赖边界、TypeScript 严格类型与 Vitest 测试
pnpm eval:receipt-pipeline  # 32 组黄金小票评测门禁
pnpm build                  # 构建前端产物
pnpm test:e2e:web           # Playwright 浏览器端到端 E2E（支持 AGENTMEAL_E2E_BASE_URL）
```

密钥轮换：`pnpm secrets:rotate`；全量串行验收：`pnpm verify:all`。

## 文档

[系统规范（SPEC）](docs/SPEC.md) · [文档总览](docs/README.md) · [架构决策（ADR）](docs/adr/README.md) · [实施计划（Plans）](docs/plans/README.md) · [开发规范（AGENTS）](AGENTS.md)

## 许可证

MIT License（见 [LICENSE](LICENSE)）。Agent Loop 基于 [Pi](https://github.com/earendil-works/pi)（MIT），文档协作结构参考 [AgentHerd](https://github.com/zszz3/AgentHerd)（MIT）。
